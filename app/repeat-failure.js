/**
 * The repeat-failure detector: what the host says when the model sends the **same call,
 * with the same arguments**, and it fails again.
 *
 * The failure this exists for is the one the read-before-edit rule describes
 * (`config/prompt.md` §3.4): an `edit_file` whose `search` came from a paraphrase rather
 * than the file's own bytes comes back `SEARCH_NOT_FOUND`, and a model that does not stop
 * to read sends *the identical call again*. The refusal was already evidence; a second
 * identical failure is the signal that the evidence was not read, so the host stops
 * instructing politely and says it in the one register that is hard to skim past.
 *
 * Three decisions fix the behaviour, and each is why the module is shaped the way it is:
 *
 *  - **identity is name plus arguments, with `intent` excluded.** `intent` is the model's
 *    own commentary and changes between two attempts at the same call, so counting it
 *    would mean a genuine repeat never matched; every other argument is the call, so a
 *    single changed byte makes it a different call and the count starts over.
 *  - **a failure is a streak, and a success breaks it.** A call that failed once and then
 *    worked has been fixed — the counter is dropped rather than left to fire on an
 *    unrelated third attempt later in the session.
 *  - **the guard is stateful across batches, and injected.** Two identical failures are
 *    usually in two different assistant messages, so a per-batch counter would never reach
 *    two; the caller owns one guard for the turn and passes it down
 *    (`app/conversation-manager.js` holds it, `app/tool-batch.js` observes with it).
 *
 * Pure: the argument canonicalisation, the wording and the counter are all plain values in,
 * plain values out, so the whole rule is unit tested without a provider or a session.
 *
 * @see docs/agent/repeat-failure
 */

/** How many identical failures earn the all-caps warning. The feedback names two. */
export const REPEAT_FAILURE_THRESHOLD = 2;

/**
 * The warning injected into the model's result on the second identical failure.
 *
 * All caps on purpose: the message it competes with — a structured refusal the model
 * already ignored once — is prose, and the point of this one is that it is not skimmed.
 * It names the count, and it names the fix the read-before-edit rule already states:
 * build the next call from the bytes on disk, never from memory.
 *
 * @param {object} options
 * @param {string} [options.name] the tool that keeps failing
 * @param {number} [options.count] how many times this exact call has now failed
 * @returns {string}
 */
export function formatRepeatFailureWarning({ name = 'this call', count = 0 } = {}) {
  const times = Number(count) || 0;
  return [
    `STOP — PAY ATTENTION: ${name} HAS NOW FAILED ${times} TIMES WITH THESE EXACT ARGUMENTS.`,
    'DO NOT SEND THIS CALL AGAIN UNCHANGED — IT WILL FAIL THE SAME WAY.',
    "READ THE FILE'S OWN LINES FIRST (read_file), THEN BUILD THE NEXT CALL FROM THE BYTES",
    'THAT ARE REALLY ON DISK — NEVER FROM MEMORY, AND NEVER FROM AN EARLIER PARAPHRASE.',
      'A SEARCH THAT DOES NOT MATCH THE FILE IS NOT A SEARCH THE FILE CAN HEAL.',
      "RE-INDENTING OR RE-SPACING THE SEARCH IS NOT A NEW ATTEMPT — COPY THE FILE'S BYTES.",
    ].join(' ');
}

/** The arguments of a call with the model's own `intent` commentary removed. */
export function argsWithoutIntent(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return args;
  // A copy with the key removed, rather than a destructuring whose ignored binding the lint
  // gate would report as unused: the point is the *absence* of one key, not a local name.
  const rest = { ...args };
  delete rest.intent;
  return rest;
}

/**
 * Whitespace inside a `search` collapsed away, for `edit_file` identity only.
 *
 * The measured retry loop is a model nudging the search's whitespace between attempts —
 * re-indenting, trimming a trailing space — while the text it means stays the same. Each
 * nudge is a byte change, so the strict key counts it as a new call and the warning never
 * fires. Collapsing whitespace runs in every `search` member (top-level or inside an
 * `edits` array) makes those nudges one identity; any other byte difference still makes a
 * new one. Applied to `search` only: `replace` is the *intent* of the call, and two calls
 * that would write different text are different calls whatever their searches look like.
 */
function collapseSearches(value, depth = 0) {
  if (depth > 6) return value;
  if (Array.isArray(value)) return value.map((entry) => collapseSearches(entry, depth + 1));
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) {
      out[key] = key === 'search' && typeof value[key] === 'string'
        ? value[key].replace(/\s+/g, ' ').trim()
        : collapseSearches(value[key], depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * A stable string for a value, so two calls with the same arguments in a different key
 * order are one identity. Objects are key-sorted recursively; anything else is `JSON.stringify`,
 * and a value JSON cannot express is described by its type rather than throwing.
 */
function stableValue(value, depth = 0) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? String(value);
  }
  if (depth > 6) return '[deep]';
  if (Array.isArray(value)) return `[${value.map((entry) => stableValue(entry, depth + 1)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableValue(value[key], depth + 1)}`).join(',')}}`;
}

/**
 * The identity of a call: its tool name plus its arguments, `intent` excluded.
 *
 * `null` for a call with no name, so a malformed call can never collide with a real one.
 *
 * @param {{name?: string, args?: *}} [call]
 * @returns {?string}
 */
export function callKey({ name = '', args = null } = {}) {
  const tool = String(name ?? '').trim();
  if (tool === '') return null;
  const withoutIntent = argsWithoutIntent(args);
  // The edit tool's searches are whitespace-collapsed: a retry that only re-indents is the
  // same attempt again, and it is the loop this guard exists to interrupt.
  const identity = tool === 'edit_file' ? collapseSearches(withoutIntent) : withoutIntent;
  return `${tool}(${stableValue(identity)})`;
}

/**
 * The counter that decides when the all-caps warning is due.
 *
 * `observe()` is called once per executed call with its outcome and answers `null` most of
 * the time — either the call succeeded (the streak is dropped) or the failure is still the
 * first one. On the second identical failure, and every one after it, it answers the
 * warning the caller injects into the model's result.
 *
 * @param {{threshold?: number}} [options]
 * @returns {{
 *   threshold: number,
 *   observe: (outcome: {name?: string, args?: *, isError?: boolean}) => ?{key: string, count: number, warning: string},
 *   countOf: (call: {name?: string, args?: *}) => number,
 *   size: () => number,
 *   reset: () => void,
 * }}
 */
export function createRepeatFailureGuard({ threshold = REPEAT_FAILURE_THRESHOLD } = {}) {
  const limit = Number.isInteger(threshold) && threshold > 0 ? threshold : REPEAT_FAILURE_THRESHOLD;
  const failures = new Map();

  return {
    threshold: limit,

    observe({ name = '', args = null, isError = false } = {}) {
      const key = callKey({ name, args });
      if (!key) return null;

      if (!isError) {
        // A success means the call was fixed: the streak is broken, not paused.
        failures.delete(key);
        return null;
      }

      const count = (failures.get(key) || 0) + 1;
      failures.set(key, count);
      if (count < limit) return null;
      return { key, count, warning: formatRepeatFailureWarning({ name, count }) };
    },

    /** How many times a call with these arguments has failed in a row. */
    countOf(call = {}) {
      const key = callKey(call);
      return key === null ? 0 : failures.get(key) || 0;
    },

    /** How many distinct calls are currently failing in a row — a leak small enough to assert. */
    size() {
      return failures.size;
    },

    /** Forget every streak (a new turn, a completed item, the tests' own isolation). */
    reset() {
      failures.clear();
    },
  };
}
