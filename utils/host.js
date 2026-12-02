/**
 * Minimal in-process registry that lets stateless tools reach live harness state.
 *
 * Tools are plain functions with JSON arguments, so they cannot be handed object
 * references through a call. Any stateful component (currently the ContextWindow
 * used by task.md item 8) registers itself here at startup and the corresponding
 * tool reads it at call time.
 */

import { currentOwner } from './tracking-owner.js';

let contextWindow = null;

/** Register the active context window (called by main.js). */
export function registerContextWindow(window) {
  contextWindow = window;
  return contextWindow;
}

/** @returns {import('../app/context-window.js').ContextWindow|null} */
export function getContextWindow() {
  return contextWindow;
}

export function clearContextWindow() {
  contextWindow = null;
}

// ---------------------------------------------------------------------------
// The item in flight (utils/item-collapse.js)
// ---------------------------------------------------------------------------
// Chunks are attributed to the `task.md` item that was open when they entered the
// window, and only `update_task` knows which one that is. The attribution lives on
// the live window, so the tool reaches it through this registry — the same seam the
// pulse reset uses. With no window registered (a bare tool call, the tool-level
// suites) this is a silent no-op.

/**
 * Tell the live window which item the next chunk belongs to.
 * @param {string|null} item the item text, or null for "no item in flight"
 * @returns {boolean} true when a window took the attribution
 */
export function setCurrentItem(item) {
  if (!contextWindow || typeof contextWindow.setCurrentItem !== 'function') return false;
  contextWindow.setCurrentItem(item);
  return true;
}

// ---------------------------------------------------------------------------
// The model-call pulse (utils/task-pulse.js)
// ---------------------------------------------------------------------------
// The pulse counts the agent model calls of the current stretch of work and
// resets when an item is completed or the window is compacted. The reset has to
// reach the *live* counter from a tool call (`update_task`), which is exactly the
// situation this registry exists for.

let taskPulse = null;

/** Register the live pulse (called by the ConversationManager). */
export function registerTaskPulse(pulse) {
  taskPulse = pulse;
  return taskPulse;
}

/** @returns {import('./task-pulse.js').TaskPulse|null} */
export function getTaskPulse() {
  return taskPulse;
}

/** Put the live pulse back to 0; false when there is none to reset. */
export function resetTaskPulse(reason = 'manual') {
  if (!taskPulse || typeof taskPulse.reset !== 'function') return false;
  taskPulse.reset(reason);
  return true;
}

export function clearTaskPulse() {
  taskPulse = null;
}

// ---------------------------------------------------------------------------
// Tracking announcements (app/tracking-notice.js)
// ---------------------------------------------------------------------------
// `update_task` rewrites the two tracking files from inside a tool call, so the one
// place that can turn that write into a transcript line is this registry: main.js
// registers a sink bound to the front end, and the tool reports the update. With no
// sink registered (a bare tool call, the tool-level tests) the report is a no-op.

let trackingNotifier = null;

/** Register the sink that announces a tracking update (called by main.js). */
export function registerTrackingNotifier(notifier) {
  trackingNotifier = notifier;
  return trackingNotifier;
}

/**
 * Announce one tracking update to the transcript.
 * @returns {string[]} the lines shown, empty when nothing is registered
 */
export function notifyTrackingUpdate(update) {
  if (!trackingNotifier || typeof trackingNotifier.notify !== 'function') return [];
  return trackingNotifier.notify(update) || [];
}

export function clearTrackingNotifier() {
  trackingNotifier = null;
}

// ---------------------------------------------------------------------------
// Collapse announcements (app/collapse-notice.js)
// ---------------------------------------------------------------------------
// A collapse happens inside a tool call (`update_task` completing an item), so the one
// place that can turn it into a transcript line is this registry — the same seam the
// tracking announcements use. main.js registers a sink bound to the front end. With no
// sink registered (a bare tool call, the tool-level suites) the report is a no-op.

let collapseNotifier = null;

/** Register the sink that announces a collapse (called by main.js). */
export function registerCollapseNotifier(notifier) {
  collapseNotifier = notifier;
  return collapseNotifier;
}

/**
 * Announce one collapse to the transcript.
 * @returns {string[]} the lines shown, empty when nothing is registered
 */
export function notifyCollapse(report) {
  if (!collapseNotifier || typeof collapseNotifier.notify !== 'function') return [];
  return collapseNotifier.notify(report) || [];
}

export function clearCollapseNotifier() {
  collapseNotifier = null;
}

// ---------------------------------------------------------------------------
// The operational log (utils/logger.js)
// ---------------------------------------------------------------------------
// The logger is built once at startup, in main.js, and registered here so a deep
// module (`api/ollama.js`, `app/turn-runner.js`, `app/tool-batch.js`) can record an
// event without being handed an object it has no other use for. With nothing
// registered — a unit test, a bare tool call — `logEvent()` is a silent no-op that
// creates no file, which is what keeps the suites free of side effects.

let logger = null;

/** Register the live logger (called by main.js). */
export function registerLogger(instance) {
  logger = instance || null;
  return logger;
}

/** @returns {import('./logger.js').Logger|null} */
export function getLogger() {
  return logger;
}

export function clearLogger() {
  logger = null;
}

// ---------------------------------------------------------------------------
// Session registry (session-specific task/plan files)
// ---------------------------------------------------------------------------
let currentSession = null;

/**
 * Register the active session (called when a session is adopted or created).
 *
 * The checklist is optional: a session opened without one still registers and
 * `getSessionTaskContent()` answers null for it. A session that carries one keeps
 * it in the session record, so a resumed conversation starts with the checklist it
 * was left with (`/sessions` hands both back when it resumes one).
 */
export function registerSession(session, taskContent = null, planContent = null) {
  currentSession = session;
  if (session && typeof session === 'object') {
    if (taskContent != null) session.taskContent = taskContent;
    if (planContent != null) session.planContent = planContent;
  }
  return currentSession;
}

/**
 * The session the current piece of work belongs to.
 *
 * Two sources, in this order, and the *order* is the safety rule
 * (`utils/tracking-owner.js`, docs/context/subagents):
 *
 *  1. the **per-agent owner** — the async task's own context (`currentOwner()`). A
 *     sub-agent's run establishes one, so a child's `update_task` resolves to the child's
 *     own pair and never touches the orchestrator's. When an owner is present it is the
 *     answer, **whether or not** the registered session matches: an owner that cannot be
 *     resolved must fail closed rather than fall back up to the parent, because silently
 *     writing into the orchestrator's checklist is the invisible corruption this exists to
 *     prevent.
 *  2. the **registered top-level session** — the one conversation a person is driving,
 *     which is every caller that is not a sub-agent and so keeps behaving exactly as before.
 *
 * The owner's shape is a subset of a session's (`id`, `dir`, `folder`, and the `subagent`
 * marker), and it deliberately carries **no** `taskContent`/`planContent`: a child that has
 * not written its own checklist yet must read nothing rather than inherit the parent's.
 *
 * @returns {object|null} The current session (or owner) object, with `taskContent`/
 *   `planContent` when it is a real session.
 */
export function getSession() {
  const owner = currentOwner();
  if (owner) return owner;
  return currentSession;
}

/** Clear the current session. */
export function clearSession() {
  currentSession = null;
}

/** Get the task.md content for the current session, or null. */
export function getSessionTaskContent() {
  // Through `getSession()`, so a sub-agent owner reads its *own* snapshot (which is nothing
  // until it writes one) rather than the orchestrator's checklist (`utils/tracking-owner.js`).
  return getSession()?.taskContent || null;
}

/** Get the implementation_plan.md content for the current session, or null. */
export function getSessionPlanContent() {
  return getSession()?.planContent || null;
}

/** Update the task.md content for the current session. */
export function setSessionTaskContent(content) {
  // The *registered* session is the one a save snapshots, so the mirror writes there even
  // when the caller runs under an owner: an owner never has its own record to update yet.
  if (currentSession) currentSession.taskContent = content;
}

/** Update the implementation_plan.md content for the current session. */
export function setSessionPlanContent(content) {
  if (currentSession) currentSession.planContent = content;
}
// ---------------------------------------------------------------------------
// The sub-agent service (app/subagent-service.js, docs/context/subagents)
// ---------------------------------------------------------------------------
// A sub-agent spawn reaches the running conversation through this registry for the same
// reason `compact_context` reaches the window: `tools/investigate.js` is a plain function
// with JSON arguments, so it cannot be handed the parent's provider call, its tool map or
// its abort signal. main.js builds the service over those seams and registers it here; the
// tool reads it at call time. With nothing registered (a bare tool call, the tool-level
// suites, a front end with no provider) the tool answers NO_SUBAGENT_SERVICE rather than
// guessing — an absent service is silence, never a half-built child.

let subAgentService = null;

/** Register the live sub-agent service (called by main.js). */
export function registerSubAgentService(service) {
  subAgentService = service || null;
  return subAgentService;
}

/** @returns {import('../app/subagent-service.js')|null} */
export function getSubAgentService() {
  return subAgentService;
}

export function clearSubAgentService() {
  subAgentService = null;
}