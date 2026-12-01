# Context — secret masking

A tool result is a window onto the machine, and the machine holds credentials. When a read, a grep or a command output carries a secret, storing it verbatim puts that secret into the model's context — and from there into the provider's logs. Masking is the layer that replaces secret-looking values with a stable placeholder **before** a result becomes context. This spec fixes what is masked, what the mask looks like, and where the pass runs; the implementation is linked below.

## The mask is a function of the value, never of a counter

A stateful mapping table (`SECRET_1`, `SECRET_2`, …) is the obvious design and the wrong one: the same value masks differently depending on the order values were seen, which makes replay, caching, diffing and tests non-reproducible.

- `fingerprint()` (`utils/secret-mask.js`) derives the placeholder from the **value itself** — a digest of the secret, truncated — so the same secret masks to the same placeholder in every process, every run and every conversation.
- Two different secrets therefore mask differently, so the model can still tell two credentials apart without seeing either; and one secret appearing twice is visibly *the same* secret.
- The placeholder never contains the value, and never contains a fragment of it long enough to matter.
- Masking is **idempotent**: already-masked text passes through unchanged, because a mask matches no rule. Re-running the pass is therefore free of consequence.

## Four layers, cheapest and most confident first

The layers exist because no single one is sufficient: prefixes catch known formats, context catches the rest of the assigned secrets, and entropy catches what neither anticipated.

- **Known provider prefixes** — vendor-anchored shapes (AWS, GitHub, Slack, Stripe, Google, OpenAI-style keys, JWTs, PEM private-key blocks) are masked unconditionally. Precision is high, so no second opinion is required.
- **A registered value** (`addDeniedValue` / `setDeniedValues`) is masked **exactly, whatever it looks like** — including a secret with no recognisable shape at all. A value shorter than `MIN_DENIED_LENGTH` is ignored rather than trusted, so an ordinary word cannot be registered by accident.
- **The generic rule** needs an *identifier* (`key`, `token`, `password`, `secret`, …) **and** an assignment operator **and** a value that `looksRandom()`. The identifier survives and only the value is replaced, so `API_KEY="…"` becomes `API_KEY="«REDACTED:…»"` and the surrounding code still reads correctly to the model.
- **The entropy fallback** (`shannonEntropy()` over a run of at least `ENTROPY_MIN_RUN` characters, above `ENTROPY_THRESHOLD`) catches a key with no known format and no keyword nearby. It is the layer that produces false positives, which is why it is last and why the allowlist exists.

`HEX_RUNS_ENABLED` is **off by default**: a hex object id, a commit sha and a content hash are long, random-looking and not secrets, so masking them by default would damage ordinary output. The layer is available when a deployment wants it.

## The pass runs at the boundary where a result becomes context

- `modelFacingResult()` (`app/tool-batch.js`) is applied to **every** tool result as its `tool` chunk is built, so a tool added later is covered without knowing the masker exists, and a per-tool opt-out is not needed to be safe by default.
- The **second line** is the outbound pass: `maskMessages()` (`utils/secret-mask.js`) is applied to the conversation half of the request in the provider adapter, so a secret that entered the window by another route — the user's own message, an assistant echo — is still masked before it leaves the process. The adapter's own system prompt is not passed through it, being this project's text rather than a secret source.
- The user's screen keeps the real text: masking is a **model-facing** transform, not a display filter.
- `maskSecretsDetailed()` reports which rules fired, so the pass can be audited without logging the values it masked.
- `SECRET_MASK=0` disables the pass; `maskingEnabled()` is the single reader of that flag, and a disabled pass returns its input unchanged.
## A tool call's arguments are masked too

Both passes go through one private helper (`maskMessageFields()`), and it masks **two** fields rather than one — the second because leaving it out was a real hole, not a theoretical one:

- **`content`** is the obvious field: a tool result, the user's message, the reply.
- **a tool call's `arguments`** are a JSON *string*, and a model routinely writes a credential into one (`{"command":"export KEY=sk-..."}`). An earlier design left them alone on the stated grounds that rewriting them would "desynchronise the call/result pair". **That reasoning was wrong**: the provider pairs a call with its result by `id` and `tool_call_id` (`api/provider-analysis.js#analyzeToolPairing`), never by the arguments. A probe confirmed the value really did reach the request, `context.json` and `conversation.json` alike.
- Masking the argument string leaves the `id`, the function name and the JSON **shape** intact: the mask token contains no quote, so the string still parses. The tool itself already ran with the real arguments — masking happens on the way out and on the way to disk, never between a call and its execution — so what the model sees is a masked record of its own earlier call.

## Nothing secret is written to a local file either

Masking the *request* is only half the promise: the conversation is also written to disk, and a local copy is still a copy. The tool boundary covers a tool result, but the window holds two sources that never pass it — **the user's own message and the assistant's reply** — so without a second pass a key a user pastes into a prompt, or a key a model repeats back, is persisted in the clear while the request that carried it was masked.

- `maskChunks()` (`utils/secret-mask.js`) masks the chunks at the **persistence boundary** (`app/session-recorder.js#save`), so `context.json` and `conversation.json` hold exactly what the model was shown. A resumed conversation therefore cannot resurrect a secret the model never saw in the clear.
- The **live window is untouched**: `maskChunks()` copies only the entries whose `content` really changed, so masking on the way to disk never rewrites what the session is working with, and the user's own screen keeps the real text.
- The other two copies are masked at their own sinks, because each writes from the live window rather than from the record: the **collapse capture** (`app/item-collapse-runner.js`, `chunkpaction.json`) and the **operational log** (`utils/logger.js#createLogger`, masked per line so no call site can leak by accident).
- The **reasoning capture** (`api/ollama.js`) is masked as it is written. Its streaming path masks each delta *and* rewrites the whole trace masked once the stream ends, because a delta boundary can fall inside a value and a fragment masked on its own would still leave the rest in the clear.
- The user's own copy gesture (`.moncho.clipboard.*`, `app/clipboard-file.js`) is deliberately **not** masked: it is the bytes the user selected, for the user's own clipboard, and masking it would break the feature rather than protect anything.

## Best effort is the honest description

Masking is a **filter, not a guarantee**. A secret that is short, low-entropy and carries no keyword nearby (`secret123`, a bare eight-character token) matches no layer and passes through. What is guaranteed is narrower and still worth having: every value whose shape is known, whose identifier is known, or whose randomness is high is masked; the result is deterministic and idempotent; and no value is ever written to a log or a mask in the clear.
