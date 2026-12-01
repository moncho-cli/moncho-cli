/**
 * The empty-reply guard: the rule that an assistant message which says *nothing* does not
 * end a turn.
 *
 * The failure this closes is a silent one, and it costs the user the whole turn. A provider
 * can answer with a message that carries no `tool_calls` and no text at all — an empty
 * `content`, the shape a model produces when it stops without deciding anything. The turn
 * loop reads that as a *final reply* (`app/turn-runner.js`), stores a blank assistant chunk,
 * and returns to the keyboard. Nothing ran, nothing was said, and the user is left staring
 * at an empty `--- AI Response ---` with the work still pending.
 *
 * Neither existing rule catches it, and the gap is exactly where the two meet:
 *
 *  - the retry for an empty response (`!data || !data.message`) fires only when the whole
 *    answer is **missing**, not when the message arrived and holds nothing;
 *  - the approach gate reads `content` only when `tool_calls` are present, because a bare
 *    tool batch is what asks for tools before saying what they are for. A message with no
 *    calls at all never reaches it.
 *
 * So this is its own rule, and it is deterministic rather than a judgement about prose: a
 * message with no tool call and no text is **not an answer**. The loop re-asks — the model
 * is told, in a `user` chunk it can see, to continue the work or write the reply that closes
 * the turn — and the re-ask is bounded for the same reason `app/approach-gate.js` and
 * `app/loop-guard.js` bound theirs: a model that never answers would otherwise loop at full
 * provider cost with nothing to show for it.
 *
 * Pure: a message and two counters in, values out. No window, no provider, no terminal.
 *
 * @see docs/agent/empty-reply
 */

import { isApproachAnnouncement } from './approach-gate.js';

/** Stable result code a re-ask carries, so the transcript can name it. */
export const EMPTY_REPLY_CODE = 'EMPTY_REPLY_REASKED';

/** The transient notice shown while the guard re-asks instead of closing the turn. */
export const EMPTY_REPLY_NOTICE =
  'The provider answered with no text and no tool call: asking the model to continue instead of ending the turn.';

/** The notice shown when the bound is spent and the turn ends with nothing to report. */
export const EMPTY_REPLY_EXHAUSTED_NOTICE =
  'The provider kept answering with no text and no tool call; ending the turn.';

/**
 * The instruction a re-ask gives the model. It names both exits on purpose: the model must
 * either do the next step or write the reply that closes the turn — there is no third answer
 * it is allowed to give, which is the defect being refused.
 */
export const EMPTY_REPLY_INSTRUCTION =
  'Your last message carried no text and no tool call, so it answered nothing and did not end '
  + 'your turn. Continue now: either make the next tool call the work needs, or write the reply '
  + 'that closes the turn.';

/**
 * True when an assistant message says nothing: no tool call, and no prose.
 *
 * `tool_calls` being present at all is an answer — the batch is what the turn ran on — and
 * the prose test is the one the approach rule already uses (`isApproachAnnouncement`), so
 * "real text" means the same thing in both places. A missing or non-object message reads as
 * empty, because a message that cannot be read cannot be an answer either.
 */
export function isEmptyReply(message) {
  if (!message || typeof message !== 'object') return true;
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  if (calls.length > 0) return false;
  return !isApproachAnnouncement(message.content);
}

/**
 * Whether the turn must re-ask rather than accept a blank answer as its reply.
 *
 * @param {object} [state]
 *   `empties` how many blank answers this turn has already been re-asked for;
 *   `max` the bound, `0` meaning the guard is inert (a stub session,
 *   and any wiring that never declares one, behaves exactly as it did).
 * @returns {boolean} true when the model must be re-prompted instead of ending the turn
 */
export function needsEmptyReplyReask({ empties = 0, max = 0 } = {}) {
  const limit = Number.isFinite(max) && max >= 0 ? Math.floor(max) : 0;
  return empties < limit;
}
