import { MAX_PARALLEL_TOOL_CALLS, MODEL_RESULT_MAX_CHARS } from '../config/constants.js';
import { maskSecrets } from '../utils/secret-mask.js';
import { detectCompactionRequest } from './compaction-request.js';
import { guardToolCall, formatGuardRefusal } from './tool-guard.js';
import { formatRefusalLine } from './refusal-line.js';
import { logEvent } from '../utils/logger.js';
import { captureIds, expireCaptures, capturesRequestedBy, putCapture } from '../utils/capture-store.js';
import { capModelResult } from '../utils/result-cap.js';
import { clearItemCollapseRequest, runItemCollapse } from './item-collapse-runner.js';
import {
  formatCallLines,
  formatCallSignature,
  formatToolResultChunk,
  toolResultFailed,
} from './tool-call-format.js';
// The pure half of a batch — which calls it is made of, and what a call beyond the cap
// is told — lives in app/batch-plan.js so this module stays the *running* half. Both are
// re-exported below, so every existing import of these names keeps working.
import {
  formatBatchLine,
  formatBatchRefusal,
  formatBatchRefusalReason,
  planToolBatch,
} from './batch-plan.js';

export { formatBatchLine, formatBatchRefusal, formatBatchRefusalReason, planToolBatch };

/**
 * One tool batch: the calls of a single assistant message.
 *
 * A model can answer with several `tool_calls` at once — five reads, a grep and a
 * blob, a set of independent probes. Running them one after another wastes the
 * whole point of the request, so this module plans the batch, dispatches it
 * simultaneously and collects the results **in the order the model asked for**,
 * not in completion order.
 *
 * The cap (`MAX_PARALLEL_TOOL_CALLS`) is what keeps a runaway batch bounded: the
 * first N calls run and every call beyond it is answered with a structured
 * `TOO_MANY_TOOL_CALLS` refusal, so the assistant message still gets one result
 * per call id (the provider pairs them) and the model is told to ask smaller.
 *
 * Pure planning, injected execution: `planToolBatch()` and `formatBatchRefusal()`
 * are pure, `dispatchToolCalls()` takes the tool map as an argument, and
 * `handleToolBatch()` takes the window, the log and the notify hook — so the
 * whole batch is unit testable without a provider.
 *
 * The chunk shape lives in `app/tool-call-format.js`: one `tool` chunk per call,
 * the intent first and the result inside the `<tool-multicall result>` envelope
 * (`docs/agent/tool-multicall`).
 */

/**
 * Run the accepted calls **at the same time** and return their outcomes in call
 * order.
 *
 * Each entry resolves to `{ id, name, signature, result, isError, succeeded }`; a
 * throwing tool never rejects the batch, it becomes an `isError` outcome (exactly
 * the behaviour the sequential loop had). An aborted task skips the remaining
 * calls instead of starting work for a request the user already cancelled.
 */
export async function dispatchToolCalls(entries = [], toolFunctions = {}, { signal = null, gate = null } = {}) {
  const list = Array.isArray(entries) ? entries : [];

  return Promise.all(list.map(async ({ call }) => {
    const { name, args, rawArgs, intent, id } = call;
    const outcome = {
      id,
      name,
      args,
      rawArgs,
      intent,
      signature: formatCallSignature({ name, args }),
      result: null,
      isError: false,
      succeeded: false,
    };

    if (signal?.aborted) {
      outcome.isError = true;
      outcome.result = `Error executing ${name}: the task was cancelled before the call started.`;
      return outcome;
    }

    // The pre-dispatch gate (app/tool-guard.js): the only place a call can be
    // refused *before* it touches anything. Without a gate this is a no-op, so
    // the batch behaves exactly as it did before the modes existed.
    const refusal = guardToolCall({ id, name, args, rawArgs, intent }, gate);
    if (refusal) {
      outcome.isError = true;
      outcome.refused = true;
      outcome.refusal = refusal;
      outcome.result = formatGuardRefusal({ name, ...refusal });
      return outcome;
    }

    const run = toolFunctions[name];
    if (typeof run !== 'function') {
      outcome.isError = true;
      outcome.result = `Error executing ${name}: unknown tool.`;
      return outcome;
    }

    try {
      // The signal rides along so a tool that spawns a child can kill it on cancel
      // (utils/tool-schema.js#defineTool): without it, cancelling only stops *waiting*,
      // never the process, and a child that holds the terminal would keep the UI dead.
      // `callId` rides along for the same kind of reason: a tool that spawns a sub-agent
      // records it on the child's capture, which is what lets a resumed session attribute
      // the child to the call it answers (`app/subagent-recovery.js`).
      outcome.result = await run(rawArgs, { signal, callId: id });
      outcome.succeeded = true;
    } catch (error) {
      // The failure becomes an `[error]` chunk so the model can react to it; the
      // log keeps the stack, which the chunk does not carry.
      logEvent('warn', 'tool', `tool ${name} threw`, error);
      outcome.isError = true;
      outcome.result = `Error executing ${name}: ${error.message}`;
    }
    return outcome;
  }));
}

/**
 * The result as the **model** receives it: secret-looking values masked, then bounded.
 *
 * Both transforms belong here rather than in the tool wrapper, because this is the point
 * where a result stops being a tool's return value and becomes context — and because it is
 * the one place every result passes through, so a tool added later is covered without
 * knowing either filter exists.
 *
 *  - **masking** (`utils/secret-mask.js`): a secret in a result must not reach the provider.
 *    The user's own screen keeps the real text — their terminal is not the leak.
 *  - **the bound** (`utils/result-cap.js`): a bulky result is capped and the whole body is
 *    kept behind a `read_capture` handle, so one answer cannot fill the window. Masking runs
 *    first, so what the handle serves is the masked text the model may read.
 *
 * The control channel is read from the **raw** result just above
 * (`detectCompactionRequest`), so a payload that *is* an instruction — not data — is left
 * untouched: a masked `COMPACTION_REQUESTED` would stop being a request.
 *
 * `label` names the tool, and only decorates the capture entry so `read_capture`'s header
 * says where the bytes came from; it changes nothing about the result.
 */
function modelFacingResult(result, { label = 'tool', maxChars = MODEL_RESULT_MAX_CHARS } = {}) {
  if (typeof result !== 'string') return result;
  if (detectCompactionRequest(result)) return result;
  const masked = maskSecrets(result);
  return capModelResult(masked, {
    maxChars,
    capture: ({ text }) => putCapture({ command: `${label} (truncated tool result)`, text }),
  }).text;
}

/**
 * Attach the repeat-failure warning to the failed call's own result, without breaking the
 * shape the rest of the harness reads (`app/repeat-failure.js`).
 *
 * A result that *is* a JSON object — the convention across `tools/`
 * (`docs/agent/tool-call-contract`) — keeps its `status` field and gains a `repeat_failure`
 * member, so `toolResultFailed()` still sees the failure and the body stays machine-readable;
 * a control payload (`detectCompactionRequest`) is left untouched, because it is an
 * instruction rather than a result. Anything else is a plain payload, and the all-caps line
 * is prepended so it is the first thing the model reads.
 */
function withRepeatWarning(result, repeat) {
  if (!repeat) return result;
  if (typeof result === 'string' && !detectCompactionRequest(result) && result.trimStart().startsWith('{')) {
    try {
      const parsed = JSON.parse(result);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return JSON.stringify(
          { ...parsed, repeat_failure: { count: repeat.count, warning: repeat.warning } },
          null,
          2,
        );
      }
    } catch {
      // Not JSON after all: the plain prepend below is the honest shape for it.
    }
  }
  return `${repeat.warning}\n${String(result ?? '')}`;
}

/**
 * One stored `tool` chunk: the call's intent, then the result inside the batch
 * envelope that names the call's signature and the size of the batch.
 */
function batchChunk({ call, result, isError, calls }) {
  return formatToolResultChunk({
    intent: call.storedIntent !== undefined ? call.storedIntent : call.intent,
    signature: formatCallSignature({ name: call.name, args: call.args }),
    result,
    isError,
    calls,
  });
}

/**
 * Handle one assistant message's tool calls end to end: append the assistant
 * chunk, run the batch, and store one `tool` chunk per call (in call order).
 *
 * The window, the log and the notify hook are passed in, so the same code drives
 * the live loop and a test. Every result is stored inside the multicall envelope
 * carrying the call's signature; a refused call is stored as an `[error]` body
 * with the same signature, so the model sees *which* call was dropped.
 *
 * @returns {Promise<{compactionRequested: boolean, executed: number, refused: number, order: string[]}>}
 */
export async function handleToolBatch({
  toolCalls = [],
  signal = null,
  window = null,
  log = () => {},
  toolFunctions = {},
  max = MAX_PARALLEL_TOOL_CALLS,
  notify = () => {},
  gate = null,
  content = null,
  logProse = null,
  repeatGuard = null,
  // The model-facing bound on one result (`utils/result-cap.js`). Injectable so a test drives
  // it with a small ceiling instead of building a result above the shipped one, exactly like
  // the batch cap above it; the shipped default is the constant.
  resultCap = MODEL_RESULT_MAX_CHARS,
} = {}) {
  const plan = planToolBatch(toolCalls, { max });
  const notifyChange = typeof notify === 'function' ? notify : () => {};
  // A collapse an earlier batch asked for but never drained belongs to nobody: this batch
  // must not rewrite the window for a request it did not receive (`app/item-collapse-runner.js`).
  // The drain at the end of this function picks up whatever *this* batch's calls request.
  clearItemCollapseRequest();
  // The prose route (docs/interface/prose-bands): prose next to the calls is piped
  // through it so a front end can band it, and anything other than a real return
  // (no hook, a throwing one) falls back to the generic log.
  const proseLog = typeof logProse === 'function' ? logProse : () => null;
  let lastStoredIntent = null;
  let lastLoggedIntent = null;

  // The item this batch belongs to, read **once** and pinned to every chunk below: a batch is
  // one stretch of work and is attributed to whichever item was in flight when it began.
  //
  // It has to be a single read, taken here. A batch appends its chunks at two moments — the
  // assistant chunk carrying the calls below, the results after the calls have run — while a
  // tool that finishes an item moves the item in flight *in between* (`tools/update_task.js`).
  // Reading the item per chunk splits one batch across two items, and the half-open shape that
  // leaves behind (a run ending on a tool call whose results sit outside it, or starting on a
  // result whose call does) is exactly what the item collapse must refuse
  // (`utils/item-collapse.js#cutsToolBatch`). One read keeps every run whole.
  //
  // `null` is pinned as itself, not skipped: a batch that ran while no item was open belongs to
  // nothing (`NO_ITEM`), and pinning it explicitly is what stops the batch that opens an item
  // from straddling the boundary — its own chunks stay with the section that just ended and the
  // new item's run begins clean at the next batch.
  //
  // `undefined` means "no window to pin through", and `adding()` is then a no-op — a call with
  // no window behaves exactly as it did before.
  const pin = window ? { item: window.currentItem ?? null } : undefined;
  const adding = (chunk) => window?.add(chunk, pin);
  // Emit a single, OpenAI-compatible assistant chunk carrying all tool calls.
  // `content` is the prose the model wrote next to them: keeping it on the *same*
  // chunk is what puts an announced approach in the model's context (the provider
  // shape pairs prose and calls in one message) and in the reader's transcript, and
  // it is why nothing has to be duplicated into a second message.
  adding({
    role: 'assistant',
    content: content ?? null,
    tool_calls: plan.accepted.concat(plan.refused).map(({ call }) => ({
      id: call.id,
      type: 'function',
      function: {
        name: call.name,
        arguments: typeof call.rawArgs === 'string' ? call.rawArgs : JSON.stringify(call.rawArgs ?? {}),
      },
    })),
  });
  // The assistant chunk carrying the calls is a chunk like any other.
  notifyChange();

  // The model's own words next to its calls are printed *before* the calls they
  // introduce, so the reader sees the approach that was stated — the same prose the
  // assistant chunk carries for the model (`docs/agent/approach-gate`).
  if (typeof content === 'string' && content.trim() !== '') {
    if (proseLog('assistant', content) == null) log(content);
  }

  if (plan.total > 1) {
    log(formatBatchLine({ accepted: plan.accepted.length, refused: plan.refused.length, max: plan.max }));
  }

  // Every call of the batch is announced before any of them runs: they are in
  // flight together, so printing them one per completion would misreport the
  // batch as a chain. The call's shape (name, parsed args, intent) comes from the
  // shared formatter, so the printed lines and the replay agree by construction.
  for (const { call } of plan.accepted) {
    const callLines = formatCallLines(call);
    // Deduplicate intent: skip the intent line if it matches the previous call's intent
    if (call.intent === lastLoggedIntent) {
      log(callLines[0]); // Only log the "-> Calling ..." line
    } else {
      for (const line of callLines) log(line);
      lastLoggedIntent = call.intent;
    }
  }

  // The accepted calls are dispatched together and awaited together, so their
  // wall-clock cost is the slowest call rather than the sum of all of them.
  const existingCaptures = captureIds();
  const outcomes = await dispatchToolCalls(plan.accepted, toolFunctions, { signal, gate });
  // A capture lives for one action (docs/agent/command-capture): the ones that already
  // existed and that this batch did not ask to read go now, so a huge output can never
  // pile up in memory. A capture *taken* during the batch is kept — the next batch may
  // read it, which is what makes "inspect it next" possible.
  const keptByCallers = capturesRequestedBy(plan.accepted.map(({ call }) => call));
  const takenNow = captureIds().filter((id) => !existingCaptures.includes(id));
  expireCaptures({ keep: [...takenNow, ...keptByCallers] });
  let compactionRequested = false;
  const order = [];

  // The repeat-failure guard (`app/repeat-failure.js`): the same call with the same
  // arguments failing twice is the signal that the refusal was not read, so the second
  // failure carries an all-caps instruction the model cannot skim past. A guard that is
  // not wired (a bare call, the batch's own suite) leaves the results exactly as they were.
  const guard = typeof repeatGuard?.observe === 'function' ? repeatGuard : null;

  for (const outcome of outcomes) {
    if (detectCompactionRequest(outcome.result)) compactionRequested = true;

    // A tool reports its own failure two ways — throwing (the batch sets `isError`) or
    // returning a JSON `status: "error"` (the convention across `tools/`) — so the guard is
    // told what the *harness* already reads as a failed call (`toolResultFailed`).
    const failed = outcome.isError || toolResultFailed(outcome.result);
    const repeat = guard ? guard.observe({ name: outcome.name, args: outcome.args, isError: failed }) : null;

    // The intent is part of the tool result chunk, so it stays in the model's
    // context (task.md item 6) instead of only being printed to the terminal.
    // Deduplicate: if intent matches previously stored intent, store with empty intent to avoid repetition
    const storedIntent = outcome.intent === lastStoredIntent ? '' : outcome.intent;
    adding({
      role: 'tool',
      tool_call_id: outcome.id,
      content: batchChunk({
        call: { ...outcome, storedIntent },
        result: withRepeatWarning(
          modelFacingResult(outcome.result, { label: outcome.name, maxChars: resultCap }),
          repeat,
        ),
        isError: outcome.isError,
        calls: plan.total,
      }),
    });
    // A refused call is news: one line to the reader, the structured refusal to the model.
    if (outcome.refused) log(formatRefusalLine({ name: outcome.name, ...outcome.refusal }));
    lastStoredIntent = outcome.intent;
    // One tool result, one chunk: a long chain of calls then shows the usage
    // climbing call by call instead of jumping once the turn ends.
    notifyChange();
    order.push(outcome.id);
  }

  // A call beyond the cap is answered, never dropped: the provider pairs one
  // result per call id, so a missing chunk would leave the message unbalanced.
  for (const { call } of plan.refused) {
    lastLoggedIntent = null;
    lastStoredIntent = null; // Reset for refused calls
    log(formatRefusalLine({ name: call.name, reason: formatBatchRefusalReason({ requested: plan.total, max: plan.max }) }));
    adding({
      role: 'tool',
      tool_call_id: call.id,
        content: batchChunk({
          call,
          result: modelFacingResult(
            formatBatchRefusal({ name: call.name, requested: plan.total, max: plan.max }),
            { label: call.name, maxChars: resultCap },
          ),
          isError: true,
          calls: plan.total,
        }),
    });
    notifyChange();
    order.push(call.id);
  }

  // Every chunk this batch owns is in the window now, so a collapse a tool asked for can
  // finally see the whole section it rewrites — the assistant chunk carrying the calls *and*
  // the `tool` results answering them. Draining here rather than inside the tool is the point
  // of the deferral (`app/item-collapse-runner.js`): mid-call, the result chunk a completing
  // `update_task` is about to get does not exist yet, and the run the rule would see ends on a
  // tool call whose result sits outside it.
  const collapse = runItemCollapse();

  return {
    compactionRequested,
    executed: outcomes.length,
    // How many of the executed calls the mode gate refused (app/tool-guard.js);
    // they still got a result chunk, but no tool ran for them.
    guarded: outcomes.filter((outcome) => outcome.refused).length,
    refused: plan.refused.length,
    simultaneous: plan.simultaneous,
    order,
    // What a completing `update_task` collapsed once this batch was complete, or `null`.
    collapse,
  };
}