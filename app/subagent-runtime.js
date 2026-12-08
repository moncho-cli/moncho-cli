import { createTaskPulse } from '../utils/task-pulse.js';
import { ContextWindow } from './context-window.js';
import { dispatchToolCalls } from './tool-batch.js';
import { planToolBatch } from './batch-plan.js';
import { READ_ONLY_TOOLS, TRACKING_TOOLS } from './mode-policy.js';
import {
  SUBAGENT_MAX_MODEL_CALLS,
  SUBAGENT_RESULT_MAX_CHARS,
  SUBAGENT_MAX_INFLIGHT,
  SUBAGENT_CONTEXT_TOKENS,
} from '../config/constants.js';
import { logEvent } from '../utils/logger.js';
import { runWithOwner } from '../utils/tracking-owner.js';
import { createSubAgentCaptureWriter } from '../utils/subagent-capture-store.js';
import { SUBAGENT_CAPTURE_STEP } from '../utils/subagent-capture.js';

/**
 * A sub-agent: a second context window that answers **one** question for its parent.
 *
 * The parent turn calls the model one step at a time, and every tool result it reads
 * becomes a chunk that is re-sent on every later call — so a fan-out of greps and reads
 * is paid for for the rest of the conversation. A sub-agent exists to take that cost out
 * of the parent: it gets its own `ContextWindow` and its own bounded pulse, works in it,
 * and hands back **exactly one string**. The parent receives one `tool` chunk regardless
 * of how much the child read.
 *
 * Three properties make that safe, and each is deliberately the opposite of the turn loop:
 *
 *  - **its own window and pulse.** The child's chunks land in its own `ContextWindow`, and
 *    its call budget is its own `createTaskPulse` (bounded by `SUBAGENT_MAX_MODEL_CALLS`),
 *    so a child that loops cannot advance the parent's pulse or widen the parent's window.
 *  - **a read-only tool set.** Only `READ_ONLY_TOOLS` is advertised and dispatched, so a
 *    child can investigate and can never write — the single-writer invariants the parent
 *    leans on (`STALE_READ`, the file-size budget, `update_task`'s ownership) are not
 *    merely unbroken by children, they are unreachable to them.
 *  - **an abort tree.** The child's `AbortSignal` is derived from the parent's, so one
 *    ESC / Ctrl+C cancels the orchestrator **and** every child under it; a cancelled child
 *    resolves a structured cancellation rather than rejecting, so an aborted fan-out still
 *    produces one result per child for the parent's tool chunk.
 *
 * The child's system prompt is injected and defaults to `''` — never Moncho's. A child is
 * not the orchestrator and must not answer as it; the profile library (a later item)
 * supplies a real prompt, and until then the absence is the same silence
 * `createSummaryCallModel` keeps by opting out of the agent prompt.
 *
 * Pure over injected seams: `createSubAgent()` receives the provider call, the tools and
 * the clock, so the whole runtime is provable against a stub provider with no network.
 *
 * @see docs/context/subagents
 */

/** Stable status values a child run resolves with. */
export const SUBAGENT_STATUS = Object.freeze({
  DONE: 'done',
  CANCELLED: 'cancelled',
  FAILED: 'failed',
  EXHAUSTED: 'exhausted',
});

/**
 * The tools a child may **not** be offered, whatever the parent's read-only set holds.
 *
 * `investigate` is denied because a child that could spawn a child turns one bounded probe
 * into an unbounded tree — the feature exists to *bound* what a fan-out costs, so nesting is
 * an orchestrator decision and never a child's. `compact_context` is denied because it
 * reaches the registered window through `utils/host.js`, which is the *parent's*: a child
 * calling it would shrink the conversation it exists to stay out of. Both are removed from
 * the permit set in `readOnlyToolset()` rather than filtered from `READ_ONLY_TOOLS`, so the
 * mode policy still advertises `investigate` to the orchestrator while a child never sees it.
 */
export const SUBAGENT_DENY_TOOLS = Object.freeze(['investigate', 'compact_context']);

/** The instruction a child is given: answer the question, do not try to be the agent. */
export const SUBAGENT_INSTRUCTION =
  'You are a read-only investigation sub-agent. Investigate the question and answer it '
  + 'concisely: state what you found and where (file paths, symbols, line ranges). You '
  + 'cannot write, edit or delete anything, and the orchestrator never sees your working '
  + '— only the final answer you write.';

/**
 * The read-only tools a child may call, as definitions and as functions.
 *
 * Filtered from what the parent already loaded, so the child advertises exactly the
 * readers the parent has (`READ_ONLY_TOOLS`) and nothing else. A parent whose registry
 * lacks a reader simply does not offer it to the child either.
 *
 * `investigate` is deliberately **not** offered to a child: a child that could spawn a
 * child would turn one bounded probe into an unbounded tree, and the whole feature exists to
 * *bound* what a fan-out costs. Nested spawning is an orchestrator decision, never a
 * child's.
 *
 * `compact_context` is excluded too, and for a subtler reason: it reaches the *registered*
 * window through `utils/host.js`, which is the parent's, so a child calling it would shrink
 * the conversation it is supposed to stay out of. A child's own window is bounded by its
 * call budget, which is the ending that matters here.
 *
 * @param {object[]} tools the parent's tool definitions
 * @param {object} toolFunctions the parent's name -> function map
 * @param {string[]} [allowed] the names a child may use; `READ_ONLY_TOOLS` minus the denies
 */
export function readOnlyToolset(tools = [], toolFunctions = {}, allowed = READ_ONLY_TOOLS) {
  // The readers, plus the one *scoped* writer (`update_task`): a child authors only its own
  // tracking pair, resolved through the per-agent owner (`utils/tracking-owner.js`), so
  // "read-only" is a claim about the **project tree** — the same claim the mode policy makes
  // for a `design` session, which is allowed `update_task` and no generic writer.
  const permit = new Set([...(Array.isArray(allowed) ? allowed : READ_ONLY_TOOLS), ...TRACKING_TOOLS]);
  for (const denied of SUBAGENT_DENY_TOOLS) permit.delete(denied);
  const definitions = (Array.isArray(tools) ? tools : [])
    .filter((tool) => permit.has(String(tool?.function?.name ?? tool?.name ?? '')));
  const functions = {};
  for (const name of permit) {
    if (typeof toolFunctions?.[name] === 'function') functions[name] = toolFunctions[name];
  }
  return { tools: definitions, toolFunctions: functions };
}

/** A child AbortSignal that fires when the parent's does — a two-link tree. */
function derivedSignal(parentSignal) {
  const controller = new AbortController();
  if (!parentSignal) return { signal: controller.signal, dispose: () => {} };
  if (parentSignal.aborted) {
    controller.abort(parentSignal.reason);
    return { signal: controller.signal, dispose: () => {} };
  }
  const onAbort = () => controller.abort(parentSignal.reason);
  parentSignal.addEventListener('abort', onAbort, { once: true });
  return { signal: controller.signal, dispose: () => parentSignal.removeEventListener('abort', onAbort) };
}

/** True when an error is an abort in any of the shapes it arrives in. */
function isAbort(error) {
  return error?.name === 'AbortError'
    || String(error?.message ?? '').toLowerCase().includes('aborted');
}

/** Bound the single summary the parent receives, so a child cannot hand back a transcript. */
function capSummary(text, maxChars = SUBAGENT_RESULT_MAX_CHARS) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  const cap = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : SUBAGENT_RESULT_MAX_CHARS;
  if (value.length <= cap) return value;
  return `${value.slice(0, cap)}\n…(sub-agent summary truncated at ${cap} characters)`;
}

/**
 * Run one sub-agent to completion and resolve **one result object**.
 *
 * Never rejects: a child that throws, aborts or exhausts its budget resolves a structured
 * `{ status, summary }` instead, because a fan-out must still answer the parent's tool
 * call — one result per child, always, is what keeps the provider's call/result pairing
 * balanced (`docs/agent/tool-multicall`).
 *
 * @param {object} options
 * @param {string} options.question the task the child answers
 * @param {(messages: object[], tools: object[], signal: AbortSignal|null, options?: object) => Promise<object>} options.callModel
 *   the provider call, the same seam the turn runner uses
 * @param {object[]} [options.tools] the read-only tool definitions to advertise
 * @param {object} [options.toolFunctions] the read-only name -> function map
 * @param {AbortSignal|null} [options.signal] the parent's signal; the child derives its own
 * @param {string} [options.profile] the child's own system prompt; defaults to `''` (never Moncho's)
 * @param {string} [options.name] a label for the log and the future pinned block
 * @param {number} [options.maxModelCalls] the child's budget
 * @param {number} [options.contextTokens] the child window's token budget (a fraction of the
 *   main context); when it is exceeded the runtime compacts the child's own window
 * @param {Function} [options.onProgress] called with the child's latest process message
   * @param {object} [options.owner] the child's own tracking owner (`utils/tracking-owner.js`),
   *   in force for the whole run: its provider calls carry the child's own affinity key and its
   *   tool calls resolve to the child's nested tracking pair, never the orchestrator's
   * @param {string} [options.callId] the parent's `tool_call_id` this child answers, recorded
   *   on its capture so a resumed session can attribute the child to that call
   * @returns {Promise<{status: string, summary: string, calls: number, name: string|null}>}
   */
  export async function runSubAgent({
    question,
    callModel,
    tools = [],
    toolFunctions = {},
    signal = null,
    profile = '',
    name = null,
    maxModelCalls = SUBAGENT_MAX_MODEL_CALLS,
    onProgress = null,
    resultMaxChars = SUBAGENT_RESULT_MAX_CHARS,
    contextTokens = SUBAGENT_CONTEXT_TOKENS,
    owner = null,
    callId = null,
  } = {}) {
  const label = name || 'subagent';
  const window = new ContextWindow({ maxTokens: contextTokens, tools: () => tools });
  const pulse = createTaskPulse({ limit: maxModelCalls });
  const { signal: childSignal, dispose } = derivedSignal(signal);

  window.add({ role: 'user', content: SUBAGENT_INSTRUCTION });
  if (typeof profile === 'string' && profile.trim() !== '') {
    window.add({ role: 'system', content: profile });
  }
  window.add({ role: 'user', content: String(question ?? '') });

  /**
   * The child's **durable capture**, written as it works (`utils/subagent-capture-store.js`).
   *
   * A child's working is deliberately absent from the parent's window, which leaves the
   * parent's *record* with nothing to show for a fan-out that never finished: a crash, a
   * killed process or a resumed session would lose every child that had not yet answered —
   * including the ones that had already produced a finding. This handle closes that gap.
   *
   * It is created from the child's own folder, so it lands under
   * `<parent>/subagents/<child>/capture.json` beside the child's tracking pair; with no
   * owner (no session at all) it is `null` and nothing is written, which is the same
   * fail-closed direction the tracking store takes. Every step is flushed as it happens, so
   * what a crash costs is the step in flight and never the ones behind it.
   */
  const capture = createSubAgentCaptureWriter({
    folder: owner?.folder ?? null,
    id: owner?.id ?? label,
    parentId: owner?.subagent?.parentId ?? null,
    callId,
    profile: owner?.subagent?.profile ?? '',
    question,
  });

  /** Record a step for a reader, and report it on screen — the two halves of one event. */
  const note = (kind, text, { name = null } = {}) => {
    if (capture) capture.step(kind, text, { name });
  };

  /** Report a message on screen only: the pinned row's latest line. */
  const report = (message) => {
    if (typeof onProgress !== 'function') return;
    try {
      onProgress({ name: label, message });
    } catch {
      // display only: a broken progress sink must never cost the child its answer
    }
  };

  const progress = (message) => {
    note(SUBAGENT_CAPTURE_STEP.PROGRESS, message);
    report(message);
  };

  /**
   * End the child: settle its capture, then hand the result back.
   *
   * Every exit from the loop goes through here — a final answer, an exhausted budget, a
   * cancellation, a failure — so the capture always says how the child ended instead of
   * reading `running` forever. An interrupted child is exactly the case the capture exists
   * for, so an unsettled file would lose the one distinction that matters: a complete
   * finding against a partial one.
   */
  const finish = (result) => {
    if (capture) capture.settle({ status: result.status, summary: result.summary ?? null, calls: result.calls ?? 0 });
    return result;
  };

  /**
   * The child's own provider call: the same seam the parent uses, with the child's owner in
   * force for the duration.
   *
   * This is the half that makes a child's calls *its own*. `api/ollama.js#currentAffinityKey`
   * reads the session through `utils/host.js#getSession`, which answers the per-task owner when
   * there is one — so without this wrap a child's calls carry the **orchestrator's** affinity
   * key, and a fan-out of children with differing prefixes all share one cache lane and evict
   * the parent's own prefix mid-turn. The summariser call rides the same owner for the same
   * reason: a child's compaction must not land in the parent's lane either.
   */
  const callAsChild = (messages, tools, signal, options) =>
    runWithOwner(owner, () => callModel(messages, tools, signal, options));

  let calls = 0;
  try {
    while (true) {
      if (childSignal.aborted) {
        return finish({ status: SUBAGENT_STATUS.CANCELLED, summary: `Sub-agent "${label}" was cancelled.`, calls, name: label });
      }

      // The child's own budget: the pulse is counted before every call, and a call past the
      // limit ends the run rather than being sent. Unlike the parent's pulse — instructive,
      // because the parent can only reset it by calling a tool — a child has no tool that
      // refills it, so past the cap the runtime simply stops.
      const state = pulse.tick();
      if (state.count > maxModelCalls) {
        return finish({
          status: SUBAGENT_STATUS.EXHAUSTED,
          summary: `Sub-agent "${label}" reached its model-call budget (${maxModelCalls}) without a final answer.`,
          calls,
          name: label,
        });
      }

      calls += 1;
      // A child reads broadly, so its window can outgrow its share of the main context.
      // The budget is real because the runtime compacts the child **itself** — the child
      // cannot: `compact_context` is denied (it would reach the *parent's* window through
      // the host registry), so the ending that matters here belongs to the runtime. The
      // summary call goes through the same `callModel` the child uses, so it is metered
      // and throttled like any other, and a failure leaves the window untouched.
      if (window.needsCompaction()) {
        progress('compacting its own context');
        try {
          await window.compact({
            signal: childSignal,
            // `compact()` wants the summariser's *text*; the provider seam returns a
            // `{ message }` envelope, so the two shapes are reconciled here. `systemPrompt:
            // false` keeps the summariser from answering as an agent, and the empty answer
            // becomes a throw so a blank summary is never written into the window.
            callModel: async (messages, ctx) => {
              const envelope = await callAsChild(messages, [], ctx?.signal ?? childSignal, { systemPrompt: false });
              const text = envelope?.message?.content;
              if (typeof text !== 'string' || text.trim() === '') {
                throw new Error('the sub-agent summariser answered with nothing');
              }
              return text;
            },
          });
        } catch (error) {
          logEvent('warn', 'subagent', `sub-agent "${label}" could not compact its window`, error);
        }
      }
      const data = await callAsChild(window.request(), tools, childSignal, {});
      if (!data || !data.message) {
        logEvent('warn', 'subagent', 'child provider answered with an empty response');
        continue;
      }

      const message = data.message;
      if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
        progress('running tools');
        // The batch is the child's own, over the child's window: same planner and dispatch
        // the parent uses, so the concurrency cap and the call order are shared behaviour. The
        // owner is in force here as it is around the provider call above, so a child's
        // `update_task` resolves its own nested pair and never the orchestrator's.
        const plan = planToolBatch(message.tool_calls);
        window.add({
          role: 'assistant',
          content: message.content ?? null,
          tool_calls: message.tool_calls,
        });
        // The prose the child wrote *next to* its calls is part of what it produced: a reader
        // resuming an interrupted fan-out wants the reasoning, not only the reads.
        if (typeof message.content === 'string' && message.content.trim() !== '') {
          note(SUBAGENT_CAPTURE_STEP.ANSWER, message.content);
        }
        const outcomes = await runWithOwner(owner, () => dispatchToolCalls(plan.accepted, toolFunctions, { signal: childSignal }));
        for (const outcome of outcomes) {
          const content = typeof outcome.result === 'string' ? outcome.result : JSON.stringify(outcome.result ?? null);
          // What the child read is the bulk of its work, so it is what a resumed session most
          // needs to find: the finding it had already reached, with the call that produced it
          // named. Bounded per step by the capture itself.
          note(SUBAGENT_CAPTURE_STEP.TOOL, content, { name: outcome.name });
          window.add({
            role: 'tool',
            tool_call_id: outcome.id,
            content,
          });
        }
        // A call beyond the cap still owes a result, exactly as in the parent batch.
        for (const { call } of plan.refused) {
          window.add({
            role: 'tool',
            tool_call_id: call.id,
            content: `Error executing ${call.name}: the sub-agent may run at most ${plan.max} tools at a time.`,
          });
        }
        continue;
      }

      // A tool-free answer is the child's final answer: one summary, bounded, and nothing
      // else of the child's ever crosses back into the parent.
      const summary = capSummary(message.content, resultMaxChars);
      report(summary);
      return finish({ status: SUBAGENT_STATUS.DONE, summary, calls, name: label });
    }
  } catch (error) {
    if (isAbort(error)) {
      return finish({ status: SUBAGENT_STATUS.CANCELLED, summary: `Sub-agent "${label}" was cancelled.`, calls, name: label });
    }
    logEvent('error', 'subagent', `sub-agent "${label}" failed`, error);
    return finish({
      status: SUBAGENT_STATUS.FAILED,
      summary: `Sub-agent "${label}" failed: ${error.message}`,
      calls,
      name: label,
    });
  } finally {
    dispose();
  }
}

/**
 * One orchestrator's sub-agent pool: a bound on how many run at once, and the fan-out
 * that runs a set of questions under it.
 *
 * The pool is what a *host* tracks — it is not the provider bound. `MAX_INFLIGHT_PROVIDER_CALLS`
 * caps the calls themselves; this caps how many children are open and painted at one time,
 * so a model that asks for ten gets a structured refusal for the surplus instead of ten
 * half-open sessions. It shares `runSubAgent` wholesale, so a fan-out is the same code as
 * a single child, repeated under one bound.
 *
 * @param {object} [options]
 * @param {number} [options.maxInflight]
 * @returns {{run: Function, stats: Function}}
 */
export function createSubAgentPool({ maxInflight = SUBAGENT_MAX_INFLIGHT } = {}) {
  const limit = Number.isFinite(maxInflight) && maxInflight > 0 ? Math.floor(maxInflight) : 1;
  let inflight = 0;
  let started = 0;

  /**
   * Run every question, at most `limit` at a time.
   *
   * @param {object[]} jobs each `{ question, name, profile }`, plus the shared seams
   * @param {object} shared `{ callModel, tools, toolFunctions, signal, onProgress }`
   * @returns {Promise<object[]>} one result per job, in job order
   */
  async function run(jobs = [], shared = {}) {
    const list = Array.isArray(jobs) ? jobs : [];
    const results = new Array(list.length);
    let cursor = 0;

    const worker = async () => {
      while (cursor < list.length) {
        const index = cursor;
        cursor += 1;
        const job = list[index] ?? {};
        inflight += 1;
        started += 1;
        try {
          results[index] = await runSubAgent({
            question: job.question,
            name: job.name ?? null,
            profile: job.profile ?? shared.profile ?? '',
            callModel: shared.callModel,
            tools: shared.tools ?? [],
            toolFunctions: shared.toolFunctions ?? {},
            signal: shared.signal ?? null,
            onProgress: shared.onProgress ?? null,
            maxModelCalls: job.maxModelCalls ?? shared.maxModelCalls ?? SUBAGENT_MAX_MODEL_CALLS,
            contextTokens: job.contextTokens ?? shared.contextTokens ?? SUBAGENT_CONTEXT_TOKENS,
            owner: job.owner ?? null,
            callId: job.callId ?? null,
          });
        } finally {
          inflight -= 1;
        }
      }
    };

    const workers = Array.from({ length: Math.min(limit, list.length) }, () => worker());
    await Promise.all(workers);
    return results;
  }

  return {
    run,
    stats: () => ({ inflight, maxInflight: limit, started }),
  };
}
