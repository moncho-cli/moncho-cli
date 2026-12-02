import { formatCallSignature, formatToolResultChunk } from './tool-call-format.js';
import { SUBAGENT_STATUS } from './subagent-runtime.js';
import { isTerminalStatus } from './subagent-block.js';
import { SUBAGENT_TOOL_NAME } from '../config/constants.js';

/**
 * Promoting a landed sub-agent into the conversation it reported to
 * (`docs/context/subagents`).
 *
 * A running child is **host state**: a pinned row shown in the conversation but never a
 * chunk (`app/subagent-block.js`). The moment it has a final response that stops being
 * true — the child is done, and what the parent's model must see is one ordinary `tool`
 * chunk, indistinguishable in shape from any other tool result. This module is that
 * crossing, and keeping it in one place is what makes the two halves of the child's life
 * (pinned, then ordinary) provable against one another.
 *
 * Three rules decide how it lands:
 *
 *  - **one chunk, always.** The provider pairs every call id with its result, so a child
 *    that failed, was cancelled or exhausted its budget still promotes exactly one chunk
 *    (`docs/agent/tool-multicall`). A settled child is never a chunk *per* its outcomes —
 *    that would be its transcript, which is the cost the whole feature exists to remove.
 *  - **the ordinary tool shape.** The chunk goes through `formatToolResultChunk()`, the
 *    same builder every other tool result uses, so the model reads a child's answer
 *    exactly as it reads a `read_file`: an `intent:` line, then the summary. There is no
 *    second shape to learn and no "this came from an agent" marker in the model's context
 *    — the marker belongs on screen (`formatSubAgentBlock`), not in the window.
 *  - **the pin clears on promotion.** `settle()` marks the block terminal (so the pinned
 *    view drops it) and `remove()` drops the entry; both are called here, so "pinned until
 *    it has a final response" is one operation rather than a rule two callers must agree on.
 *
 * A failure is promoted like a success, only marked: `toolResultFailed()` reads the
 * `[error]` prefix the builder adds, so the parent's model can react to a child that could
 * not answer instead of mistaking its prose for a finding.
 *
 * Pure over its arguments: it touches no provider and no terminal, and the one side effect
 * (adding to the window, settling the registry) is injected through the arguments, so the
 * whole crossing is provable without a live loop.
 *
 * @see docs/context/subagents
 */

/** The `intent` a promoted chunk carries when the caller supplies none. */
export const SUBAGENT_PROMOTION_INTENT = 'sub-agent result';

/** The statuses that mean the child did not answer, so the chunk is marked failed. */
const FAILED_STATUSES = new Set([
  SUBAGENT_STATUS.FAILED,
  SUBAGENT_STATUS.CANCELLED,
  SUBAGENT_STATUS.EXHAUSTED,
]);

/**
 * Whether a settled child's result is a failure the parent's model should see as one.
 *
 * A `done` child succeeded even when its summary is terse; `failed`, `cancelled` and
 * `exhausted` all mean no finding came back, and each renders as an `[error]` chunk so the
 * parent can tell "the agent found nothing" from "the agent could not finish".
 *
 * @param {object} result a `runSubAgent()` result
 * @returns {boolean}
 */
export function subAgentResultFailed(result) {
  return FAILED_STATUSES.has(result?.status);
}

/**
 * The signature a promoted chunk carries, so the replay names the call that produced it
 * the same way it names any other (`app/session-replay.js`).
 *
 * The child is called through the `investigate` tool, so the signature is that call's —
 * the tool name plus the shape of its arguments, never the child's own tool calls, which
 * the parent never made and must not appear to have made.
 */
export function subAgentCallSignature({ args = null, toolName = SUBAGENT_TOOL_NAME } = {}) {
  return formatCallSignature({ name: toolName, args });
}

/**
 * Promote one landed child: its summary becomes one `tool` chunk in the parent window, and
 * its pin clears.
 *
 * The chunk is added *before* the registry is told, so a host painting on `settle()` sees
 * the result already in the conversation — the row disappears as the result appears, which
 * is the one moment the two halves are handed over.
 *
 * @param {object} options
 * @param {object} options.result the `runSubAgent()` result (`{ status, summary, name }`)
 * @param {string} options.callId the parent's `tool_call_id` this result answers
 * @param {object} options.window the parent `ContextWindow`; absent = build the chunk only
 * @param {object} [options.blocks] the pinned-block registry (`app/subagent-block.js`); absent = skip
 * @param {string} [options.agentId] the registry key to settle; defaults to `result.name`
 * @param {string} [options.intent] the call's own intent, stored on the chunk
 * @param {object} [options.args] the `investigate` call's arguments, for the signature
 * @param {string} [options.toolName] the tool the chunk is attributed to
 * @param {Function} [options.notify] called once after the chunk lands (the autosave hook)
 * @returns {{chunk: object, content: string, failed: boolean, promoted: boolean}}
 */
export function promoteSubAgentResult({
  result,
  callId,
  window = null,
  blocks = null,
  agentId = null,
  intent = null,
  args = null,
  toolName = SUBAGENT_TOOL_NAME,
  notify = null,
} = {}) {
  const failed = subAgentResultFailed(result);
  const summary = typeof result?.summary === 'string' && result.summary.trim() !== ''
    ? result.summary
    : `Sub-agent "${result?.name ?? 'subagent'}" returned no answer.`;

  // The one chunk, in the ordinary tool shape: the intent the model already reads on every
  // result, then the summary inside the same envelope a batch result uses.
  const content = formatToolResultChunk({
    intent: intent ?? SUBAGENT_PROMOTION_INTENT,
    signature: subAgentCallSignature({ args, toolName }),
    result: summary,
    isError: failed,
    calls: 1,
  });

  const chunk = {
    role: 'tool',
    tool_call_id: callId ?? null,
    content,
  };

  if (window && typeof window.add === 'function') window.add(chunk);

  // The pin clears: the child has a final response, so it is no longer pinned. Both calls
  // are made because the registry keeps settled entries for `list()` — the view drops them
  // at `settle()`, and `remove()` is what stops a long fan-out from accumulating rows.
  const key = String(agentId ?? result?.name ?? '').trim();
  if (blocks && key !== '') {
    const status = failed
      ? (result?.status === SUBAGENT_STATUS.CANCELLED ? 'cancelled' : 'failed')
      : 'done';
    if (typeof blocks.settle === 'function') blocks.settle(key, { status, message: summary });
    if (typeof blocks.remove === 'function') blocks.remove(key);
  }

  if (typeof notify === 'function') {
    try {
      notify();
    } catch {
      // autosave is best-effort, exactly as everywhere else: it must never cost the result
    }
  }

  return { chunk, content, failed, promoted: true };
}

/**
 * Promote a whole fan-out: one `tool` chunk per child, in call order.
 *
 * A fan-out runs several children under one assistant message, so each child answers its
 * own call id and the parent's history stays balanced. The results are promoted in the
 * order the jobs were asked for — not in completion order — for the same reason a tool
 * batch stores its results in call order (`app/tool-batch.js`): the provider pairs results
 * by id, and a reader follows the order the model asked in.
 *
 * @param {object[]} jobs each `{ result, callId, intent, args }`, in call order
 * @param {object} [shared] `{ window, blocks, toolName, notify }`
 * @returns {object[]} the promotion reports, in the same order
 */
export function promoteSubAgentResults(jobs = [], shared = {}) {
  const list = Array.isArray(jobs) ? jobs : [];
  return list.map((job) => promoteSubAgentResult({
    result: job?.result,
    callId: job?.callId,
    intent: job?.intent ?? null,
    args: job?.args ?? null,
    agentId: job?.agentId ?? job?.result?.name ?? null,
    window: shared.window ?? null,
    blocks: shared.blocks ?? null,
    toolName: shared.toolName ?? SUBAGENT_TOOL_NAME,
    notify: shared.notify ?? null,
  }));
}

/**
 * True when a child's status is terminal — its final response has landed (or it never will
 * answer), so it is ready to promote rather than still pinned.
 *
 * Re-exported from `app/subagent-block.js` because it is the condition this module acts on,
 * and a caller should not have to reach into the block module to ask whether now is the time.
 */
export { isTerminalStatus };
