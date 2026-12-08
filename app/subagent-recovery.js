import { analyzeToolPairing } from '../api/provider-analysis.js';
import { SUBAGENT_TOOL_NAME } from '../config/constants.js';
import { formatToolResultChunk } from './tool-call-format.js';
import { SUBAGENT_CAPTURE_STATUS, subAgentCaptureOutcome } from '../utils/subagent-capture.js';
import { readSubAgentCapture } from '../utils/subagent-capture-store.js';
import { logEvent } from '../utils/logger.js';

/**
 * **Recovering an interrupted fan-out** (`docs/context/subagents`).
 *
 * A child's working is deliberately absent from the parent's window, so a fan-out that never
 * finished used to leave the parent's *record* with nothing at all — and, worse, with something
 * broken. The assistant chunk carrying the `investigate` calls is stored **before** the batch
 * dispatches (`app/tool-batch.js`), and the autosave writes it on the leading edge
 * (`app/session-autosave.js`), so a crash in the middle of a fan-out leaves a stored history
 * whose `tool_calls` have no matching `tool` results. The resume path restores that verbatim
 * (`app/session-open.js#restoreIntoWindow`), and a provider refuses such a history with a 400 —
 * permanently, because the history is carried from call to call. The session is then unusable
 * *and* the captures the children wrote are unreachable through it, which is exactly backwards:
 * the crash is when they matter most.
 *
 * This module is the repair, and it is deliberately the **pure** half: given the stored chunks
 * and a way to read a child's capture, it answers which calls are unanswered, which of them were
 * `investigate` calls, what each child had produced, and the one `tool` chunk per call that makes
 * the history well-formed again. The filesystem half is `utils/subagent-capture-store.js` and the
 * wiring is the caller's (`app/session-open.js`).
 *
 * Three rules keep it honest:
 *
 *  - **only a dangling `investigate` call is touched.** A history can be unbalanced for reasons
 *    that have nothing to do with sub-agents (a compaction that split a batch, a hand-edited
 *    record), and inventing a result for a `read_file` would be a lie about what the tool
 *    returned. A call this module cannot explain is left alone.
 *  - **a child's capture is what answers the call.** The result chunk carries the child's own
 *    status and the finding it had already reached, marked `[error]` when it never landed — so
 *    the model reads what really happened instead of a fabricated success.
 *  - **the repair is additive.** It appends `tool` chunks and never rewrites or drops an existing
 *    one, so a history that was already well-formed is returned unchanged and a resumed
 *    conversation keeps every byte it had.
 *
 * @see docs/context/subagents
 */

/** The marker the recovered chunk's intent carries, so a reader can tell it from a live result. */
export const SUBAGENT_RECOVERY_INTENT = 'sub-agent result (recovered after an interrupted run)';

/** The statuses that mean a child never handed back a finding. */
const UNFINISHED = new Set([
  SUBAGENT_CAPTURE_STATUS.RUNNING,
  SUBAGENT_CAPTURE_STATUS.FAILED,
  SUBAGENT_CAPTURE_STATUS.CANCELLED,
  SUBAGENT_CAPTURE_STATUS.EXHAUSTED,
]);

/**
 * The `investigate` calls in a history that no `tool` chunk answers.
 *
 * The pairing analysis is `api/provider-analysis.js#analyzeToolPairing` — the same reader the
 * provider diagnostic uses, so "unanswered" means one thing in this codebase rather than two.
 * This function only narrows it to the calls a sub-agent could have answered.
 *
 * @param {object[]} chunks the stored history
 * @returns {{id: string, name: string, args: string|null}[]} the dangling sub-agent calls, in order
 */
export function danglingSubAgentCalls(chunks = []) {
  const list = Array.isArray(chunks) ? chunks : [];
  const { unansweredCalls } = analyzeToolPairing(list);
  if (unansweredCalls.length === 0) return [];

  const wanted = new Set(unansweredCalls);
  const found = [];
  for (const chunk of list) {
    if (!chunk || chunk.role !== 'assistant' || !Array.isArray(chunk.tool_calls)) continue;
    for (const call of chunk.tool_calls) {
      const id = call?.id ? String(call.id) : '';
      if (!id || !wanted.has(id)) continue;
      const name = String(call?.function?.name ?? '').trim();
      // Only the spawn tool: a dangling `read_file` is a different bug with a different answer,
      // and inventing a result for it would misreport what the tool did.
      if (name !== SUBAGENT_TOOL_NAME) continue;
      found.push({
        id,
        name,
        args: typeof call?.function?.arguments === 'string' ? call.function.arguments : null,
      });
    }
  }
  return found;
}

/**
 * The children a spawn's captures describe, read from the folder the spawn's children live in.
 *
 * A child's folder is `<sessions>/<parent>/subagents/<child>` (`utils/tracking-owner.js`), and
 * its capture records the parent call it answers. The reader is injected so the whole pairing is
 * provable without a filesystem, and a child whose capture cannot be read is simply absent —
 * a broken file must never block the repair.
 *
 * @param {object} options
 * @param {string} options.parentFolder the parent session's folder
 * @param {string[]} [options.children] the child ids to read (the caller lists the directory)
 * @param {Function} [options.readCapture] `(folder) => record|null`; defaults to the real store
 * @returns {object[]} one outcome per readable capture, in the order given
 */
export function readChildCaptures({ parentFolder, children = [], readCapture = readSubAgentCapture } = {}) {
  const base = String(parentFolder ?? '').replace(/\/+$/, '');
  if (base === '') return [];
  const list = Array.isArray(children) ? children : [];
  const outcomes = [];
  for (const child of list) {
    const id = String(child ?? '').trim();
    if (id === '') continue;
    let record = null;
    try {
      record = readCapture(`${base}/subagents/${id}`);
    } catch {
      record = null;
    }
    const outcome = subAgentCaptureOutcome(record);
    if (outcome) outcomes.push(outcome);
  }
  return outcomes;
}

/**
 * Which captures answer one dangling call.
 *
 * A capture answers a call when it recorded that call id. A capture that recorded **no** call id
 * (written before the field existed, or by a spawn whose parent call could not be resolved) is
 * matched by position instead: the children of one spawn are the ones left over once every call
 * with an exact match has taken its own. That fallback is deliberately last and deliberately
 * conservative — it never steals a child from a call that named it.
 *
 * @param {object[]} outcomes the readable captures
 * @param {object[]} calls the dangling calls, in order
 * @returns {Map<string, object[]>} call id -> the captures answering it
 */
export function attributeCaptures(outcomes = [], calls = []) {
  const list = Array.isArray(outcomes) ? outcomes : [];
  const dangling = Array.isArray(calls) ? calls : [];
  const byCall = new Map(dangling.map((call) => [call.id, []]));
  const unclaimed = [];

  for (const outcome of list) {
    const callId = typeof outcome?.callId === 'string' && outcome.callId !== '' ? outcome.callId : null;
    if (callId && byCall.has(callId)) byCall.get(callId).push(outcome);
    else unclaimed.push(outcome);
  }

  // The leftovers go to the calls that took none, in order: a spawn's children are stored in
  // question order, so the first unanswered spawn takes the first orphans.
  const empty = dangling.filter((call) => byCall.get(call.id).length === 0);
  empty.forEach((call, index) => {
    const orphan = unclaimed[index];
    if (orphan) byCall.get(call.id).push(orphan);
  });

  return byCall;
}

/**
 * The result text one dangling call is answered with.
 *
 * A child that landed before the crash is reported as a success with the finding it reached; one
 * that never landed is reported as the failure it is, so the model can tell "the agent found
 * nothing" from "the agent never finished" — the same distinction `app/subagent-promote.js`
 * keeps for a live fan-out.
 */
export function recoverySummary(call, outcomes = []) {
  const list = Array.isArray(outcomes) ? outcomes : [];
  if (list.length === 0) {
    return {
      failed: true,
      text: 'No sub-agent result was recorded for this call: the run was interrupted before any '
        + 'child of it wrote a capture. The question is unanswered — ask it again.',
    };
  }

  const landed = list.filter((outcome) => outcome.status === SUBAGENT_CAPTURE_STATUS.DONE);
  const parts = list.map((outcome) => {
    const label = outcome.id ?? 'subagent';
    // What the child actually produced, never a bare step count: a resumed session is looking
    // for the finding, and "3 steps recorded" would tell the model that something happened
    // without saying what (`utils/subagent-capture.js#subAgentCaptureOutcome`).
    const answer = typeof outcome.produced === 'string' && outcome.produced !== ''
      ? outcome.produced
      : `(no finding recorded; ${outcome.steps} step(s) were taken before the run was interrupted)`;
    return `${label}: ${answer}`;
  });

  if (landed.length === list.length) {
    return { failed: false, text: parts.join('\n\n') };
  }
  // At least one child never landed. The finding that did come back is still worth having, so
  // it is reported with the failure rather than thrown away.
  const unfinished = list.length - landed.length;
  return {
    failed: true,
    text: `${parts.join('\n\n')}\n\n(${unfinished} of ${list.length} sub-agent(s) never finished; `
      + 'what is above is what they had produced when the run was interrupted.)',
  };
}

/**
 * The `tool` chunk that answers one dangling call.
 *
 * Built through `formatToolResultChunk()` — the same builder every other tool result uses — so a
 * recovered result is indistinguishable in shape from a live one, exactly as a promoted child is
 * (`app/subagent-promote.js`). The intent names the recovery, because a reader should be able to
 * tell that this result was reconstructed rather than received.
 */
export function buildRecoveryChunk(call, outcomes = []) {
  const { failed, text } = recoverySummary(call, outcomes);
  const content = formatToolResultChunk({
    intent: SUBAGENT_RECOVERY_INTENT,
    result: text,
    isError: failed,
    calls: 1,
  });
  return { role: 'tool', tool_call_id: call.id, content };
}

/**
 * The whole repair: the dangling calls, what answers them, and the chunks that close them.
 *
 * Pure over its arguments — the captures are read through the injected `readCapture`, and nothing
 * here writes or calls a provider — so the decision is provable on a stored history and a folder
 * of fixtures.
 *
 * @param {object} options
 * @param {object[]} options.chunks the stored history
 * @param {string} [options.parentFolder] the parent session's folder (where the children live)
 * @param {string[]} [options.children] the child ids to read
 * @param {Function} [options.readCapture] the capture reader (injected for tests)
 * @param {Function} [options.log] the log sink; defaults to the event log
 * @returns {{repaired: boolean, calls: object[], chunks: object[], recovered: number, unfinished: number}}
 */
export function planSubAgentRecovery({
  chunks = [],
  parentFolder = null,
  children = [],
  readCapture = readSubAgentCapture,
  log = null,
} = {}) {
  const calls = danglingSubAgentCalls(chunks);
  if (calls.length === 0) return { repaired: false, calls: [], chunks: [], recovered: 0, unfinished: 0 };

  const outcomes = readChildCaptures({ parentFolder, children, readCapture });
  const attributed = attributeCaptures(outcomes, calls);

  const built = calls.map((call) => {
    const mine = attributed.get(call.id) ?? [];
    return { call, outcomes: mine, chunk: buildRecoveryChunk(call, mine) };
  });

  const recovered = built.filter((entry) => entry.outcomes.length > 0).length;
  const unfinished = built.filter((entry) => entry.outcomes.some((o) => UNFINISHED.has(o.status))).length;

  const report = typeof log === 'function'
    ? log
    : (line) => logEvent('info', 'subagent', line);
  try {
    report(
      `recovered ${built.length} interrupted sub-agent call(s): `
      + `${recovered} with a capture, ${built.length - recovered} with none`,
    );
  } catch {
    // a broken log sink must never cost the repair
  }

  return {
    repaired: true,
    calls: built.map((entry) => entry.call),
    chunks: built.map((entry) => entry.chunk),
    recovered,
    unfinished,
  };
}
