import { BASE_URL, API_KEY, MODEL, MODEL_TEMPERATURE, OLLAMA_MAX_TOKENS, THINKING_FILE as THINKING_TARGET, FILE_LINE_LIMIT, COMMENT_RATIO, USER_AGENT, sessionAffinityEnabled, maintainerMode } from '../config/constants.js';
import { logEvent } from '../utils/logger.js';
import { maskMessages, maskSecrets } from '../utils/secret-mask.js';
import { resolveProjectPath } from '../utils/path-safety.js';
import { recordProviderFailure } from './provider-diagnostics.js';
import { normalizeResponse } from './provider-response.js';
import { readStream } from './stream-reader.js';
import { applyImages } from './image-content.js';
import { renderFileLineLimit, unresolvedPlaceholders } from '../utils/file-size-budget.js';
import { renderCommentRatio, unresolvedCommentPlaceholders } from '../utils/comment-budget.js';
import { providerThrottle, retryDelayMs, parseRetryAfter } from '../utils/provider-throttle.js';
import { getSession } from '../utils/host.js';
import { sessionDir, sessionAffinityKey } from '../utils/session-store.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
/**
 * Where the streaming reasoning is captured. The path comes from
 * `config/constants.js#THINKING_FILE` and goes through the same sandbox every file
 * tool uses, so an absolute or escaping value is refused instead of writing outside
 * the workspace. A path that cannot be resolved turns the capture **off** rather than
 * failing the call: losing a reasoning trace must never cost the user their turn.
 */
function resolveThinkingPath() {
  try {
    return resolveProjectPath(THINKING_TARGET);
  } catch (error) {
    logEvent('warn', 'provider', 'THINKING_FILE cannot be resolved inside the project; the capture is off', error);
    return null;
  }
}

const THINKING_FILE = resolveThinkingPath();

export function projectLanguageGuidance(value) {
  const language = typeof value === 'string' ? value.trim() : '';
  return language ? `\n\nProject artifact language preference: ${JSON.stringify(language)}. Follow project rules and existing conventions when applying it.` : '';
}

/**
 * The maintainer flow's own rules, appended to the prompt when this is the maintainer's
 * checkout — and **nothing at all** otherwise.
 *
 * `config/prompt.md` is the system prompt of every install, so it is read by a session
 * standing in a user's project. A rule about *this* tree ("do not commit, do not stage")
 * belongs there no more than the version-bump bookkeeping does (`docs/maintainer/version-bump`),
 * and `tests/mode-policy.test.js` states the same principle for the modes: an instruction
 * about a state the model cannot observe is prose it has to ignore. So the rule lives in its
 * own fragment (`config/maintainer-prompt.md`) and is concatenated at the end of the prompt
 * only when `config/constants.js#maintainerMode` says the tree is the maintainer's own.
 *
 * Absence is silence, the same contract `utils/project-rules.js` keeps: no fragment, an empty
 * one or an unreadable one answers `''`, and the request goes out exactly as it did before
 * the fragment existed.
 *
 * The path is a parameter so the absence rule can be proved against a file that really does
 * not exist — a test that deleted the shipped fragment to observe this would leave the tree
 * broken if it were interrupted between the delete and the restore.
 *
 * @param {boolean} [enabled] whether this is the maintainer's checkout
 * @param {{path?: string}} [options] the fragment to read; defaults to the shipped one
 * @returns {string} the fragment, introduced by a blank line, or `''`
 */
export function maintainerGuidance(enabled = maintainerMode(), { path: fragmentPath = path.join(__dirname, '..', 'config', 'maintainer-prompt.md') } = {}) {
  if (!enabled) return '';
  try {
    const text = fs.readFileSync(fragmentPath, 'utf-8').trim();
    return text ? `\n\n${text}` : '';
  } catch {
    return '';
  }
}

async function loadSystemPrompt() {
  // config/prompt.md, not the module root: the prompt is agent *data*, and keeping
  // every shipped asset inside a directory means the image copies it with the rest
  // instead of naming it a second time (Dockerfile.agent).
  const promptPath = path.join(__dirname, '..', 'config', 'prompt.md');
  try {
    const raw = fs.readFileSync(promptPath, 'utf-8').trim();
    // Two budgets are **configured** (`FILE_LINE_LIMIT`, `COMMENT_RATIO`), and the prompt
    // is where the model reads them — so the configured numbers are rendered into the
    // prompt here. A placeholder that survived would tell the model nothing, so it is
    // reported rather than shipped.
    const prompt = renderCommentRatio(
      renderFileLineLimit(raw, { limit: FILE_LINE_LIMIT }),
      { ratio: COMMENT_RATIO },
    );
    const unresolved = [...unresolvedPlaceholders(prompt), ...unresolvedCommentPlaceholders(prompt)];
    if (unresolved.length > 0) {
      logEvent('error', 'provider', 'the agent prompt still carries an unrendered placeholder', {
        placeholders: unresolved,
      });
    }
    return prompt
      + projectLanguageGuidance(process.env.PROJECT_LANGUAGE)
      + maintainerGuidance();
  } catch (error) {
    // The agent answers without its prompt from here on, which is exactly the kind
    // of silent degradation this log exists to make findable.
    logEvent('error', 'provider', 'could not read config/prompt.md; the agent prompt is empty', error);
    console.warn('Warning: Could not read config/prompt.md:', error.message);
    return '';
  }
}

async function clearThinkingFile() {
  if (!THINKING_FILE) return;
  fs.writeFileSync(THINKING_FILE, '', 'utf-8');
}

/**
 * Record one call's reasoning where the `Thinking` view can read it.
 *
 * The streaming branch appends each delta as it arrives, but **no production call site
 * streams** (`app/conversation-manager.js`, `app/compaction-runner.js` and `main.js` all
 * pass `isStreaming = false`, because `api/stream-reader.js#readStream` assembles content
 * and not `tool_calls`). So a capture written only from the streaming branch is written
 * by nothing, and the view that reads it opens on an empty file.
 *
 * This is the non-streaming half of the same rule: the reasoning the provider already
 * returned is written once, verbatim, at the start of the call that produced it. The file
 * is cleared first so it holds *this* call's reasoning rather than an older call's — the
 * capture is a view of the reasoning in flight, not a history (`docs/interface/thinking-view`).
 *
 * A reasoning that is missing, empty or not a string is the ordinary case — a model
 * without a reasoning channel, or a plain completion — and writes nothing at all, so the
 * file is left as the last real capture rather than truncated for nothing.
 *
 * Never throws: a capture is a view, and losing a view must not cost the reply.
 *
 * @param {unknown} thinking the reasoning the provider returned
 */
function captureThinking(thinking) {
  if (!THINKING_FILE) return;
  const text = typeof thinking === 'string' ? thinking : '';
  if (!text) return;
  try {
    // The capture is a file on disk, so it gets the same treatment as the session files:
    // reasoning can quote a credential it just read, and a local trace is still a local
    // copy (utils/secret-mask.js#maskSecrets).
    fs.writeFileSync(THINKING_FILE, maskSecrets(text), 'utf-8');
  } catch (error) {
    logEvent('warn', 'provider', 'could not write the thinking capture', error);
  }
}

// The backoff itself lives in utils/provider-throttle.js (`PROVIDER_RETRY_BASE_MS` is the
// first wait, and the old fixed 5000 is its default), so there is no local constant to
// drift from the config.
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

let systemPromptCache = null;

/**
 * Whether a provider is Ollama, judged from its base URL: its default port or its
 * native chat path. The parameter is the URL to test, defaulting to the configured
 * one, so the decision is a pure function of a URL and can be exercised without a
 * live provider.
 */
export function isOllamaProvider(baseUrl = BASE_URL) {
  return /:11434\b|\/api\/chat/.test(baseUrl);
}

/**
 * Whether the base URL is an OpenAI-compatible surface (a `…/v1/…` path). Ollama
 * serves one next to its native API, and the two read a response cap differently —
 * `max_tokens` here, `options.num_predict` there.
 */
function isOpenAiCompatibleSurface(baseUrl = BASE_URL) {
  return /\/v1\//.test(baseUrl);
}

/**
 * The affinity key the conversation's calls carry, or `null` when there is nothing to send.
 *
 * A provider that caches a prompt prefix decides the cache by *conversation*, so it needs one
 * stable value per session, and a gateway like OpenRouter reads it from a header
 * (`x-session-id`). The value is a digest of where the conversation lives
 * (`utils/session-format.js#sessionAffinityKey`), never the folder itself: the provider gets an
 * opaque token that leaks neither the timestamp nor the disk layout, and a resumed
 * conversation hashes to the same key it had before.
 *
 * Three ways to answer `null`, and each is deliberate:
 *
 *  - the knob was turned **off** (`config/constants.js#sessionAffinityEnabled`) — it is on by
 *    default, so this is an install asking for its requests to stay as they were;
 *  - nothing is registered (`utils/host.js#getSession`) — a bare call, a tool-level test, a
 *    front end with no session at all;
 *  - the session resolved to no folder — nothing to hash.
 *
 * A sub-agent owner names its own id (`utils/tracking-owner.js`), so a child's calls are
 * pinned to the child's own conversation rather than the orchestrator's.
 */
function currentAffinityKey() {
  if (!sessionAffinityEnabled()) return null;
  const session = getSession();
  if (!session || !session.id) return null;
  // A session that resolved its own folder (a sub-agent owner, which nests under its parent)
  // is used as-is; every other session derives one the way the tracking store does.
  const folder = typeof session.folder === 'string' && session.folder
    ? session.folder
    : sessionDir(session.id, session.dir ? { dir: session.dir } : {});
  return sessionAffinityKey(folder);
}

/**
 * The headers a provider request carries: JSON, the configured `User-Agent` when one is
 * set, and the bearer token when an API key is configured. The user agent is **opt-in**
 * (`config/constants.js#USER_AGENT`), so an install that never set it sends no header of
 * its own. The parameter defaults to the configured value so the rule is a pure function
 * the tests can drive, mirroring `buildBody(..., baseUrl = BASE_URL)`. The session-affinity
 * header is the second opt-in: `x-session-id` is sent only when a key is handed over, which
 * `currentAffinityKey()` does for a conversation and no other caller does at all.
 */
export function buildHeaders(userAgent = USER_AGENT, sessionKey = null) {
  const headers = { "Content-Type": "application/json" };
  if (userAgent) headers["User-Agent"] = userAgent;
  if (API_KEY) headers["Authorization"] = `Bearer ${API_KEY}`;
  if (sessionKey) headers["x-session-id"] = sessionKey;
  return headers;
}

export function buildBody(messages, tools, stream, baseUrl = BASE_URL, { model = MODEL } = {}) {
  // A message carrying an image is rendered in the dialect the surface being called reads,
  // and the neutral `images` field never leaves this function
  // (`api/image-content.js#applyImages`, `docs/agent/image-reading`). Ollama's *native*
  // surface is the one that takes a bare base64 array; its OpenAI-compatible surface, and
  // every other provider, takes content parts.
  const rendered = applyImages(messages, { nativeImages: isOllamaProvider(baseUrl) && !isOpenAiCompatibleSurface(baseUrl) });
  const body = { model, messages: rendered, stream };
  const toolList = Array.isArray(tools) ? tools : [];
  if (toolList.length > 0) body.tools = toolList;
  // The sampling temperature is sent only when the user configured one, so the
  // provider's own default applies otherwise (`config/constants.js#MODEL_TEMPERATURE`).
  // Sending an explicit `undefined` would serialise away in JSON, but omitting the key
  // outright keeps the request byte-identical to what it was before the knob existed.
  if (MODEL_TEMPERATURE !== null) body.temperature = MODEL_TEMPERATURE;
  // A cap on generated tokens, so a thinking model settles on an answer instead of
  // generating until the request dies. Only Ollama gets one — it is the provider this
  // knob exists for — and it is placed where that surface reads it: `max_tokens` for
  // Ollama's OpenAI-compatible API, `options.num_predict` for its native /api/chat.
  // `null` means no cap is sent and the provider's own default applies.
  if (OLLAMA_MAX_TOKENS !== null && isOllamaProvider(baseUrl)) {
    if (isOpenAiCompatibleSurface(baseUrl)) body.max_tokens = OLLAMA_MAX_TOKENS;
    else body.options = { ...body.options, num_predict: OLLAMA_MAX_TOKENS };
  }
  
  if (stream && isOllamaProvider(baseUrl)) body.think = true; // Ollama-only flag
  return body;
}

// The response shapes are normalised in their own module (api/provider-response.js);
// `normalizeUsage()` is re-exported here because it is the symbol the specs and the
// accounting layer name.
export { normalizeUsage } from './provider-response.js';

/**
 * @param {object[]} messages
 * @param {object[]|undefined} tools
 * @param {boolean} isStreaming
 * @param {AbortSignal|null} signal
 * @param {{systemPrompt?: boolean}} [options] `systemPrompt:false` omits the agent
 *   system prompt; internal calls (e.g. the context summariser behind task.md
 *   item 8) must not answer as Moncho.
 * @param {number} [options.retryDelayMs] how long to wait between attempts
 *   (`RETRY_DELAY_MS` by default). Overridable so the retry path is testable without
 *   a five-second wait.
 * @param {Function} [options.onRetry] called with `{ attempt, maxRetries, delayMs,
 *   error }` before a failed attempt is retried. A recovered attempt is *news*, not
 *   history, so the host shows it in the transient notice overlay instead of
 *   leaving an error line in the transcript forever (app/notice-overlay.js).
 * @param {string} [options.model] the model this call names, overriding the configured
 *   one. A **vision** call uses it: the model that looks at a picture is usually not the
 *   model the session works with, so `tools/read_image.js` passes
 *   `config/constants.js#VISION_MODEL` here and the rest of the session is untouched.
 */
export async function callOllama(messages, tools, isStreaming = false, signal = null, options = {}) {
  const {
    systemPrompt = true,
    onRetry = null,
    model = MODEL,
    // An explicit override wins over the computed wait, unchanged from before the throttle
    // existed (`retryDelayMs: 1` is how a suite skips the sleep). When it is absent the
    // wait is computed, `Retry-After` first (utils/provider-throttle.js#retryDelayMs).
    retryDelayMs: retryDelayOverride = null,
    throttle = providerThrottle,
  } = options;

  // Load system prompt if not cached or if cache is empty
  if (systemPrompt && !systemPromptCache) {
    systemPromptCache = await loadSystemPrompt();
  }

  // Create messages array with system prompt first, then user messages
  const ollamaMessages = [];
  
  if (systemPrompt && systemPromptCache) {
    ollamaMessages.push({ role: "system", content: systemPromptCache });
  }
  
  // The conversation half goes out through the masker; the system prompt pushed above does
  // not, because it is this project's own text rather than a secret source
  // (`utils/secret-mask.js#maskMessages`). Masking here is the second line of the defence
  // whose first line is the tool boundary (`app/tool-batch.js#modelFacingResult`).
  ollamaMessages.push(...maskMessages(messages));

  // One key for the whole call, resolved once: the conversation cannot change between the
  // attempts of a single request, and a retry must carry the same key or it would land on a
  // different provider than the attempt it is retrying (`currentAffinityKey`).
  const affinityKey = currentAffinityKey();

  const maxRetries = 3;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    // A slot is taken for the length of one attempt and never held across a backoff, so a
    // caller queued behind this one is not starved by a retry sleep. `acquire()` rejects
    // with the abort reason when the user cancelled before the call even started, and the
    // `finally` below returns the slot whichever way the attempt ends.
    let releaseSlot = null;
    try {
      releaseSlot = await throttle.acquire(signal);
      if (!isStreaming) {
        // Non-streaming call
        const response = await fetch(BASE_URL, {
          method: "POST",
          headers: buildHeaders(USER_AGENT, affinityKey),
          body: JSON.stringify(buildBody(ollamaMessages, tools, false, BASE_URL, { model })),
          signal,
        });

        if (!response.ok) {
          // A non-200 is recorded before it is raised: the status alone never says why,
          // so the log keeps the provider's own reason, the shape of the request that
          // provoked it, and whether the tool calls in that history are still answered
          // (api/provider-diagnostics.js). A streaming request is refused on exactly the
          // same grounds, so both branches record the same record.
          const failure = await recordProviderFailure({
            response,
            messages: ollamaMessages,
            tools,
            stream: isStreaming,
            url: BASE_URL,
            model: MODEL,
            attempt,
            maxRetries,
          });
          // The provider's own answer on how long to wait, carried on the error so the
          // retry path reads it (utils/provider-throttle.js#parseRetryAfter). A header the
          // provider did not send leaves this `null`, and the computed backoff applies.
          failure.retryAfterMs = parseRetryAfter(response.headers?.get?.('retry-after'));
          throw failure;
        }

        // The reasoning rides the same reply (api/provider-response.js keeps it), so
        // the `Thinking` view has a capture whether or not the call streamed.
        const payload = await response.json();
        captureThinking(payload?.message?.thinking);
        return normalizeResponse(payload);
      } else {
        // Streaming call with thinking capture
        const response = await fetch(BASE_URL, {
          method: "POST",
          headers: buildHeaders(USER_AGENT, affinityKey),
          body: JSON.stringify(buildBody(ollamaMessages, tools, true, BASE_URL, { model })),
          signal,
        });

        if (!response.ok) {
          // A non-200 is recorded before it is raised: the status alone never says why,
          // so the log keeps the provider's own reason, the shape of the request that
          // provoked it, and whether the tool calls in that history are still answered
          // (api/provider-diagnostics.js). A streaming request is refused on exactly the
          // same grounds, so both branches record the same record.
          const failure = await recordProviderFailure({
            response,
            messages: ollamaMessages,
            tools,
            stream: isStreaming,
            url: BASE_URL,
            model: MODEL,
            attempt,
            maxRetries,
          });
          // The provider's own answer on how long to wait, carried on the error so the
          // retry path reads it (utils/provider-throttle.js#parseRetryAfter). A header the
          // provider did not send leaves this `null`, and the computed backoff applies.
          failure.retryAfterMs = parseRetryAfter(response.headers?.get?.('retry-after'));
          throw failure;
        }

        const reader = response.body.getReader();

        // Clear the thinking file at the start of streaming
        await clearThinkingFile();

        // The line buffering lives in api/stream-reader.js: a read boundary routinely cuts
        // a JSON payload in half, and splitting each read on its own threw the partial line
        // away — the dropped delta was the missing space in the prose.
        // The reasoning deltas are appended as they arrive so the `Thinking` view is live,
        // but a delta boundary can fall *inside* a value, so each fragment is masked for the
        // live view and the whole trace is rewritten masked once the stream ends. That final
        // rewrite is what catches a secret split across two deltas
        // (utils/secret-mask.js#maskSecrets).
        let thinkingTrace = '';
        const fullResponse = await readStream(reader, {
          onContent: (text) => process.stdout.write(text),
          onThinking: (text) => {
            thinkingTrace += text;
            if (THINKING_FILE) fs.appendFileSync(THINKING_FILE, maskSecrets(text), 'utf-8');
          },
          onDone: () => console.log("\n\n[Streaming complete]"),
        });

        captureThinking(thinkingTrace);
        return fullResponse;
      }
    } catch (error) {
      // A cancelled task must stop immediately; retrying would ignore the
      // user's ESC / Ctrl+C and stall the prompt.
      if (signal?.aborted || error.name === 'AbortError') {
        logEvent('info', 'provider', 'call aborted by the user');
        throw error;
      }
      if (attempt < maxRetries) {
        // The provider's own `Retry-After` wins over the computed backoff, and an explicit
        // `retryDelayMs` option (how a suite skips the sleep) wins over both — see
        // utils/provider-throttle.js#retryDelayMs.
        const delayMs = retryDelayOverride ?? retryDelayMs({ attempt, retryAfterMs: error.retryAfterMs });
        const report = { attempt, maxRetries, delayMs, error };
        // One line per retried attempt: the transcript shows a transient notice, the
        // log keeps the record that outlives the session.
        logEvent('warn', 'provider', `attempt ${attempt}/${maxRetries} failed; retrying in ${delayMs}ms`, error);
        if (typeof onRetry === 'function') {
          try {
            onRetry(report);
          } catch {
            // display only: a broken notice hook must never cost the user the retry
          }
        } else {
          console.warn(`Ollama call failed (attempt ${attempt}/${maxRetries}): ${error.message}. Retrying in ${delayMs/1000} seconds...`);
        }
        // Hand the slot back *before* waiting, so the backoff does not hold the provider
        // bound while another caller could be working. `release()` is idempotent, so the
        // `finally` below is a harmless second call.
        if (releaseSlot) { releaseSlot(); releaseSlot = null; }
        await sleep(delayMs);
      } else {
        logEvent('error', 'provider', `attempt ${attempt}/${maxRetries} failed; giving up`, error);
        throw error;
      }
    } finally {
      // Whichever way the attempt ended — a return, a throw, an abort — the slot goes back.
      if (releaseSlot) releaseSlot();
    }
  }
}
