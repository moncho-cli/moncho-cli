import {
  PULSE_LIMIT,
  PULSE_LIMIT_DEFAULT,
  PULSE_FAIL_LIMIT,
  PULSE_FAIL_LIMIT_DEFAULT,
} from '../config/constants.js';

/**
 * The model-call pulse (task-backlog: "keep in the context an incremental pulse on
 * each model call, create a hard limit configurable defaulting to 128, and instruct
 * via config/prompt.md to honor this value. reset it to 0 after marking an item as
 * completed or running compaction").
 *
 * One line, counting how many **agent** model calls the current stretch of work has
 * cost. The counter is **internal**: the line is paused (`formatPulseText`), so the
 * model only learns of it through the one notice raised at the crossing.
 *
 * Three decisions this module fixes:
 *
 *  - **the line is generated per call, never stored as a chunk.** A chunk would
 *    need one entry per call, so N calls would cost N lines of context forever, and
 *    a chunk could land between an assistant `tool_calls` message and its `tool`
 *    results — a window the provider pairs strictly. The line is therefore the
 *    second message of the request, replaced on every call: the model always sees
 *    the *current* count, and a recorded session stays the conversation itself
 *    (`docs/runtime/session-store`).
 *  - **there are two limits, and they escalate.** `PULSE_LIMIT` (128) is the *wrap-up*
 *    limit: crossing it raises one notice telling the model it is taking too long and to
 *    finish the item in flight. `PULSE_FAIL_LIMIT` (256) is the *failure* limit: crossing
 *    it is where the host stops asking and takes over — it abandons the item, writes a
 *    post-mortem and moves the checklist on (the drift gate, `app/drift-gate.js`).
 *  - **the limit is instructive, not enforcing.** The backlog asks `prompt.md` to
 *    make the model honour the value. Refusing the call beyond it would deadlock the
 *    turn — the model is only able to reset the pulse *by calling a tool*. So the
 *    count keeps climbing, the wording turns imperative past the cap, and the host
 *    raises one transient notice the moment each limit is crossed.
 *  - **a call is counted when it is about to be sent**, so the line the model reads
 *    names the very call it rides on ("model call 4 of 30").
 *  - **the failure limit is always above the wrap-up limit.** A configuration that put
 *    them the other way round, or made them equal, would raise both crossings — and run
 *    the drift gate — before the model was ever told to wrap up, so it is normalised
 *    (`normalizePulseFailLimit`) rather than trusted.
 *
 * Pure: no clock, no provider, no terminal, so the counter and its wording are unit
 * testable on their own.
 */

/** The marker every pulse line starts with, so an agent can recognise one. */
export const PULSE_MARKER = '[pulse]';

/**
 * The marker every **host-authored** message starts with.
 *
 * A host message is delivered as a `user` chunk — the model must read it as something
 * said to it — so the marker is the only thing that keeps it from being mistaken for
 * the person's own words (`app/undo-command.js` refuses to rewind to one).
 */
export const HOST_MARKER = '[host]';

/** The reasons a pulse may be reset to 0, the two the backlog names included. */
export const PULSE_RESET_REASONS = Object.freeze(['start', 'manual', 'item-completed', 'compaction', 'drift-abandoned']);

/**
 * A usable hard limit: a positive integer, else `fallback`, else the default 128.
 * Invalid input is never `NaN` and never negative — a broken environment variable
 * must not be able to disable or invert the pulse.
 */
export function normalizePulseLimit(value, fallback = PULSE_LIMIT_DEFAULT) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  const spare = Number.parseInt(String(fallback ?? ''), 10);
  return Number.isFinite(spare) && spare > 0 ? spare : PULSE_LIMIT_DEFAULT;
}

/**
 * The failure limit, always **strictly above** the wrap-up limit.
 *
 * A usable value is a positive integer; anything else falls back to `PULSE_FAIL_LIMIT_DEFAULT`,
 * and — whatever the value or the fallback — the answer is at least `wrapLimit + 1`. The two
 * limits drive two very different host actions (a notice telling the model to wrap up, and the
 * drift gate abandoning the item), so a configuration that put them the other way round, or
 * made them equal, would fire the abandonment before the model was ever warned. Normalising
 * here means a broken environment variable can neither disable the second limit nor collapse
 * the two crossings into one.
 *
 * @param {*} value the configured value (`PULSE_FAIL_LIMIT`)
 * @param {number} [fallback] the default to fall back to
 * @param {number} [wrapLimit] the wrap-up limit the answer must exceed
 * @returns {number}
 */
export function normalizePulseFailLimit(value, fallback = PULSE_FAIL_LIMIT_DEFAULT, wrapLimit = PULSE_LIMIT) {
  const wrap = normalizePulseLimit(wrapLimit);
  const parsed = Number.parseInt(String(value ?? ''), 10);
  const usable = Number.isFinite(parsed) && parsed > 0
    ? parsed
    : normalizePulseLimit(fallback);
  // Strictly above the wrap-up limit: equal limits would run the drift gate on the very call
  // that first warns the model, which is the collapse the two crossings exist to avoid.
  return Math.max(usable, wrap + 1);
}

/**
 * The line carried by the request: plain, one line, and it says what clears the
 * counter — the two resets the backlog names.
 * 
 * REMOVED BECAUSE THIS BREAKS CACHE HIT PERFORMANCE
 */
export function formatPulseText({ count = 0, limit = PULSE_LIMIT } = {}) {
  return "";

  const used = Math.max(0, Math.trunc(Number(count) || 0));
  const cap = normalizePulseLimit(limit);
  const remaining = cap - used;
  if (remaining > 0) {
    return `${PULSE_MARKER} model call ${used} of ${cap} — ${remaining} left.`
      + ' Reset to 0 by completing a task.md item (update_task).';
  }
  return `${PULSE_MARKER} model call ${used} of ${cap} — hard limit reached.`
    + ' Stop starting new work and complete the current task.md item'
    + ' (update_task action "complete"), which resets the pulse to 0.';
}

/**
 * The wrap-up notice: the first limit crossed. The model is still in charge — it is told it
 * is taking too long and what to do about it, which is the whole point of warning before the
 * host takes the item away.
 */
export function formatPulseLimitNotice({ count = 0, limit = PULSE_LIMIT } = {}) {
  const used = Math.max(0, Math.trunc(Number(count) || 0));
  const cap = normalizePulseLimit(limit);
  return `Model-call pulse passed its wrap-up limit: call ${used} of ${cap}. You are taking too long on this item.`
    + ' Stop starting new work and complete the current task.md item'
    + ' (update_task action "complete"), which resets the pulse to 0.';
}

/**
 * The wrap-up warning as the **model** receives it — the other half of
 * `formatPulseLimitNotice`.
 *
 * The notice is the overlay's line: it says what the host is doing so the *user* can see it,
 * and `notifyNotice` is presentation only. This one is the model's copy, and it is delivered
 * differently on purpose — as one `user` chunk appended at the top of the turn loop
 * (`app/turn-runner.js#injectPulseWarning`), never as a line in the per-call prelude. A
 * prelude line is rebuilt for every call, so it would change the request bytes on the
 * crossing call and — once it stopped riding on the calls after it — break the prefix every
 * later call shares, which is exactly the cache the paused line protects. A chunk only ever
 * grows the prefix, so a later call still repeats an earlier one byte-for-byte.
 *
 * The `[host]` marker is deliberate: the model wrote none of this, so the text must not read
 * as the user's own words. It names the crossing, the action that refills the budget
 * (`update_task`), and the consequence of ignoring it — the signal `config/prompt.md` §9 asks
 * the model to act on.
 */
export function formatPulseWrapUpMessage({ count = 0, limit = PULSE_LIMIT } = {}) {
  const used = Math.max(0, Math.trunc(Number(count) || 0));
  const cap = normalizePulseLimit(limit);
  return `${HOST_MARKER} model-call budget: the wrap-up limit was passed at call ${used} of ${cap}.`
    + ' You are taking too long on this item. Stop starting new work and finish it: verify what you'
    + ' changed and call update_task action "complete", which refills the budget.'
    + ' Past the higher failure limit the host abandons the item without you — it marks it failed,'
    + ' records a post-mortem and moves the checklist on.';
}

/**
 * The failure notice: the second, higher limit crossed. By the time it is raised the drift
 * gate has already decided (app/drift-gate.js), so this only explains what the host did — the
 * item in flight is abandoned, a post-mortem is written and the checklist moves on.
 */
export function formatPulseFailNotice({ count = 0, limit = PULSE_FAIL_LIMIT, wrapLimit = PULSE_LIMIT } = {}) {
  const used = Math.max(0, Math.trunc(Number(count) || 0));
  const cap = normalizePulseFailLimit(limit, PULSE_FAIL_LIMIT_DEFAULT, wrapLimit);
  return `Model-call pulse passed its failure limit: call ${used} of ${cap}.`
    + ' The item in flight is being abandoned: a post-mortem is recorded and the loop moves on to the next item.';
}

/**
 * The counter itself.
 *
 * `tick()` counts the call that is about to be sent and reports two independent crossings,
 * each raised **once per stretch of work**:
 *
 *  - `crossed` — the wrap-up limit (`limit`) was just passed, so the host warns the model to
 *    finish the item in flight;
 *  - `failed` — the failure limit (`failLimit`) was just passed, so the host stops
 *    instructing and takes over (the drift gate, `app/drift-gate.js`).
 *
 * `reset(reason)` puts the count back to 0, records why, and arms both crossings again: a
 * completed `task.md` item and a compaction are the two moments the backlog names.
 */
export function createTaskPulse({ limit = PULSE_LIMIT, failLimit = PULSE_FAIL_LIMIT } = {}) {
  const cap = normalizePulseLimit(limit);
  const fail = normalizePulseFailLimit(failLimit, PULSE_FAIL_LIMIT_DEFAULT, cap);
  let count = 0;
  let resets = 0;
  let resetReason = 'start';
  let limitAnnounced = false;
  let failAnnounced = false;

  const report = (extra = {}) => ({
    count,
    limit: cap,
    failLimit: fail,
    remaining: Math.max(0, cap - count),
    failRemaining: Math.max(0, fail - count),
    over: count > cap,
    failed: count > fail,
    resets,
    resetReason,
    text: formatPulseText({ count, limit: cap }),
    ...extra,
  });

  return {
    /** The wrap-up limit, as configured (default 128). */
    get limit() {
      return cap;
    },
    /** The failure limit, as configured (default 256, always above the wrap-up limit). */
    get failLimit() {
      return fail;
    },
    /** How many calls the current stretch of work has cost. */
    get count() {
      return count;
    },
    /** Count the call this line is about to ride on. */
    tick() {
      count += 1;
      // Each crossing is announced exactly once: it is news, and re-announcing it on every
      // later call would drown the notice overlay. The two are independent, because the
      // stretch can be past the wrap-up limit for a while before it reaches the failure one.
      const crossed = count === cap + 1 && !limitAnnounced;
      if (crossed) limitAnnounced = true;
      const failed = count === fail + 1 && !failAnnounced;
      if (failed) failAnnounced = true;
      return report({ crossed, failedCrossing: failed });
    },
    /** Put the counter back to 0, recording why (see PULSE_RESET_REASONS). */
    reset(reason = 'manual') {
      count = 0;
      resets += 1;
      resetReason = String(reason ?? '').trim() || 'manual';
      limitAnnounced = false;
      failAnnounced = false;
      return report({ reason: resetReason });
    },
    /** The line, without counting anything (a read, not a tick). */
    text() {
      return formatPulseText({ count, limit: cap });
    },
    /** The same line as the `system` message the request carries. */
    message() {
      const line = formatPulseText({ count, limit: cap });
      return line ? { role: 'system', content: line } : null;
    },
    /** A snapshot for the host, the notice and the tests. */
    stats() {
      return report();
    },
  };
}
