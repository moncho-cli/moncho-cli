import { callOllama } from '../api/ollama.js';
import { CONTEXT_MAX_LENGTH } from '../config/constants.js';
import { ContextWindow } from './context-window.js';
import { registerContextWindow, registerTaskPulse } from '../utils/host.js';
import { BRAND_VERSION } from './brand.js';
import { createTaskPulse, formatPulseLimitNotice, formatPulseFailNotice, formatPulseWrapUpMessage } from '../utils/task-pulse.js';
import { runDriftGate } from './drift-gate.js';
import { createUsageMeter, DEFAULT_CALL_KIND } from '../utils/usage-stats.js';
import { createWorkingClock } from '../utils/working-time.js';
import { createCompactionRunner, createSummaryCallModel } from './compaction-runner.js';
import { sessionBlockMessage } from '../utils/session-context.js';
import { projectRulesMessage } from '../utils/project-rules.js';
import { nudelblaseBlockMessage } from '../utils/nudelblase-context.js';
import { nudelblaseBriefMessage } from '../utils/nudelblase-brief.js';
import { formatFailureNotice } from './notice-overlay.js';
import { runTurn } from './turn-runner.js';
import { runToolBatch, storeFinalResponse } from './manager-turn.js';
import { createRepeatFailureGuard } from './repeat-failure.js';
import {
  accountUsage,
  accountWorkTime,
  announceChunksChange,
  announceContextChange,
  announceNotice,
  announceRetry,
  timeCallModel,
  workingTotals,
} from './manager-hooks.js';

/**
 * The conversation: its state, and the seam the turn runner drives.
 *
 * The context is an array of chunks (app/context-window.js), so the token count of
 * the window and its compaction at CONTEXT_MAX_LENGTH are backed by real state;
 * `getMessages()`/`reset()` remain as compatibility shims.
 *
 * The class owns everything that outlives a turn — the window, the usage meter, the
 * working clock, the model-call pulse, the compaction runner, the tool functions —
 * plus the hooks the host needs. The *control flow of one turn* lives in
 * `app/turn-runner.js`, which calls the members below; the hooks and the accounting
 * are one-line delegations to `app/manager-hooks.js`, and the turn's two side effects
 * to `app/manager-turn.js`. That split is what keeps every module here under the line
 * budget and lets a turn be tested against a stub session.
 *
 * Four responsibilities are documented where they are used: the tool-call `intent`
 * (printed *and* persisted in the result chunk), a failure told apart by whether it was
 * *recovered* (`app/notice-overlay.js`), one assistant message's tool calls as a batch
 * (`docs/agent/tool-multicall`), and the model-call pulse (`docs/context/call-pulse`) —
 * host state, never a chunk, its line paused so the count does not ride the request.
 * Every model call and every tool batch is timed (`docs/context/working-time`): host
 * state like the pulse, with only the committed part accounted per model in the usage
 * table the session file keeps.
 */
export class ConversationManager {
  constructor(toolFunctions, getTools, getAbortSignal = () => null, options = {}) {
    this.toolFunctions = toolFunctions;
    this.getTools = getTools; // Function that returns current tools array
    this.getAbortSignal = getAbortSignal; // Function that returns the active task's AbortSignal
    this.log = options.log || ((message) => console.log(message));
    this.onContextChange = options.onContextChange || null;
    // The conversation itself changed (a chunk landed, a compaction rewrote the
    // window). Distinct from `onContextChange`, which is the *meter* and also fires
    // before a call that adds nothing: the host saves the session on this hook
    // (app/session-autosave.js), so it must not fire on a bare repaint.
    this.onChunksChange = options.onChunksChange || null;
    // The user's own message is announced before the model is called, so both
    // front ends can echo it: the transcript is otherwise one-sided.
    this.onUserMessage = options.onUserMessage || null;
    // One side of the dialogue on the prose route (docs/interface/prose-bands).
    this.onProse = options.onProse || null;
    // Transient notices (app/notice-overlay.js): a recovered failure is shown in
    // the overlay and expires, instead of staying in the transcript forever.
    this.onNotice = options.onNotice || null;
    // What the agent is doing right now (`docs/protocol/nudelblase-activity`): a board is told
    // `working`, and this is the line that says *what* it is working on. The host supplies the
    // sink — only it knows whether this process serves a board — so a terminal session reports
    // nothing, exactly as it did before this seam existed.
    this.onActivity = typeof options.onActivity === 'function' ? options.onActivity : null;
    // The mid-turn injection (task-backlog item 48): a message the user queued while
    // this turn was in flight, read by the turn loop at the top of its per-call loop.
    // The host supplies the function — it is the only side that knows where a queue
    // lives (`app/message-queue.js#takeQueuedPrompt` is the drain rule underneath) —
    // so the manager itself has no notion of one, and a session with no queue
    // injected nothing, exactly as it did before this seam existed.
    this.injectedPrompt = typeof options.injectedPrompt === 'function' ? options.injectedPrompt : null;
    // Which model answered: the key the usage table is kept under.
    this.model = options.model || null;
    // Token accounting per model (utils/usage-stats.js).
    this.usage = createUsageMeter({ models: options.usage || {} });
    // The working-time clock (utils/working-time.js): only the spans the model spent
    // thinking and the spans a tool batch spent resolving are counted.
    this.working = options.working || createWorkingClock(options.workingOptions || {});
    // How many tool calls of one assistant message run at once.
    this.maxParallelToolCalls = options.maxParallelToolCalls ?? null;
    // The pre-dispatch gate (app/tool-guard.js): the mode rules that decide which
    // calls may run at all. `null` keeps every call allowed, exactly as before the
    // intent modes existed (`docs/interface/modes`).
    this.toolGate = typeof options.toolGate === 'function' ? options.toolGate : null;
    // How many times one turn may be refused for asking for tools before it has
    // addressed the user (`docs/agent/approach-gate`). The rule is read by the turn
    // loop; `0` — the default — leaves a session unpoliced, which is what keeps every
    // existing wiring and stub session behaving exactly as it did.
  this.approachMaxRefusals = Number.isFinite(options.approachMaxRefusals)
    ? Math.max(0, Math.floor(options.approachMaxRefusals))
    : 0;
  // How many rounds of tool calls one turn may run with no stated approach before the host
  // asks for the intent (`docs/agent/approach-gate`). This is the forgiving half of the
  // rule: a seedless batch of readers runs, and the ask is what makes the approach stated
  // early rather than never. `0` — the default — leaves a session unpoliced, exactly like
  // `approachMaxRefusals`.
  this.approachGraceRounds = Number.isFinite(options.approachGraceRounds)
    ? Math.max(0, Math.floor(options.approachGraceRounds))
    : 0;
    // How many times one turn may be re-asked after an assistant message that carried no
    // text and no tool call, before the turn is allowed to end on it
    // (`docs/agent/empty-reply`). `0` — the default — leaves a session unpoliced.
    this.emptyReplyMaxReasks = Number.isFinite(options.emptyReplyMaxReasks)
      ? Math.max(0, Math.floor(options.emptyReplyMaxReasks))
      : 0;
    // The model-call pulse (utils/task-pulse.js): an injected counter keeps the
    // tests deterministic, and it is the object `update_task` resets through the
    // host registry.
    this.pulse = options.pulse || createTaskPulse(options.pulseLimit ? { limit: options.pulseLimit } : {});
    // The repeat-failure guard (`app/repeat-failure.js`): one per conversation, so the same
    // call failing with the same arguments in two different assistant messages still counts
    // as a repeat and the second failure carries the all-caps warning. Host state like the
    // pulse: never a chunk, and it rides into the batch through `runToolBatch`.
    this.repeatGuard = options.repeatGuard
      || createRepeatFailureGuard(options.repeatFailure ? { threshold: options.repeatFailure } : {});
    // The drift gate's report for the call just counted, or `null`. `beginModelCall` sets it
    // when the failure limit is crossed and `app/turn-runner.js` reads it to end the turn, so
    // the abandonment and the turn it interrupted cannot be told apart from the wrong one.
    this.driftReport = null;
    // The model-facing copy of the wrap-up warning, or `null`. `beginModelCall` sets it on the
    // crossing and the turn loop reads it once (`takePulseWarning`) and appends it to the window.
    // Host state, never a chunk of its own until the loop appends it: it is the one way the
    // model is *told* it is over budget, since the per-call line stays paused for the cache.
    this.pulseWarning = null;
    // The provider call, injectable (a stub drives tests/turn-runner.test.js) and
    // adapted to one signature: `(messages, tools, signal, options)`.
    this.callModel = this.timedCallModel(options.callModel || ((messages, tools, signal, callOptions) =>
      callOllama(messages, tools, false, signal, callOptions)));
    this.formatFailure = options.formatFailure || formatFailureNotice;

    this.contextWindow = options.contextWindow || new ContextWindow({
      maxTokens: options.maxTokens || CONTEXT_MAX_LENGTH,
      configuredTokens: options.configuredTokens ?? null,
      realTokens: options.realTokens ?? null,
      source: options.contextSizeSource,
      tools: () => this.getTools(),
      // **Moncho's** build, stamped onto every chunk (utils/chunk-meta.js), so the record
      // says which version produced each block of work. Read from the package the agent
      // ships as — never the version of the project being worked in, which in the user
      // flow is a different `package.json` entirely.
      monchoVersion: options.monchoVersion ?? BRAND_VERSION,
    });
    // Expose the live window and the live pulse to stateless tools
    // (compact_context, update_task).
    registerContextWindow(this.contextWindow);
    registerTaskPulse(this.pulse);
    this.compactionRunner = createCompactionRunner({
      window: this.contextWindow,
      log: (line) => this.log(line),
      notify: () => this.notifyContextChange(),
      callModel: createSummaryCallModel({ meter: (response, promptTokens) => this.recordUsage(response, promptTokens, 'compaction') }),
      // The summariser is a provider call like any other, so it is timed like one
      // and its time is attributed to the model that answered.
      working: this.working,
      meterTime: (span) => this.recordWorkTime(span),
    });
  }

  /**
   * Wrap the provider call in a *thinking* span, so the wall clock the model spent
   * answering is counted even when the call ends in a failure (the span is closed in
   * a `finally`), and accounted against the model that answered.
   *
   * A call is counted for tokens when its answer lands; the time is counted around
   * it, which is the same moment for a success and the honest moment for a retry
   * that eventually threw.
   */
  timedCallModel(callModel) {
    return timeCallModel(this, callModel);
  }

  /**
   * Account one closed span against the model whose work it was.
   *
   * The committed time lands in the usage table (`utils/usage-stats.js#applyTime`),
   * which is what the session file keeps, so `/usage` and a resumed session report
   * the time the same way they report the tokens.
   */
  recordWorkTime({ kind = 'thinking', ms = 0 } = {}) {
    return accountWorkTime(this, { kind, ms });
  }

  /** Ordered array of context chunks. */
  get chunks() {
    return this.contextWindow.chunks;
  }

  /** The per-model token table (a snapshot), for storage and `/usage`. */
  usageTable() {
    return this.usage.table();
  }

  /**
   * The working-time totals the host paints: everything already accounted in the
   * usage table (a resumed session included) **plus** the spans still open, so the
   * number a row shows is current instead of one span stale.
   */
  workingTotals() {
    return workingTotals(this);
  }

  /** The pulse's view for the host: count, limit and remaining calls. */
  pulseStats() {
    return this.pulse.stats();
  }

  /**
   * Count one finished provider call against the model that answered it.
   *
   * The context window says how full the request is; this is the accounting record
   * the session keeps (`utils/usage-stats.js`). The provider's own counters are
   * used when it reports them, and the measured prompt plus answered text are the
   * fallback — flagged as an estimate, never passed off as exact.
   */
  recordUsage(response, promptTokens = 0, kind = DEFAULT_CALL_KIND) {
    return accountUsage(this, response, promptTokens, kind);
  }

  /**
   * Announce the window's current stats to the host.
   *
   * The token meter is a *view* of the window, so it must follow every change to it
   * instead of being repainted once per turn by the host loop: the user has to see a
   * turn approach the budget while it is still running. Presentation only — a
   * listener that throws must never cost the user their turn.
   */
  notifyContextChange() {
    return announceContextChange(this);
  }

  /**
   * Announce that the *conversation* changed: the hook the host autosaves on.
   *
   * `onContextChange` is a view (the meter follows the window, and it is repainted
   * before a call that adds nothing), while this is the event the session record
   * cares about — one chunk landed, or a compaction rewrote the whole array. So a
   * session file is current while a long turn is still running, instead of only once
   * it ends (`app/session-autosave.js`).
   *
   * Presentation-adjacent and just as forgiving: a hook that throws must never cost
   * the user their turn, and without one nothing happens at all.
   */
  notifyChunksChanged(reason = 'chunk') {
    return announceChunksChange(this, reason);
  }

  /**
   * Show a transient notice: the overlay's business, never the transcript's.
   *
   * Presentation only, exactly like `onUserMessage` and `onContextChange`: a hook
   * that throws must never cost the user their turn. Without a hook the message is
   * dropped rather than written to the transcript, because that is the bug this
   * hook exists to fix.
   */
  notifyNotice(kind, text, options = {}) {
    return announceNotice(this, kind, text, options);
  }

  /** Report one retried attempt (the `onRetry` hook of api/ollama.js). */
  notifyRetry(report = {}) {
    return announceRetry(this, report);
  }

  /**
   * One agent model call: count it for the pulse, and act on whichever crossing the counter
   * reports.
   *
   *  - the **wrap-up** limit (`PULSE_LIMIT`, 128) raises one notice telling the model it is
   *    taking too long and to finish the item in flight;
   *  - the higher **failure** limit (`PULSE_FAIL_LIMIT`, 256) hands the item to the drift gate
   *    (`app/drift-gate.js`): the item is marked failed, a post-mortem is written and the
   *    checklist moves on. The report is kept on `driftReport`, and `app/turn-runner.js` ends
   *    the turn there instead of spending another call on an item the checklist no longer
   *    holds — which is what makes the failure limit a consequence rather than a suggestion.
   *
   * The call is *counted*, never refused — the only way the model can reset the pulse is by
   * calling a tool, so refusing the call would deadlock the turn (`docs/context/call-pulse`).
   *
   * The prelude also carries the conversation's own identity — its session id and the
   * resolved paths of the files it owns (`utils/session-context.js`) — so the model
   * knows where it lives instead of scanning the tree for it (task-backlog item 51).
   * That block is *constant for the whole session*, so unlike the pulse line it costs
   * the provider cache nothing: call N+1 repeats call N's prefix byte-for-byte.
   *
   * With no session registered the block is `null` and the prelude collapses to what it
   * was before, which is what keeps a bare tool call and a stub session unchanged.
   *
   * @returns {object[]} the call's prelude messages — the session block when there is a
   *   session, and the pulse line when its wording is enabled; `null` entries are dropped
   *   by `ContextWindow.request()`
   */
  beginModelCall() {
    // The agent is about to think. A board showing "working" can now say what it is doing.
    this.noteActivity({ kind: 'thinking' });
    const state = this.pulse.tick();
    // Cleared on every call so a report from an earlier turn can never masquerade as this
    // one's: the turn runner ends a turn by reading it.
    this.driftReport = null;
    // Cleared with it: a warning raised on an earlier call must not be delivered again here.
    this.pulseWarning = null;
    if (state.crossed) {
      // Two audiences, two deliveries. The notice is the user's overlay row (presentation only,
      // never the transcript); the warning is the model's own copy, read by the turn loop below
      // and appended as one `user` chunk — a limit the model is never told about is not one it
      // can respect (`formatPulseWrapUpMessage`).
      this.pulseWarning = formatPulseWrapUpMessage(state);
      this.notifyNotice('warn', formatPulseLimitNotice(state), { code: 'pulse-limit' });
    }
    if (state.failedCrossing) {
      this.driftReport = runDriftGate({ count: state.count, failLimit: state.failLimit });
      this.notifyNotice('warn', formatPulseFailNotice(state), { code: 'pulse-failed' });
      // Abandoning an item *is* finishing the stretch of work the budget paid for, so the
      // next item starts with a fresh budget — the same reason `item-completed` resets.
      if (this.driftReport.abandoned) this.resetPulse('drift-abandoned');
    }
    return [sessionBlockMessage(), projectRulesMessage(), nudelblaseBlockMessage(), nudelblaseBriefMessage(), this.pulse.message()];
  }

  /**
   * Run one turn to completion (app/turn-runner.js#runTurn), which is the loop that
   * asks for a request, runs the tool batches it answers with, and ends on the first
   * tool-free reply — or on an abort or a failure.
   */
  async processInput(userInput) {
    return runTurn(this, userInput);
  }

  /** Put the model-call pulse back to 0 (an item completed, a compaction, …). */
  resetPulse(reason = 'manual') {
    return this.pulse.reset(reason);
  }

  /**
   * The prompt a message queued **during this turn** is worth, or `''` when nothing was
   * waiting (task-backlog item 48).
   *
   * Read by the turn loop at the top of its per-call loop — the one boundary where a
   * `user` chunk can land without splitting an assistant `tool_calls` message from its
   * `tool` results (`app/message-queue.js#takeQueuedPrompt`). The drain rule itself is
   * the queue's, so the batch order and the verbatim text are the same whether a message
   * arrives mid-turn or between two turns; this method only decides whether a queue was
   * wired at all, and contains a throwing one rather than letting it cost the user the
   * turn.
   */
  takeInjectedPrompt() {
    if (!this.injectedPrompt) return '';
    try {
      const prompt = this.injectedPrompt();
      return typeof prompt === 'string' ? prompt : '';
    } catch {
      return '';
    }
  }

  /**
   * The wrap-up warning the model still owes, or `null`.
   *
   * Set once when the wrap-up limit is crossed (`beginModelCall`), read once by the turn loop at
   * the top of its per-call loop and appended there as one `user` chunk — the same boundary the
   * queue injection uses, and the one place a chunk lands without splitting an assistant
   * `tool_calls` message from its results. Reading **clears** it, so the model is warned at the
   * crossing and never again on the calls after it. Without this, the crossing would only reach
   * the user's overlay and the model would be billed for calls it never knew were over budget.
   */
  takePulseWarning() {
    const warning = this.pulseWarning || null;
    this.pulseWarning = null;
    return warning;
  }

  /**
   * Compact the window when it exceeds CONTEXT_MAX_LENGTH (or when forced).
   *
   * The step itself lives in `app/compaction-runner.js`; the summary call is a
   * *neutral* one (it opts out of the agent system prompt), so the summariser does
   * not answer as the agent, and it is metered like any other provider call.
   */
  async maybeCompact(signal, options = {}) {
    const result = await this.compactionRunner.run(signal, options);
    // A compaction replaced the older share with one summary chunk: the array the
    // session record holds is a different one now.
    if (result?.compacted) this.notifyChunksChanged('compaction');
    return result;
  }

  /**
   * Run the tool calls of one assistant message as a batch
   * (`app/manager-turn.js#runToolBatch`, `docs/agent/tool-multicall`).
   *
   * The options come from the turn loop: `content` is the prose the model wrote
   * **next to** its calls, kept on the same assistant chunk, and `gate` overrides the
   * session gate for this one batch, which is how the approach rule refuses a whole
   * batch without the manager knowing what an approach is
   * (`docs/agent/approach-gate`).
   *
   * @returns {Promise<boolean>} true when a tool asked for a deferred compaction.
   */
  async handleToolCalls(toolCalls, signal, options = {}) {
    // The batch is the *visible* half of the turn, so it is what a board is told about:
    // "running grep" says far more than "working" does.
    const names = (Array.isArray(toolCalls) ? toolCalls : [])
      .map((call) => String(call?.name ?? call?.function?.name ?? '').trim())
      .filter(Boolean);
    this.noteActivity({ kind: 'tool', tools: names });
    return runToolBatch(this, toolCalls, signal, options);
  }

  /** Store, print and announce the tool-free reply that ends a turn. */
  async handleFinalResponse(content) {
    // The turn is over, so the status is: nothing. A bubble that stopped working must stop
    // claiming it is, or a board shows a spinner for a conversation that already answered.
    this.noteActivity(null);
    return storeFinalResponse(this, content);
  }

  /**
   * Report what the agent is doing, if anything is listening.
   *
   * Presentation only, and a sink that throws must never cost the user their turn — the same
   * rule every other hook on this class follows (`notifyNotice`, `notifyRetry`).
   *
   * @param {{kind: string, tools?: string[]}|null} activity `null` clears it
   */
  noteActivity(activity) {
    if (!this.onActivity) return null;
    try {
      return this.onActivity(activity);
    } catch {
      return null;
    }
  }

  /** Compatibility shim: the context window as a plain message array. */
  getMessages() {
    return this.contextWindow.chunks;
  }

  reset() {
    this.contextWindow.clear();
  }
}

// The marker itself lives in ./compaction-request.js (a pure string check);
// re-exported here because this is the module the loop and the docs name.
export { detectCompactionRequest } from './compaction-request.js';
