# Runtime — provider calls

All model traffic goes through one function so the provider, the system prompt and
the response shape are decided in a single place. This spec fixes that contract; the
implementation is linked below.

## The call

- `callOllama(messages, tools, isStreaming, signal, options)` is the only model
  entry point. It builds the request body from the configured model, attaches the
  tool schema block when tools are present, and posts to the configured base URL
  with a bearer token when an API key is set.
- The agent **system prompt is injected by default**: `config/prompt.md` is read once and
  cached, then prepended as the first `system` message. Internal calls pass
  `{ systemPrompt: false }` so they do not answer as the agent — the context
  summariser is the caller that relies on this.
- The agent can converse in the user's language while tasks, documentation, comments
  and source code follow the project's language and conventions. Optional
  `PROJECT_LANGUAGE` supplies a preference for artifacts; blank or unset adds no
  preference, and repository rules and conventions still take precedence. The
  preference is part of the cached agent prompt, not internal calls.
- Streaming is opt-in via the flag; the Ollama-only `think` flag is sent only when
  the base URL looks like Ollama, so an OpenAI-compatible endpoint never receives
  an unknown field.
- The **sampling temperature is opt-in**: `MODEL_TEMPERATURE`
  (`config/constants.js#MODEL_TEMPERATURE`) is sent as `temperature` only when the user
  configured a usable value, in the conventional `0`–`2` range. With the variable unset
  the key is **absent** from the body, so the provider's own default applies exactly as
  it did before the knob existed. A value outside the range, or one that does not parse,
  reads as **unset** rather than being sent: a typo must never silently change how the
  model answers.
- A **cap on generated tokens is sent to Ollama only**, so a local thinking model
  settles on a decision instead of generating until the request dies.
  `OLLAMA_MAX_TOKENS` (`config/constants.js#OLLAMA_MAX_TOKENS`) defaults to a finite
  number and accepts `0`, `off`, `none` or `unlimited` to send **no** cap; an
  unparseable value falls back to the default rather than removing the cap. The cap is
  placed where the surface being called reads it — `max_tokens` for Ollama's
  OpenAI-compatible API (`…/v1/…`), `options.num_predict` for its native `/api/chat` —
  and a provider that is not Ollama (`api/ollama.js#isOllamaProvider`) receives no cap,
  so its own default applies.

## Request headers

- Every provider call carries a **`User-Agent`** beside `Content-Type` and the bearer
  token (`api/ollama.js#buildHeaders`), but only when the user configured one. It is
  **opt-in**: `MONCHO_USER_AGENT` (`config/constants.js#USER_AGENT`) is sent as the header
  when it is set, and an install that never set it presents no header of its own, so the
  request is exactly what it would have been before this knob existed. A blank or
  whitespace-only value reads as **unset** — an empty header is not a request anyone means
  to send. The same variable names the program to `web_fetch` (`docs/agent/web-fetch`).

## Session affinity

- A conversation may name itself to the provider so that every call of it lands on the
  same upstream. A **gateway** such as OpenRouter routes each request independently, and a
  provider that caches a prompt prefix bills the cached share at a discount — so a stable
  per-conversation key is what turns that cache into a hit instead of a lottery
  (`api/ollama.js#buildHeaders`, `api/ollama.js#currentAffinityKey`).
- The value is sent as the **`x-session-id` header**, and it is a **digest of the session
  folder** rather than the folder itself (`utils/session-format.js#sessionAffinityKey`):
  the provider receives a fixed-length opaque token that reveals neither the start time
  nor the disk layout, while the same conversation hashes to the same key on every run —
  a resume included, because the folder it resumes into is the one it hashed.
- A **header**, not a body field, and that is the whole of the compatibility argument: an
  unknown header is ignored by every provider that does not define one, while an unknown
  body field can be refused outright by a strict OpenAI-compatible endpoint. So the same
  request is meaningful to OpenRouter and harmless everywhere else.
- It is **on by default**: `MONCHO_SESSION_AFFINITY`
  (`config/constants.js#sessionAffinityEnabled`) sends the header, and turning it off is the
  escape hatch — `0`, `false`, `off`, `no` or `n` — for an install that wants its requests to
  stay byte-for-byte what they were before the header existed. The header is **inert where it
  is not understood**, which is what makes a default in this direction the safe one.
- With the header **off**, or with no session registered at all (a bare call, a tool-level
  suite), the key is absent. A **sub-agent** names its own conversation, so a child's calls
  are pinned to the child rather than to the orchestrator's session
- The child's key is the child's because `runSubAgent()` puts the child's owner in force
  around **every** provider call it makes — the working call and its own compaction's
  summariser call alike (`app/subagent-runtime.js#runSubAgent`). Only wrapping the tool
  dispatch would leave `getSession()` answering the registered session, so a fan-out would
  share the orchestrator's lane and evict the parent's own prefix mid-turn.

## Responses

- Responses from both shapes are **normalised** to
  `{ message: { content, tool_calls } }`: the Ollama native shape
  (`{ message }`) and the OpenAI-compatible shape (`{ choices[0].message }`). A
  payload with neither still yields a message with empty content, so the caller
  always has something to read.
- Tool calls are normalised too: missing ids are synthesised, the type defaults to
  `function`, and `arguments` is always a JSON string (an object is stringified).
  This is what lets the conversation store one uniform assistant chunk.

## A non-200 is recorded before it is raised

- Every non-200 answer — streaming or not — is **recorded before the error is raised**
  (`api/provider-diagnostics.js`): the status, the provider's own reason, the shape of
  the request and the tool-call pairing of the history it carried. The error the call
  raises carries the status and the provider's reason, so a reader sees more than a
  number. The whole contract is `docs/runtime/provider-diagnostics`.
- The record is the way to tell "the provider is broken" from "this session's history is
  broken": a history whose `tool` messages no longer answer the calls above them is
  refused with a 400 and keeps being refused, while a new session works.

## Retries and cancellation

- A transport/HTTP failure is retried up to 3 times with a delay between attempts —
  except when the abort signal is already aborted, which propagates immediately.
  Retrying a cancelled task would ignore the user's ESC / Ctrl+C and stall the
  prompt.
- The `AbortSignal` is passed to `fetch`, so a cancelled task aborts the in-flight
  request rather than waiting for it.
- A retried attempt is reported through the injected `onRetry({ attempt, maxRetries,
  delayMs, error })` hook instead of being written to the console, because it is
  *news* and not history: the host shows it in the transient notice overlay, where it
  disappears on its own (`docs/interface/notice-overlay`). Without a hook the
  previous `console.warn` line is kept, so the provider stays usable on its own, and
  a hook that throws is swallowed — a broken notice must never cost the user a retry.
- Streaming decodes SSE/data lines, ignores non-JSON keep-alive framing, writes
  thinking text to the capture file instead of the transcript, and returns the full
  response text.
- **The partial line is kept between reads** (`api/stream-reader.js`). A streaming
  response arrives as bytes, and one read routinely cuts a JSON payload in half; splitting
  each read on its own threw the incomplete line away and left the next read's tail
  unparseable, so the deltas inside both fragments were silently dropped. That is the
  reported "the prose is missing space characters, usually at the end" — a space is a
  delta, and a delta split across a read boundary is a delta lost. `createLineSplitter()`
  owns the remainder, `readStream()` appends each read to it and releases only lines that
  really ended, and a final flush releases a last line with no trailing newline. The
  decoder runs with `stream: true` for the same reason at the byte level: a multi-byte
  character is kept whole across a read boundary too.
- `parseStreamLine()` treats `thinking` as a **flag**, not text: a delta marked with it
  carries reasoning in its `content`, and that text goes to the capture file, never to the
  prose. Framing, keep-alives and an unparseable payload answer `null` — a streaming
  response carries all of them and none is a failure.
- **The thinking capture lives in the state tree, not at the project root.** Its path
  is `THINKING_FILE` (`config/constants.js`), defaulting to `agent/thinking.md` — next
  to the sessions and the log — and it is resolved through
  `utils/path-safety.js#resolveProjectPath`, the sandbox every file tool uses, so an
  absolute or escaping value is refused instead of writing outside the workspace. A
  path that cannot be resolved turns the capture **off** (logged as a warning) rather
  than failing the call: losing a reasoning trace must never cost the user their turn.
  Before this, the path was derived from `api/ollama.js`'s own location and landed at
  the workspace root, where a container run leaked it into the checkout.

## Provider identity

- `detectProvider` maps the base URL to a provider name (openrouter, openai,
  anthropic, gemini, ollama, else the hostname or `unknown`) and
  `describeModel()` returns the provider, model, base URL and the
  `provider · model` label the UI shows. Both are derived from the environment, so
  switching providers needs no code change.

## See also

- Implementation: `api/ollama.js`, `api/stream-reader.js`, `config/constants.js`,
  `api/provider-response.js`
- Proof: `tests/ollama-provider.test.js`, `tests/stream-reader.test.js`,
  `tests/model-temperature.test.js`, `tests/ollama-token-cap.test.js`,
  `tests/provider-diagnostics.test.js`, `tests/user-agent.test.js`