/**
 * The work-mode loop guard: the rule that a turn does not hand control back to the user
 * while `task.md` still has unchecked items, unless the model says it needs them.
 *
 * In work mode the checklist *is* the plan, and a turn that stops with items pending is a
 * turn that stopped early. The failure this guards against is a model that ends its reply
 * asking a question — or simply summarising — while four unchecked items sit in `task.md`.
 * Leaving the loop there is exactly the wrong move: nothing is finished, and the user is
 * asked to do the one thing the drive exists to avoid.
 *
 * So the guard asks **one** question before the session returns to the keyboard: with items
 * still pending and no stated need, the model is re-prompted to confirm — is it sure it needs
 * the user, or is there something left to address? Only when the model says it needs them (by
 * carrying `NEEDS_USER_MARKER`), or the list is finished, does the session go quiet.
 *
 * The marker is the *only* way to say "I need the user": a reply that merely stops is not a
 * request for help, and the guard would otherwise be trivially defeated by a model that
 * simply does not answer the question. It is a small, explicit, machine-checkable token —
 * `[NEEDS_USER]` — so the decision is deterministic rather than a judgement about prose.
 *
 * It is bounded, for the same reason `app/approach-gate.js` is: a model that never emits the
 * marker and never finishes the list would otherwise loop at full provider cost forever.
 * After `max` re-asks the guard stands down and says so (`LOOP_REASK_EXHAUSTED_NOTICE`),
 * leaving the lock on and the keyboard in charge — the user decides whether to retry.
 *
 * Pure: strings and item lists in, values out. No window, no provider, no terminal.
 *
 * @see docs/agent/loop-guard
 */

/** The token a reply carries when the model really does need the user. */
export const NEEDS_USER_MARKER = '[NEEDS_USER]';

/** Stable result code a re-ask carries, so the transcript can name it. */
export const LOOP_REASK_CODE = 'LOOP_REASKED_WITH_PENDING_ITEMS';

/** The transient notice shown while the guard re-asks instead of returning to the user. */
export const LOOP_REASK_NOTICE =
  'task.md still has unchecked items: asking the model to confirm it needs the user before returning.';

/** The notice shown when the bound is spent and the session returns to the keyboard anyway. */
export const LOOP_REASK_EXHAUSTED_NOTICE =
  'The loop guard re-asked its limit and task.md still has unchecked items; returning to the user.';

/** The instruction for a re-ask. It restates the marker, because that is how the model answers. */
export const LOOP_REASK_INSTRUCTION =
  'You ended your turn while task.md still has unchecked items. If you genuinely need the user '
  + `before continuing, say so and include ${NEEDS_USER_MARKER} in your reply. Otherwise, `
  + 'continue with the next pending item now: do the work, verify it, and mark it done with '
  + 'update_task.';

/**
 * True when a reply states that the model needs the user.
 *
 * The marker is matched literally and is case-insensitive, so `[NEEDS_USER]` and
 * `[needs_user]` both count; nothing else does. A missing or non-string reply states nothing.
 */
export function wantsUser(text) {
  return typeof text === 'string' && text.toLowerCase().includes(NEEDS_USER_MARKER.toLowerCase());
}

/** The items of a checklist that are not done yet, in order. */
export function pendingItems(items = []) {
  return (Array.isArray(items) ? items : []).filter((item) => !item?.done);
}

/**
 * Whether the session must re-ask instead of returning to the user.
 *
 * @param {object} [state]
 *   `work` whether the work lock is engaged (read live, like the drive does);
 *   `items` the parsed checklist, or `null` when there is no `task.md` at all;
 *   `reply` the assistant text that ended the turn;
 *   `reasks` how many times this turn has already been re-asked; `max` the bound.
 * @returns {boolean} true when the model must be re-prompted rather than the user
 */
export function needsReask({ work = false, items = null, reply = '', reasks = 0, max = 0 } = {}) {
  if (!work) return false;
  // A checklist that does not exist is not a pending checklist: a session with no task.md
  // has nothing to walk, so the guard has nothing to enforce.
  if (!Array.isArray(items)) return false;
  if (pendingItems(items).length === 0) return false;
  if (wantsUser(reply)) return false;
  const limit = Number.isFinite(max) && max >= 0 ? Math.floor(max) : 0;
  return reasks < limit;
}

/**
 * The prompt a re-ask hands back to the model: the instruction, then the items still open,
 * so the model is told exactly what it left unfinished rather than being asked to guess.
 */
export function formatReaskPrompt(items = []) {
  const open = pendingItems(items);
  const list = open.map((item) => `- [ ] ${String(item?.text ?? '').trim()}`).join('\n');
  return list ? `${LOOP_REASK_INSTRUCTION}\n\nStill pending:\n${list}` : LOOP_REASK_INSTRUCTION;
}
