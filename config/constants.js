import { resolveCommandPalette } from '../utils/command-palette.js';
import { normalizeModelResultCap } from '../utils/result-cap.js';

export const ALLOWED_COMMANDS = [
  'ls',
  'mkdir',
  'pwd',
  'cat',
  'grep',
  'find',
  'echo',
  'date',
  'whoami',
  'node',
  'git',
  'wc'
];

// `RUN_BASH_ALLOWED` names the binaries the palette holds, as a comma- or space-separated
// list; unset or unusable keeps the list above (utils/command-palette.js). It is a
// *capability* knob and not a security boundary: the fence is the container and the mount
// set (docs/agent/host-fence), and this only decides what is convenient inside it.
export const COMMAND_PALETTE = resolveCommandPalette(process.env.RUN_BASH_ALLOWED, ALLOWED_COMMANDS);

// ---------------------------------------------------------------------------
// Provider configuration
// ---------------------------------------------------------------------------
// Provider configuration. Values are injected by start.sh (via .env) and read here,
// with safe fallbacks so local/Ollama usage keeps working when no env is provided.
const RAW_BASE_URL =
  process.env.OPENAI_BASE_URL || "http://host.containers.internal:11434/api/chat";
export const BASE_URL = RAW_BASE_URL;
export const API_KEY = process.env.OPENAI_API_KEY || "";
export const MODEL = process.env.OPENAI_MODEL || "qwen3.6:35b-a3b-q4_K_M";

/** A trimmed environment value, or `null` when it is blank or unset. */
function toOptionalString(value) {
  const raw = String(value ?? '').trim();
  return raw === '' ? null : raw;
}

/**
 * The model a **vision** call names, or the configured default when none is set.
 *
 * The model an install works with is usually a text one, and asking it to look at a
 * picture is asking for a 400 rather than an answer. A vision call therefore needs a
 * model that can see, and which one that is is a property of the install rather than of
 * this code — so `VISION_MODEL` names it and the call carries the name
 * (`api/ollama.js#callOllama`).
 *
 * Unset falls back to `MODEL`: an install whose default model *is* multimodal (a modern
 * local model, most hosted ones) then needs no second variable at all, and one whose
 * model cannot see gets the provider's own clear refusal instead of a silently empty
 * description. A blank value reads as unset, the same rule every knob here follows.
 */
export const VISION_MODEL = toOptionalString(process.env.VISION_MODEL) || MODEL;

/**
 * The default ceiling on one image handed to a provider, in bytes of the **file**.
 *
 * A request body carrying an image is billed and shipped in base64, which is a third
 * larger again, so the file bound is what keeps one call from becoming a multi-megabyte
 * upload. Five mebibytes is above every ordinary screenshot, photo and diagram and well
 * under the per-image limits the hosted providers publish.
 */
export const IMAGE_MAX_BYTES_DEFAULT = 5 * 1024 * 1024;

/**
 * How large one image file may be before it is refused rather than sent, in bytes.
 *
 * Configurable through `IMAGE_MAX_BYTES`, normalised like the other bounds: `0`, `off`,
 * `none` and `unlimited` remove the ceiling, an unusable value falls back to the default
 * rather than silently removing it.
 */
export const IMAGE_MAX_BYTES = toTokenCap(process.env.IMAGE_MAX_BYTES, IMAGE_MAX_BYTES_DEFAULT);

/**
 * The `User-Agent` a provider call carries, when the user configures one.
 *
 * It is **opt-in**: `MONCHO_USER_AGENT` is sent only when it is set, so an unconfigured
 * install presents no header of its own and the provider sees the request it would have
 * seen before this knob existed. A blank or whitespace-only value reads as **unset**,
 * because an empty header is not a request anyone means to send.
 */
function toUserAgent(value) {
  return toOptionalString(value);
}

/**
 * The `User-Agent` a provider call sends, or `null` when none is configured.
 * Configurable through `MONCHO_USER_AGENT`; see `api/ollama.js#buildHeaders`.
 */
export const USER_AGENT = toUserAgent(process.env.MONCHO_USER_AGENT);

/**
 * Whether a provider call carries the conversation's **session-affinity** header.
 *
 * A provider that caches a prompt prefix bills the cached share at a discount, but only if
 * every call of one conversation reaches the same upstream — and on a gateway such as
 * OpenRouter, which may route each request to a different backend, that is not free. Sending
 * a stable per-conversation key (`api/ollama.js#buildHeaders`) pins the conversation to one
 * provider and turns the cache into a hit.
 *
 * **On by default**, because the header is inert where it is not understood: OpenRouter reads
 * `x-session-id`, and every other provider ignores a header it does not define — which is why
 * it travels as a header rather than a body field. Turning it off is the escape hatch, for an
 * install that wants its requests to stay byte-for-byte what they were before the header
 * existed.
 *
 * Read **late**, like `chunkpactionEnabled()`: the suite flips it per case, while a
 * production process never changes its environment mid-run.
 */
export function sessionAffinityEnabled() {
  const raw = String(process.env.MONCHO_SESSION_AFFINITY ?? '').trim().toLowerCase();
  // Only an explicit "no" turns it off. Unset and an unrecognised value both keep the
  // default, so a typo cannot silently disable the header — the same rule every knob here
  // follows, where the fallback is the documented default rather than the other branch.
  return !['0', 'false', 'off', 'no', 'n'].includes(raw);
}

/**
 * A sampling temperature as a number, or `null` when the value cannot be used.
 *
 * `null` is a real answer here, not a failure: the temperature is **absent** from
 * the request unless the user asks for it, so the provider's own default applies
 * exactly as it did before this knob existed. A value outside the conventional
 * 0–2 range, or one that does not parse, is treated as unset rather than sent —
 * a typo must not silently change how the model answers.
 */
function toTemperature(value) {
  const raw = String(value ?? "").trim();
  if (raw === "") return null;
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 2) return null;
  return parsed;
}

/**
 * The temperature a model call is sent with, or `null` for "do not send one".
 * Configurable through `MODEL_TEMPERATURE`; see `api/ollama.js#buildBody`.
 */
export const MODEL_TEMPERATURE = toTemperature(process.env.MODEL_TEMPERATURE);

/**
 * The default cap on tokens Ollama may generate in one response.
 *
 * A local thinking model otherwise generates into the thousands of tokens and the
 * request dies before it answers; a cap forces it to settle on a decision. The value
 * is a **default**, not a constant: `OLLAMA_MAX_TOKENS` overrides it.
 */
export const OLLAMA_MAX_TOKENS_DEFAULT = 512;

/**
 * A token cap, or `null` for "send no cap".
 *
 * Unset falls back to the default; `0`, `off`, `none` and `unlimited` turn the cap
 * **off** so the provider's own default applies; anything unparseable falls back to
 * the default rather than silently removing the cap.
 */
function toTokenCap(value, fallback) {
  const raw = String(value ?? "").trim().toLowerCase();
  if (raw === "") return fallback;
  if (["0", "off", "none", "unlimited"].includes(raw)) return null;
  return toPositiveInt(raw, fallback);
}

/**
 * How many tokens a model call may generate, or `null` for "send no cap".
 * Configurable through `OLLAMA_MAX_TOKENS`; see `api/ollama.js#buildBody`.
 */
export const OLLAMA_MAX_TOKENS = toTokenCap(process.env.OLLAMA_MAX_TOKENS, OLLAMA_MAX_TOKENS_DEFAULT);

// Alias kept for the live smoke test (agent/utils/stream-smoke-test.js).
export const OLLAMA_URL = BASE_URL;

/**
 * Best-effort provider name for the status bar (task.md: "name of the model and
 * provider"). Derived from the configured base URL, so switching providers in
 * .env needs no code change.
 */
export function detectProvider(baseUrl = BASE_URL) {
  const url = String(baseUrl || "");
  if (/openrouter\.ai/i.test(url)) return "openrouter";
  if (/api\.openai\.com/i.test(url)) return "openai";
  if (/anthropic|claude/i.test(url)) return "anthropic";
  if (/generativelanguage|gemini/i.test(url)) return "gemini";
  if (/:11434\b|\/api\/chat/.test(url)) return "ollama";
  try {
    return new URL(url).hostname || "unknown";
  } catch {
    return "unknown";
  }
}

export const PROVIDER = detectProvider(BASE_URL);

export function describeModel() {
  return {
    provider: PROVIDER,
    model: MODEL,
    baseUrl: BASE_URL,
    label: `${PROVIDER} · ${MODEL}`
  };
}

// ---------------------------------------------------------------------------
// Harness tool protocol (task.md item 6: every tool call carries an "intent")
// ---------------------------------------------------------------------------
export const INTENT_PARAM_NAME = "intent";
export const INTENT_PARAM_DESCRIPTION =
  "Short phrase describing why this tool is being called and what to do with the result.";
export const MISSING_INTENT_PLACEHOLDER = "(no intent provided)";

// ---------------------------------------------------------------------------
// Context window + compaction (task.md items 3 and 8)
// ---------------------------------------------------------------------------
function toPositiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Like `toPositiveInt`, but an explicit **`0` is a value**: it passes through instead of
 * being rewritten into the fallback.
 *
 * This exists because two settings use `0` to mean "off" — the log budgets, where it
 * turns rotation off (docs/runtime/logging). `toPositiveInt` cannot express that: it
 * applies `> 0`, so a deliberate `0` becomes the default and the documented "off" is
 * unreachable. Unset still falls back (nobody had an opinion), and junk or a negative
 * still falls back too (nobody had a *usable* one), so a typo cannot silently remove a
 * limit and leave a log growing without bound.
 */
function toNonNegativeInt(value, fallback) {
  const raw = String(value ?? "").trim();
  // Strict: `Number.parseInt` would read `12abc` as 12, and a limit taken from a mangled
  // value is worse than the default.
  if (!/^\d+$/.test(raw)) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * A share of the window, as a fraction strictly between 0 and 1.
 *
 * Accepts the three shapes a person actually writes in an env file: a fraction
 * (`0.7`), a percentage (`70`) and a percentage with the sign (`70%`). Anything
 * else — out of range, unparseable, empty — falls back, because a bad ratio must
 * never produce a split that evicts everything or keeps everything.
 */
function toRatio(value, fallback) {
  const raw = String(value ?? "").trim();
  if (raw === "") return fallback;
  const percent = raw.endsWith("%");
  const parsed = Number.parseFloat(percent ? raw.slice(0, -1) : raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  const ratio = percent || parsed >= 1 ? parsed / 100 : parsed;
  return ratio > 0 && ratio < 1 ? ratio : fallback;
}

/**
 * Like `toRatio`, but an explicit **`0` is a value** rather than a fallback.
 *
 * The jitter share uses `0` to mean "off" — a deterministic wait — and `toRatio` applies
 * `> 0`, so a deliberate `0` was rewritten into the default and the documented "off" was
 * unreachable: the jitter knob could not actually remove the jitter it names. Unset still
 * falls back, and a negative, out-of-range or unparseable value still falls back too, so a
 * typo cannot remove the bound. The share is forced strictly below 1 so it stays a
 * *fraction* of the wait: `1` would double it rather than spread it.
 */
function toRatioOrZero(value, fallback) {
  const raw = String(value ?? "").trim();
  if (raw === "") return fallback;
  const percent = raw.endsWith("%");
  const parsed = Number.parseFloat(percent ? raw.slice(0, -1) : raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  const ratio = percent || parsed >= 1 ? parsed / 100 : parsed;
  return ratio >= 0 && ratio < 1 ? ratio : fallback;
}

/** Token budget for the context window; exceeding it triggers a compaction. */
export const CONTEXT_MAX_LENGTH = toPositiveInt(process.env.CONTEXT_MAX_LENGTH, 128000);
/** The raw CONTEXT_MAX_LENGTH override, or null when the user did not set one. */
/** (task.md item 3: without an override the real total comes from the provider.) */
export const CONTEXT_MAX_LENGTH_OVERRIDE = toPositiveInt(process.env.CONTEXT_MAX_LENGTH, null);
/**
 * The one knob of the compaction split: the older share of the window that is
 * replaced by a single summary chunk. Overridable through `COMPACTION_OLD_RATIO`
 * (`0.7`, `70` and `70%` all mean the same), because how aggressively to compact
 * is a deployment decision — a small window wants a bigger evicted share than a
 * large one. Anything out of range falls back to the default.
 */
export const COMPACTION_OLD_RATIO = toRatio(process.env.COMPACTION_OLD_RATIO, 0.7);
/**
 * The newer share of the window that is kept verbatim, *derived* from the one knob
 * above so the two always sum to 1 and no second env var can contradict the first.
 */
export const COMPACTION_KEEP_RATIO = 1 - COMPACTION_OLD_RATIO;
/**
 * The smallest item section worth collapsing, in tokens (`COLLAPSE_MIN_SECTION_TOKENS`).
 *
 * The other guards already refuse a run of one chunk or one that would not shrink; this
 * is the case they cannot express — many chunks that still add up to little. A collapse
 * re-warms everything after it in the provider's cache, so a section below this floor
 * pays more to rewrite than it saves. Measured sections sit far above it (p50 28.1k), so
 * the default filters trivia without touching the common case
 * (`docs/metrics/item-collapse-sizing`). `0`, `off`, `none` and `unlimited` remove it.
 */
export const COLLAPSE_MIN_SECTION_TOKENS = toTokenCap(process.env.COLLAPSE_MIN_SECTION_TOKENS, 2000);
/** Marker prefixed to the summarised chunk so it is identifiable in the window. */
export const COMPACTION_SUMMARY_PREFIX = "[compacted summary of earlier context]";
/**
 * Marker prefixed to the chunk that names what an earlier summary left unaddressed.
 *
 * A summary of a summary loses the pending list first: the newest compaction describes
 * the work, and the older one's "things pending" is what the next summary quietly drops.
 * This chunk is the answer to that, kept ahead of the newest summary in the window.
 */
export const COMPACTION_UNADDRESSED_PREFIX =
  "[unaddressed items carried from an earlier compaction]";

// ---------------------------------------------------------------------------
// Model-call pulse (task-backlog: "keep in the context an incremental pulse on
// each model call, create a hard limit configurable defaulting to 128")
// ---------------------------------------------------------------------------
/** The hard limit of agent model calls between two resets, unless configured. */
export const PULSE_LIMIT_DEFAULT = 128;
/**
 * How many agent model calls one stretch of work may cost before the pulse line
 * tells the model the budget is spent. Configurable through `PULSE_LIMIT`;
 * anything that is not a positive integer falls back to the default.
 */
export const PULSE_LIMIT = toPositiveInt(process.env.PULSE_LIMIT, PULSE_LIMIT_DEFAULT);
/**
 * The second, higher hard limit of the model-call pulse, unless configured.
 *
 * The two limits are the two halves of the drift gate (`docs/context/call-pulse`), and
 * they escalate rather than repeat: at `PULSE_LIMIT` the model is *told* it is taking too
 * long and asked to wrap the item up, and at this one the host stops asking — it abandons
 * the item in flight, records a post-mortem and moves the checklist on. 256 is chosen so
 * the two crossings are far enough apart for the wrap-up to work and close enough that a
 * model stuck in a loop cannot spend a whole window.
 */
export const PULSE_FAIL_LIMIT_DEFAULT = 256;
/**
 * How many agent model calls one stretch of work may cost before the pulse stops asking
 * and the host takes over. Configurable through `PULSE_FAIL_LIMIT`; a value that is not a
 * positive integer, or that is not **above** `PULSE_LIMIT`, is normalised so the two
 * crossings can never coincide (`utils/task-pulse.js#normalizePulseFailLimit`).
 */
export const PULSE_FAIL_LIMIT = toPositiveInt(process.env.PULSE_FAIL_LIMIT, PULSE_FAIL_LIMIT_DEFAULT);

// ---------------------------------------------------------------------------
// The host fence's maintainer switch
// ---------------------------------------------------------------------------
/**
 * Whether the host fence (`utils/host-fence.js`) refuses the paths the host executes.
 *
 * Two flows, two audiences. A **user** runs the agent against a project they own and does
 * not read its diffs, so the fence is on and a prompt-injected model cannot write a git
 * hook or the env file the host sources. A **maintainer** develops this repository through
 * `./start.sh`, reads every diff and owns the checkout, so the fence is the thing in their
 * way: they set `MONCHO_MAINTAINER=1` and write their own hooks.
 *
 * The switch is an environment variable rather than a checkout check on purpose. The app
 * runs *inside* the container against a bind mount, so "is this the agent's checkout" would
 * mean reimplementing `bin/lib/template.sh#is_agent_checkout` in JavaScript against a path
 * the container cannot see as the host does — and it would also fire for a user who happens
 * to name their own project `moncho-cli`. An explicit variable is honest about being an
 * override, and it cannot be guessed wrong.
 *
 * It is read **when the fence is asked**, not once at import, for one concrete reason: the
 * suite runs *inside* the maintainer's container, where the variable is set, and a switch
 * frozen at module load would leave the fence off before any test ran — the refusal cases
 * could not pass, and a check that silently stops checking depending on where it runs is
 * worse than the bug it guards. A production process never changes its environment mid-run,
 * so reading late costs nothing and changes nothing there.
 */
export function hostFenceEnabled() {
  return process.env.MONCHO_MAINTAINER !== '1';
}

/**
 * Whether this process is the **maintainer flow**: the developer's own checkout, run through
 * `./start.sh`, which passes `MONCHO_MAINTAINER=1` into the container.
 *
 * The exact inverse of `hostFenceEnabled()`, and deliberately a separate name. That one asks
 * "should the host fence apply?", a question about *paths*; this one asks "whose checkout is
 * this?", a question about *whose tree it is*. They read the same variable today because one
 * flow has one meaning, but naming both keeps each call site saying which it means — so a
 * later change to one cannot silently move the other.
 */
export function maintainerMode() {
  return process.env.MONCHO_MAINTAINER === '1';
}

// ---------------------------------------------------------------------------
// The chunkpaction collapse switch
// ---------------------------------------------------------------------------
/**
 * Whether a solved item's section is collapsed into a summary and its raw chunks kept
 * as a chunkpaction capture (`docs/context/item-collapse`, `docs/context/chunkpaction`).
 *
 * **Off by default**, because the collapse trades *prefix stability* for window size, and
 * which of the two is worth more depends on where the model runs:
 *
 *  - **Locally**, the window is the cost. KV memory and prefill compute both grow with the
 *    tokens sent, nothing discounts a repeated prefix, and a small window is simply faster
 *    and cheaper. Collapsing is the win, so the operator sets `CHUNKPACTION_ENABLED=1`.
*  - **On a cloud provider**, a stable growing prefix is discounted and a rewrite is billed
   *    in full — but the cost of that rewrite depends on *where* the collapse lands, which an
   *    earlier version of this comment left out. A collapse rewrites the window from the
   *    section onward, and it only runs when an item completes, so the section is the
   *    **newest** content: the prefix before it stays cached and only the short tail after it
   *    is re-warmed. With `c` calls left in the session the collapse saves `c × 0.1 × (S − r)`
   *    and costs `r + t` (`S` the section, `r` its summary, `t` the tail), so it wins as soon
   *    as the section is large and the session is not nearly over.
   *
   * "Verbatim is cheaper" is therefore a statement about a *small* window, not about
   * collapsing at all. Measured sections are not small — p50 28.1k tokens
   * (`docs/metrics/item-collapse-sizing`) — so the case against the collapse is weaker than
   * it was first written. What still keeps the default **opt-in** is the part no archive can
   * settle: `c` above is calls *remaining*, which nothing records, and the cached-token
   * counters that would let a live session answer it are newer than the measurement. Rather
   * than flip a default on a cost model nothing has confirmed, the operator keeps the choice
   * until a session can show the rate at both ends. Two guards carry what does not need `c`:
   * the `COLLAPSE_MIN_SECTION_TOKENS` floor, and refusing to collapse a window already due
   * for compaction (`app/item-collapse-runner.js#OVER_BUDGET`), which would throw the
   * collapse away a call later.
   *
   * The flag is **opt-in**: unset means the collapse does not run, and the verbatim section
 * stays in the window. Anything that reads as "yes" (`1`, `true`, `on`, `yes`, `y`) turns it
 * on; a blank or unrecognised value stays off, because a typo must not silently rewrite the
 * window. (Turning it off never un-collapses anything already collapsed: the raw chunks are
 * still in `chunkpaction.json` and `read_chunkpaction` still reads them.)
 *
 * Like `hostFenceEnabled()` it is read **when the collapse is asked**, not once at import:
 * the suite runs in one process and needs to flip the switch per case, and a switch frozen
 * at module load would make the on path untestable. A production process never changes its
 * environment mid-run, so reading late costs nothing there.
 */
export function chunkpactionEnabled() {
  const raw = String(process.env.CHUNKPACTION_ENABLED ?? '').trim().toLowerCase();
  return ['1', 'true', 'on', 'yes', 'y'].includes(raw);
}

// ---------------------------------------------------------------------------
// Native terminal selection, instead of the conversation's own
// ---------------------------------------------------------------------------
/**
 * Whether the conversation **gives the mouse to the terminal**, so the terminal's own
 * drag-to-select and copy are used instead of this program's
 * (`docs/interface/clipboard-selection`).
 *
 * **Off by default, and opt-in.** Left unset — the normal case — this program owns the mouse:
 * a drag selects in-app and saves a file, the wheel scrolls, a click expands a tool block and
 * a click removes a message from the queue. Setting the variable to `1`, `true`, `on`, `yes`
 * or `y` hands the mouse to the terminal instead, and the terminal's own drag-to-select and
 * copy key take over.
 *
 * The two are mutually exclusive on a bare drag, because blessed turns mouse reporting on the
 * moment any mouse listener is bound (`screen.js#_listenMouse` -> `program.enableMouse()`):
 * while a terminal is reporting the mouse it sends drags to this program and keeps its own
 * selection off. So the switch is not "disable our gesture" — a bare drag would then be
 * answered by neither — but "do not ask for the mouse at all".
 *
 * **What turning it on costs, stated so nobody is surprised:** every mouse interaction in this
 * program stops, because all of them are built on reports that are no longer sent — the
 * scroll-to-copy band, the wheel, the click-to-expand tool block, and the click that removes a
 * message from the queue. Keyboard scrolling survives (`pageup`/`S-up`, `pagedown`/`S-down`,
 * `home`, `end` in `app/tui-keys.js`). A reader who wants native selection therefore trades
 * those away deliberately, which is why it is opt-in rather than the default.
 *
 * **The alternate screen bounds it.** blessed draws into the terminal's alternate screen
 * (`screen.js#enter` -> `program.alternateBuffer()`), so the terminal can select only what is
 * *drawn* — its own scrollback of a long conversation does not exist. A reader wanting the
 * older lines scrolls this program to them first, then selects.
 *
 * Read **late**, like `chunkpactionEnabled()`: the suite flips it per case, and a value frozen
 * at import would make either path untestable. An explicit "yes" (`1`, `true`, `on`, `yes`,
 * `y`) turns it **on**; anything else — unset, blank, or a value nobody intended — keeps the
 * default, because a typo must not silently take the mouse away from the reader.
 */
export function nativeSelectionEnabled() {
  const raw = String(process.env.NATIVE_SELECTION_ENABLED ?? '').trim().toLowerCase();
  return ['1', 'true', 'on', 'yes', 'y'].includes(raw);
}

// ---------------------------------------------------------------------------
// run_npm allow-list
// ---------------------------------------------------------------------------
export const NPM_ALLOWED_SUBCOMMANDS = [
  "install",
  "i",
  "uninstall",
  "remove",
  "ci",
  "ls",
  "list",
  "view",
  "outdated",
  "explain",
  "test",
  "run",
  "pkg",
  "dedupe"
];
/** Hard ceiling for a single npm invocation (ms). */
export const NPM_DEFAULT_TIMEOUT_MS = 300000;
export const NPM_MAX_TIMEOUT_MS = 900000;

// ---------------------------------------------------------------------------
// Operational log (task-backlog: "save logs in some internal local log file that
// gets auto rotated by this same deterministic code ... the usual 3 levels:
// error, warning, info and a level threshold via environment")
// ---------------------------------------------------------------------------
/**
 * Where the operational log lives. It defaults into the gitignored `agent/` tree,
 * next to the sessions, because an operational log describes the workspace it is
 * written in; the path is still resolved through the sandbox every file tool uses
 * (utils/logger.js#createLogger).
 */
export const LOG_FILE = process.env.LOG_FILE || "agent/logs/moncho.log";
/** The raw threshold; utils/logger.js#normalizeLogLevel maps `warning` → `warn`, `off` → silent. */
export const LOG_LEVEL = process.env.LOG_LEVEL || "info";
/** Bytes the live file may hold before the next line rotates it (512 KiB). `0` turns rotation off. */
export const LOG_MAX_BYTES_DEFAULT = 512 * 1024;
export const LOG_MAX_BYTES = toNonNegativeInt(process.env.LOG_MAX_BYTES, LOG_MAX_BYTES_DEFAULT);
/** Files kept in the rotation chain, the live one included. `0` turns rotation off. */
export const LOG_MAX_FILES_DEFAULT = 5;
export const LOG_MAX_FILES = toNonNegativeInt(process.env.LOG_MAX_FILES, LOG_MAX_FILES_DEFAULT);
// ---------------------------------------------------------------------------
// Streaming thinking capture (api/ollama.js)
// ---------------------------------------------------------------------------
/**
 * Where the streaming reasoning is captured instead of the transcript. It defaults
 * into the gitignored `agent/` tree, next to the sessions and the log, so a container
 * run keeps it in the state volume rather than at the root of the user's checkout.
 * The path is resolved through the sandbox (`utils/path-safety.js#resolveProjectPath`).
 */
export const THINKING_FILE = process.env.THINKING_FILE || "agent/thinking.md";

// ---------------------------------------------------------------------------
// Clipboard copies (app/clipboard-file.js, docs/interface/clipboard-selection)
// ---------------------------------------------------------------------------
/**
 * How the workspace keeps saved selections: `single` or `all`.
 *
 * `single` (the default) leaves exactly **one** file — each new copy replaces the
 * previous one, so the workspace never accumulates scratch text. `all` keeps every
 * copy under its own timestamped name, which is what a reader who wants a history
 * of selections asks for. `timestamped` and `keep` are accepted spellings of `all`,
 * and anything else falls back to `single`: the safe side of this knob is the one
 * that leaves fewer files, not more.
 */
export function normalizeClipboardKeep(value) {
  const raw = String(value ?? "").trim().toLowerCase();
  return raw === "all" || raw === "timestamped" || raw === "keep" ? "all" : "single";
}

/**
 * Whether a saved selection is kept alone or alongside a history of its own
 * (task-backlog: "an environment variable to select if the clipboard copy behavior
 * is to keep creating files, or if it should be just 1 file and it only has the last
 * copy"). Read here and passed to the writer so the rule lives in one place.
 */
export const CLIPBOARD_FILE_KEEP = normalizeClipboardKeep(process.env.CLIPBOARD_FILE_KEEP);

// ---------------------------------------------------------------------------
// Task tracking files (task.md protocol: mark done, reset the plan, next item)
// ---------------------------------------------------------------------------
export const TASK_FILE = process.env.TASK_FILE || "task.md";
export const PLAN_FILE = process.env.PLAN_FILE || "implementation_plan.md";

// ---------------------------------------------------------------------------
// Live sessions (utils/session-live.js)
// ---------------------------------------------------------------------------
/**
 * Where a running session leaves the marker that says it is open
 * (`docs/runtime/session-live`).
 *
 * **Scoped to the same store it guards**, deliberately. `listSessions()` reads
 * `agent/sessions` relative to the cwd, so the set of sessions a process can *see* is
 * already cwd-scoped — and a worktree session has a store of its own inside its worktree
 * (`docs/runtime/session-worktrees`). A registry that reached across worktrees would
 * report a session as live while the store in front of it could not open that session
 * anyway; a registry beside the store answers exactly the question that matters — "is
 * anybody holding a session *I* could claim?".
 *
 * Relative, like every other state path, so it resolves through the same sandbox
 * (`utils/path-safety.js`). Under `.moncho/` because that directory is already excluded
 * from the user's history (`bin/lib/git.sh#ensure_local_excludes`).
 */
export const LIVE_DIR = process.env.MONCHO_LIVE_DIR || ".moncho/live";

// ---------------------------------------------------------------------------
// The nudelblase endpoint (docs/protocol/nudelblase-endpoint)
// ---------------------------------------------------------------------------
/**
 * The interface the nudelblase endpoint binds unless another is asked for.
 *
 * Loopback, so an endpoint that was only ever meant for this machine cannot be reached
 * from off it (`docs/runtime/published-ports`).
 */
export const DEFAULT_NUDELBLASE_HOST = "127.0.0.1";

/**
 * The port the nudelblase endpoint listens on, or `null` for "do not listen".
 *
 * **Opt-in, and off by default.** The endpoint accepts a POST that becomes a prompt to
 * an agent that runs commands and writes files, so a session that never asked for one
 * must never open a socket — the same reasoning that keeps `MONCHO_PUBLISH` unset by
 * default. `0` is a real request for an ephemeral port, which is what a test wants.
 *
 * Read here and passed to `app/nudelblase-endpoint.js#listen`; the runner maps the
 * container port to the host (`docs/runtime/published-ports`), so publishing is the
 * deployment story and this is only the listening one.
 */
export const NUDELBLASE_PORT = normalizeNudelblasePort(process.env.MONCHO_NUDELBLASE_PORT);

/**
 * The interface the endpoint binds, defaulting to loopback.
 *
 * **Loopback is the default on purpose.** A published port maps a host port to a container
 * one, but it does not make the server listen: a process bound to `127.0.0.1` inside the
 * container is unreachable from the mapped host port, so reaching the endpoint from outside
 * needs `0.0.0.0` here (`docs/runtime/published-ports`). That is exactly why it is opt-in —
 * the endpoint accepts a POST that becomes a prompt to an agent that runs commands and
 * writes files, and a default of every interface would put it on the network by accident.
 *
 * A value that is not a usable host is **refused as the default** rather than passed on: a
 * typo would otherwise either open nothing or, worse, be taken as a name nobody meant.
 */
export const NUDELBLASE_HOST = normalizeNudelblaseHost(process.env.MONCHO_NUDELBLASE_HOST);

/**
 * A bearer token the endpoint requires, or `null` for "no authentication".
 *
 * An `agentUri` that accepts a POST is a prompt-injection endpoint (`noodles.md` §8), so
 * a deployment that exposes the port beyond loopback should set this. `null` is the
 * honest default for a loopback-only session, where the caller is already the user.
 */
export const NUDELBLASE_TOKEN = normalizeNudelblaseToken(process.env.MONCHO_NUDELBLASE_TOKEN);

/**
 * Parse `MONCHO_NUDELBLASE_PORT`: a whole port number, `0` for ephemeral, or `null`.
 *
 * A value that is not a port is **refused as `null`** rather than coerced: a typo would
 * otherwise open a socket on a port nobody chose, which is worse than not listening.
 *
 * @param {string|undefined} value the raw environment value
 * @returns {number|null}
 */
export function normalizeNudelblasePort(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  if (!/^[0-9]+$/.test(raw)) return null;
  const port = Number(raw);
  return port >= 0 && port <= 65535 ? port : null;
}

/**
 * The interface the nudelblase endpoint binds: a non-empty host, or loopback.
 *
 * There is no "off" value to share with the port: not listening is the port's `null`, and a
 * host is only ever consulted once a port has been asked for. A blank or unusable value
 * falls back to `127.0.0.1` — the safe direction, because the failure that matters is
 * binding *more* than was asked for, never less.
 *
 * @param {string|undefined} value the raw environment value
 * @returns {string}
 */
export function normalizeNudelblaseHost(value) {
  const raw = String(value ?? "").trim();
  return raw || DEFAULT_NUDELBLASE_HOST;
}

/**
 * Parse `MONCHO_NUDELBLASE_TOKEN`: a non-empty token, or `null`.
 *
 * @param {string|undefined} value the raw environment value
 * @returns {string|null}
 */
export function normalizeNudelblaseToken(value) {
  const raw = String(value ?? "").trim();
  return raw ? raw : null;
}

// ---------------------------------------------------------------------------
// Tool batches (docs/agent/tool-multicall)
// ---------------------------------------------------------------------------
/**
 * How many tool calls of one assistant message run simultaneously. A model that
 * asks for more is answered for the first N and refused for the rest, so a
 * runaway batch cannot fan out without bound.
 */
export const MAX_PARALLEL_TOOL_CALLS = 5;
/** Stable result code for a call a batch refused to run. */
export const TOO_MANY_TOOL_CALLS = "TOO_MANY_TOOL_CALLS";
/**
 * How many times one turn may be refused for asking for tools before it has addressed
 * the user (docs/agent/approach-gate). The rule is enforced, not merely instructed,
 * but a refusal that could repeat forever would let a stubborn model deadlock the
 * turn: after this many refusals the batch runs and the skip is announced.
 */
export const APPROACH_MAX_REFUSALS = toPositiveInt(process.env.APPROACH_MAX_REFUSALS, 2);

/**
 * How many rounds of tool calls one turn may run with **no stated approach** before the host
 * asks for the intent (docs/agent/approach-gate).
 *
 * This is the forgiving half of the rule. A seedless batch of *readers* is not refused — an
 * agent that opens by reading the board it was handed is orienting, not acting — so the
 * turn is allowed this many rounds to orient before the host asks, deterministically, for
 * the sentence the turn should have opened with. Two rounds is the number the backlog names:
 * enough to read the board, grep and hint, while still guaranteeing the approach is stated
 * early rather than never.
 *
 * The refusal is kept for the case it was built for — a seedless batch that would *mutate*
 * something — and `APPROACH_MAX_REFUSALS` bounds that one.
 */
export const APPROACH_GRACE_ROUNDS = toNonNegativeInt(process.env.APPROACH_GRACE_ROUNDS, 2);

/**
 * How many times the work-mode loop guard re-asks the model before it lets the session
 * return to the keyboard (docs/agent/loop-guard). While `work:on` and `task.md` still has
 * unchecked items, a turn that stopped without saying it needs the user is re-prompted —
 * the rule is enforced, not merely instructed. It is bounded for the same reason the
 * approach rule is: a model that never finishes the list and never says it needs the user
 * would otherwise loop at full provider cost forever.
 */
export const LOOP_REASK_MAX = toPositiveInt(process.env.LOOP_REASK_MAX, 2);

/**
 * How many times one turn may be re-asked after an answer that carried no text and no tool
 * call before the turn is allowed to end on it (docs/agent/empty-reply). The rule is
 * enforced, not merely instructed, but a model that never answers would otherwise loop at
 * full provider cost with nothing to show for it: after this many re-asks the blank answer
 * is accepted and the turn ends.
 */
export const EMPTY_REPLY_MAX = toPositiveInt(process.env.EMPTY_REPLY_MAX, 2);

/**
 * How the secret write gate treats a write that carries a credential into a file git tracks
 * (`docs/context/secret-write-gate`).
 *
 *  - `off`   — nothing is checked, exactly as before the gate existed;
 *  - `advice`— the write is refused **once** and the model is told why, then the next
 *              attempt is accepted: one warning per flagged write, and the model decides;
 *  - `block` — the write is refused however many times it is sent.
 *
 * Read when the write is asked rather than once at import, like `hostFenceEnabled()`: the
 * suite runs in one process and flips the level per case, while a production process never
 * changes its environment mid-run.
 */
export const SECRET_WRITE_LEVELS = Object.freeze(['off', 'advice', 'block']);

export function secretWriteLevel() {
  const raw = String(process.env.SECRET_WRITE_LEVEL ?? '').trim().toLowerCase();
  return SECRET_WRITE_LEVELS.includes(raw) ? raw : 'advice';
}

// ---------------------------------------------------------------------------
// File size budget (task-backlog: "while we chose to develop with a hard limit
// of 300 lines, this must be configurable, ......")
// ---------------------------------------------------------------------------
/**
 * The default file size budget, in lines.
 *
 * The project chose 300 lines when it was small; 1000 fits it now. The number is a
 * **default**, not a constant: it is the fallback for a configuration that is absent
 * or unusable, and it is what the agent prompt says when nobody configured otherwise.
 */
export const FILE_LINE_LIMIT_DEFAULT = 1000;
/**
 * How many lines a file may hold before it must be split along its responsibilities.
 *
 * Configurable through `FILE_LINE_LIMIT`, because a limit that fits one moment of a
 * project's life and not the next is a habit rather than a rule. The value is
 * normalised by `utils/file-size-budget.js#normalizeFileLineLimit`, so a broken
 * environment variable can never disable the rule or invert it.
 */
export const FILE_LINE_LIMIT = toPositiveInt(process.env.FILE_LINE_LIMIT, FILE_LINE_LIMIT_DEFAULT);
/**
 * The default comment budget: comment lines as a share of code lines.
 *
 * One comment line per line of code — a comment may not **outnumber** the code it
 * explains. The number is a **default**, not a constant: it is the fallback for a
 * configuration that is absent or unusable, and it is what the agent prompt says when
 * nobody configured otherwise.
 */
export const COMMENT_RATIO_DEFAULT = 1;
/**
 * A usable comment ratio: a fraction in (0, 1], else `fallback`, else the default.
 *
 * The one reading of the knob, shared by the configured constant and the rendering module
 * (`utils/comment-budget.js` re-exports it). A value above 1 is a **percentage** — `50` and
 * `50%` both mean a half — so `1` and `100%` both mean "a comment may not outnumber the
 * code it explains". Anything else falls back, so a typo can never remove the ceiling.
 */
export function normalizeCommentRatio(value, fallback = COMMENT_RATIO_DEFAULT) {
  const parse = (input) => {
    const raw = String(input ?? '').trim();
    if (raw === '') return null;
    const percent = raw.endsWith('%');
    const parsed = Number.parseFloat(percent ? raw.slice(0, -1) : raw);
    if (!Number.isFinite(parsed) || parsed <= 0) return null;
    const ratio = percent || parsed > 1 ? parsed / 100 : parsed;
    return ratio > 0 && ratio <= 1 ? ratio : null;
  };
  return parse(value) ?? parse(fallback) ?? COMMENT_RATIO_DEFAULT;
}
/**
 * How much of a file may be comment before it is telling a story.
 *
 * Configurable through `COMMENT_RATIO` (`0.5`, `50` and `50%` all mean the same), because
 * the right share is a project's decision. Normalised by `normalizeCommentRatio` above, so
 * a broken value can never remove the ceiling.
 */
export const COMMENT_RATIO = normalizeCommentRatio(process.env.COMMENT_RATIO, COMMENT_RATIO_DEFAULT);
/** The guidance a refused call carries, so the model can correct itself. */
export const TOO_MANY_TOOL_CALLS_GUIDANCE =
  `Ask for at most ${MAX_PARALLEL_TOOL_CALLS} tools at a time and wait for their results before the next batch.`;

// ---------------------------------------------------------------------------
// The shared provider throttle (utils/provider-throttle.js)
// ---------------------------------------------------------------------------
// One provider, many callers. A single conversation calls the model one call at a
// time, so nothing here was needed while that was the only shape; the moment a turn
// can run several sub-agents at once, the calls fan out and the provider answers 429 —
// or, worse, bans the key. So the bound is **the provider's**, not one agent's, and it
// lives in one place every caller goes through.

/**
 * How many provider calls may be **in flight at once**, across every agent.
 *
 * This is the concurrency half of the bound, and it is distinct from the rate below:
 * a provider can allow 60 requests a minute and still refuse 20 open at the same
 * instant. `2` is deliberately low — enough to overlap two sub-agents' thinking, few
 * enough that a hosted provider never sees a burst — and it is a **default**: the knob
 * is there because a local Ollama wants a different number from a cloud endpoint.
 */
export const MAX_INFLIGHT_PROVIDER_CALLS = toPositiveInt(process.env.MAX_INFLIGHT_PROVIDER_CALLS, 2);

/**
 * How many provider calls may be **started per minute**, across every agent.
 *
 * The rate half of the bound, as a token bucket: the bucket holds this many tokens and
 * refills at this rate, and a call that finds it empty waits rather than failing. The
 * default is the documented rate of many hosted chat endpoints; a local install can
 * raise it, and `0` is not accepted — a zero rate would deadlock every call, so junk and
 * zero both fall back to the default rather than silently stopping all work.
 */
export const PROVIDER_REQUESTS_PER_MINUTE = toPositiveInt(process.env.PROVIDER_REQUESTS_PER_MINUTE, 60);

/**
 * The first backoff, in milliseconds, for a provider call that failed.
 *
 * It **equals the old fixed retry delay** (`api/ollama.js`'s `RETRY_DELAY_MS`, once 5000)
 * on purpose: with the defaults and no `Retry-After`, the wait a single caller sees is
 * byte-for-byte the one it saw before this module existed, so the throttle is purely
 * additive until it is asked for more.
 */
export const PROVIDER_RETRY_BASE_MS = toPositiveInt(process.env.PROVIDER_RETRY_BASE_MS, 5000);

/**
 * The ceiling one retry wait may reach, in milliseconds.
 *
 * Exponential backoff without a ceiling climbs past any provider's rate window and
 * leaves the user waiting on a call that could have been retried; the cap keeps the
 * last attempt prompt. It is the ceiling on the **whole** wait: the exponential is capped
 * at it and the jitter is then fitted *inside* it, so no branch ever exceeds it — which is
 * what makes it a bound rather than a suggestion. It caps a provider's own `Retry-After`
 * the same way, so a hostile or mistaken header cannot stall a turn for an hour.
 */
export const PROVIDER_RETRY_MAX_MS = toPositiveInt(process.env.PROVIDER_RETRY_MAX_MS, 60000);

/**
 * The random share added to a backoff, as a fraction of the computed wait (0–1).
 *
 * Jitter is what stops several agents that failed together from retrying **together**:
 * without it, N callers back off the same amount and hit the provider as one burst again,
 * which is the thundering herd the whole module exists to prevent. `0` is allowed and
 * means "no jitter" — a deterministic wait, which is what a test asks for.
 */
export const PROVIDER_RETRY_JITTER = toRatioOrZero(process.env.PROVIDER_RETRY_JITTER, 0.5);


// ---------------------------------------------------------------------------
// Read tools (task-backlog: "the blob tool when the parameters are too lax gives
// gigantic responses, the tool should reject losely defined arguments, same with
// other tools, and read_file should also have some sort of by default truncation,
// suggesting the model to first run greps and only read files after discovering
// context")
// ---------------------------------------------------------------------------
/**
 * The page `read_file` returns when the model does not ask for one.
 *
 * A bare read used to return the whole file, so one call on a generated bundle or a
 * data file could spend the window by itself and force a compaction. The number is a
 * **default**, not a limit on what the tool can do: `READ_MAX_LINES` configures it,
 * and `off` / `0` / `none` / `unlimited` remove it so the old behaviour is one
 * variable away. 2000 lines sits well above any file this project's own budget
 * allows (1000 lines, ceiling 1500), so a legitimate read is never capped and only the
 * pathological one is.
 */
export const READ_MAX_LINES_DEFAULT = 2000;
/**
 * How many lines one `read_file` page may hold unless the model asks for fewer.
 * Configurable through `READ_MAX_LINES`; a page the cap stopped is marked
 * `truncated=true` and reports `lines=<returned>/<total>` so the model can page.
 */
export const READ_MAX_LINES = toTokenCap(process.env.READ_MAX_LINES, READ_MAX_LINES_DEFAULT);

// ---------------------------------------------------------------------------
// The model-facing bound on one tool result (utils/result-cap.js)
// ---------------------------------------------------------------------------
/**
 * The ceiling on one tool result as the **model** receives it, in characters.
 *
 * A tool result becomes a `tool` chunk, and that chunk is re-sent on every following call
 * of the session — so a single enormous result is not paid for once, it is paid for for the
 * rest of the conversation, and it can force a compaction that discards everything else.
 * `run_bash` and `blob` bound their own output; a result any other tool produces has no
 * bound at all, so the batch bounds the model-facing text and keeps the whole body in the
 * capture store, where `read_capture` pages it (`utils/result-cap.js`). The user's own
 * screen keeps the whole result: the cap is model-facing only.
 *
 * 100000 characters is roughly 25k tokens — under a quarter of the smallest sensible
 * window, above every ordinary result, and small enough that one runaway answer is a
 * preview rather than the window.
 */
export const MODEL_RESULT_MAX_CHARS_DEFAULT = 100000;
/**
 * How many characters one tool result may carry into the model's context before the rest is
 * kept behind a `read_capture` handle. Configurable through `MODEL_RESULT_MAX_CHARS`, whose
 * `0` / `off` / `none` / `unlimited` spellings remove the bound (`normalizeModelResultCap`).
 */
export const MODEL_RESULT_MAX_CHARS = normalizeModelResultCap(
  process.env.MODEL_RESULT_MAX_CHARS,
  MODEL_RESULT_MAX_CHARS_DEFAULT,
);

/**
 * Hard ceilings on what one `blob` call may return, whatever the model asks for.
 *
 * The defaults (8 files, 40 KiB each, 120 KiB total) already bound a bare call; the
 * ceilings bound the *request*, so a raised `maxFiles` / `maxTotalBytes` cannot turn
 * a loose call into a gigantic response. They are deliberately generous — several
 * times the default — because they exist to stop a runaway, not to ration a
 * deliberate read.
 */
export const BLOB_MAX_FILES_CEILING = 40;
export const BLOB_MAX_BYTES_PER_FILE_CEILING = 256 * 1024;
export const BLOB_MAX_TOTAL_BYTES_CEILING = 512 * 1024;

// ---------------------------------------------------------------------------
// Sub-agents (app/subagent-runtime.js)
// ---------------------------------------------------------------------------
// A sub-agent is a second context window with its own bounded pulse, so the three
// bounds below exist to stop a runaway child: how long it may work, how many run at
// once, and how much of its transcript (none of it, in fact) reaches the parent.
// Every one of them is a **default**, normalised like the knobs above, because a
// broken environment variable must never be able to remove a bound.

/**
 * How many model calls one sub-agent may spend before its runtime stops it.
 *
 * A child gets the **full** default budget (`PULSE_LIMIT_DEFAULT`) rather than a small
 * one of its own: a probe that reads a few files, greps and answers is the easy case,
 * and the one that matters is the search that needs a dozen reads — stopping that at 12
 * calls made the child answer "reached its model-call budget without a final answer"
 * where a few more calls would have finished it. Read on the child's **own** pulse,
 * never the parent's, so a child that loops cannot advance the parent's counter.
 */
export const SUBAGENT_MAX_MODEL_CALLS = toPositiveInt(process.env.SUBAGENT_MAX_MODEL_CALLS, PULSE_LIMIT_DEFAULT);

/**
 * How many sub-agents may run at once under one orchestrator.
 *
 * This is *not* the provider bound (`MAX_INFLIGHT_PROVIDER_CALLS`, which caps the calls
 * themselves); it bounds how many children the host will track and paint at a time, so a
 * model that spawns twenty gets a structured refusal rather than twenty half-open
 * sessions. The provider throttle is still what actually protects the endpoint.
 */
export const SUBAGENT_MAX_INFLIGHT = toPositiveInt(process.env.SUBAGENT_MAX_INFLIGHT, 3);

/**
 * The ceiling on the single summary a sub-agent returns to its parent, in characters.
 *
 * The whole point of a sub-agent is that its transcript — every read, every grep, every
 * tool result — stays **out** of the parent window, and only one summary crosses back
 * (`app/subagent-runtime.js`). Without a cap that summary could be a transcript in
 * disguise, so it is bounded here; the child keeps its own `read_capture` handles, so a
 * bulky finding is still reachable rather than lost.
 */
export const SUBAGENT_RESULT_MAX_CHARS = toPositiveInt(process.env.SUBAGENT_RESULT_MAX_CHARS, 4000);

/**
 * How much of the main context each sub-agent may use, as a fraction (0–1).
 *
 * A child exists to read broadly and hand back a sentence, so it needs real room — a
 * quarter of the main window (`0.25`, ~32k on a 128k default) lets it read half a dozen
 * files and grep the tree without ever touching the parent's budget. The value is a
 * **fraction of `CONTEXT_MAX_LENGTH` rather than an absolute**, so one knob keeps the child
 * proportionate on any provider: shrinking the main window shrinks every child with it,
 * which is the property an absolute number would lose.
 */
export const SUBAGENT_CONTEXT_RATIO = toRatio(process.env.SUBAGENT_CONTEXT_RATIO, 0.25);

/**
 * The token budget one sub-agent window is sized to.
 *
 * Derived from the ratio above so the two can never disagree, and floored to a whole token
 * count. This is the value `app/subagent-runtime.js` hands `new ContextWindow`: when the
 * child's own window outgrows it, the runtime compacts the child **itself** (the child is
 * denied `compact_context`, which would reach the parent's window), so this is a real bound
 * on what a child can carry, not a label.
 */
export const SUBAGENT_CONTEXT_TOKENS = Math.max(1, Math.floor(CONTEXT_MAX_LENGTH * SUBAGENT_CONTEXT_RATIO));

/**
 * The name of the tool that spawns a sub-agent.
 *
 * One place names it because three do different jobs with the same string: `tools/investigate.js`
 * declares it, the promotion writes it into the chunk's signature so the replay names the call
 * that produced a child's answer (`app/subagent-promote.js`), and the mode policy lists it as
 * the tool that reaches children. A second spelling in any of them would make a promoted
 * result unattributable to the call the model made.
 */
export const SUBAGENT_TOOL_NAME = 'investigate';

/**
 * How much of one step a sub-agent's durable capture keeps, in characters.
 *
 * A child's capture (`utils/subagent-capture.js`) grows as it works, so that a crash, a
 * killed process or a resumed session still holds whatever the child had already produced.
 * The capture is a **record for a reader**, never a window: nothing in it is sent to a
 * provider. That is what makes a bound necessary rather than optional — a child that read a
 * 40 KB blob would otherwise write a transcript in disguise, and the whole point of a
 * sub-agent is that its transcript stays out of the conversation.
 *
 * The bound is per **step**, not per file: the number of steps needs no cap of its own,
 * because a child's steps are already bounded by its own model-call budget
 * (`SUBAGENT_MAX_MODEL_CALLS`) and the per-batch tool cap (`MAX_PARALLEL_TOOL_CALLS`).
 */
export const SUBAGENT_CAPTURE_MAX_TEXT = toPositiveInt(process.env.SUBAGENT_CAPTURE_MAX_TEXT, 4000);
