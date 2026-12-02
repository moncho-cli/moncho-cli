import { CONVERSATION_COLORS } from './theme.js';

/**
 * The **pinned live block** a running sub-agent shows in the conversation
 * (`docs/context/subagents`).
 *
 * A child works in its own window and hands back exactly one summary, so the parent's
 * transcript would otherwise show nothing at all while the child reads and thinks — the
 * fan-out would be invisible until it finished. This module is the answer: the orchestrator
 * keeps a small **host-state** row per running agent, pinned to the bottom of the
 * conversation and rewritten with the child's latest process message, so the reader can
 * watch what each sub-agent is doing without any of it entering the parent's context.
 *
 * Three properties are deliberate, and each is the opposite of "just write a chunk":
 *
 *  - **it is never a chunk.** The state lives here, keyed by agent id, and never enters a
 *    `ContextWindow` — so it cannot reach the provider, cannot be counted by the meter and
 *    cannot be compacted. The whole point of a sub-agent is that its working stays out of
 *    the parent's window; a status row that *was* a chunk would put it straight back.
 *  - **it is presentation only.** Every mutation reports the current view to an injected
 *    `paint` sink, which the host binds to the transcript's pinned region (or to
 *    `logBlock`, the same route `app/design-review.js` and `app/tracking-block.js` take).
 *    With no sink wired — the line CLI, a bare call, the tool-level suites — the registry
 *    still tracks state and paints nothing, exactly as those modules behave.
 *  - **the latest message wins.** A child reports progress one message at a time, and only
 *    the newest describes what it is doing *now*; keeping the history would make the row
 *    grow into the very transcript this feature exists to avoid.
 *
 * The promotion from this row to an ordinary `tool` chunk is a separate step
 * (`app/subagent-runtime.js#runSubAgent` resolves the one summary; the host promotes it),
 * and it is why the pin is *cleared* on settlement here: once a child has a final response
 * it stops being pinned and becomes one more result, like any other.
 *
 * Pure over an injected clock and sink: `createSubAgentBlocks()` takes both, so every rule
 * below is provable without a terminal and without waiting.
 *
 * @see docs/context/subagents
 */

/** How much of a child's process message the pinned row keeps. */
export const SUBAGENT_BLOCK_MAX_MESSAGE = 200;

/** The statuses a pinned child can be in. `done`/`failed`/`cancelled` are terminal. */
export const SUBAGENT_BLOCK_STATE = Object.freeze({
  RUNNING: 'running',
  DONE: 'done',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
});

/** The colour a pinned sub-agent block is painted in: the tool family's own colour. */
function blockColor() {
  return CONVERSATION_COLORS.tool;
}

/** Flatten a message to one trimmed line, bounded, so a row can never grow unbounded. */
export function boundMessage(message, max = SUBAGENT_BLOCK_MAX_MESSAGE) {
  const text = String(message ?? '').replace(/\s+/g, ' ').trim();
  const cap = Number.isFinite(max) && max > 0 ? Math.floor(max) : SUBAGENT_BLOCK_MAX_MESSAGE;
  if (text.length <= cap) return text;
  return `${text.slice(0, cap)}…`;
}

/**
 * Whether a status is terminal: the child has a final response, so it is no longer pinned.
 */
export function isTerminalStatus(status) {
  return status === SUBAGENT_BLOCK_STATE.DONE
    || status === SUBAGENT_BLOCK_STATE.FAILED
    || status === SUBAGENT_BLOCK_STATE.CANCELLED;
}

/**
 * The one-line status a pinned child shows.
 *
 * The mark leads — a filled dot while running, a check when it landed — because a glance at
 * the leftmost cell is what tells a reader whether the fan-out is still working, exactly the
 * way a sticky row or a block header carries its own glyph in the first column
 * (`app/transcript-sticky.js#stickyLine`).
 *
 * @param {object} agent one registry entry
 * @returns {string} the row, or `''` when there is nothing worth pinning
 */
export function subAgentBlockLine(agent) {
  if (!agent || typeof agent !== 'object') return '';
  const label = String(agent.name ?? agent.id ?? '').trim();
  if (label === '') return '';

  const status = agent.status ?? SUBAGENT_BLOCK_STATE.RUNNING;
  const mark = status === SUBAGENT_BLOCK_STATE.RUNNING
    ? '●'
    : status === SUBAGENT_BLOCK_STATE.DONE
      ? '✔'
      : '✖';
  const profile = typeof agent.profile === 'string' && agent.profile.trim() !== ''
    ? ` [${agent.profile.trim()}]`
    : '';
  const message = boundMessage(agent.message);
  const detail = message === '' ? status : message;
  return `${mark} ${label}${profile} — ${detail}`;
}

/**
 * The block one pinned child would draw: header, body and the tracking-style shape.
 *
 * The shape mirrors `formatDesignReview()` / `formatTrackingBlock()` on purpose — the header
 * first, the payload after it, `bodyColor` the hook `app/transcript-view.js#logBlock` wraps
 * the body lines in — so a sub-agent row reads as the same family as the other view-only
 * announcements rather than as a new kind of thing on screen.
 *
 * @param {object} agent one registry entry
 * @returns {{header: string, body: string, bodyColor: string, collapsed: boolean}}
 */
export function formatSubAgentBlock(agent) {
  const label = String(agent?.name ?? agent?.id ?? 'subagent');
  const status = agent?.status ?? SUBAGENT_BLOCK_STATE.RUNNING;
  const profile = typeof agent?.profile === 'string' && agent.profile.trim() !== ''
    ? ` · ${agent.profile.trim()}`
    : '';
  const calls = Number.isFinite(agent?.calls) && agent.calls > 0 ? ` · ${agent.calls} call(s)` : '';
  return {
    header: `[Sub-agent] ${label}${profile} — ${status}${calls}`,
    body: subAgentBlockLine(agent) || `${label}: ${status}`,
    bodyColor: blockColor(),
    // Not folded: the row is short and the point is that it is on screen.
    collapsed: false,
  };
}

/**
 * The pinned-block registry: one live row per running child, keyed by agent id.
 *
 * The whole interface a host needs is four calls — `register` when a child starts,
 * `update` as it reports progress, `settle` when it lands (which clears the pin), and
 * `remove`/`clear` for teardown. Every one of them reports the current view to the injected
 * `paint` sink, so the host never has to know *when* to repaint.
 *
 * State is a `Map` and insertion order is the fan-out order, so several children pinned at
 * once stay in the order they were started and `snapshot()` is stable between updates — the
 * thing a pinned region needs to avoid flicker.
 *
 * @param {object} [options]
 * @param {(view: object) => void} [options.paint] the host's pinned-region sink; absent = track only
 * @param {() => Date} [options.now] the clock (injected for tests)
 * @param {number} [options.maxMessage] the per-row message budget
 * @returns {{register: Function, update: Function, settle: Function, remove: Function,
 *   clear: Function, snapshot: Function, list: Function, stats: Function}}
 */
export function createSubAgentBlocks({
  paint = null,
  now = () => new Date(),
  maxMessage = SUBAGENT_BLOCK_MAX_MESSAGE,
} = {}) {
  /** agent id -> the live entry. Insertion order is the fan-out order. */
  const agents = new Map();
  let painted = 0;

  const sink = () => {
    if (typeof paint !== 'function') return;
    try {
      paint(snapshot());
    } catch {
      // display only: a broken pinned region must never cost a sub-agent its answer
    }
  };

  /** The current pinned view: only the *running* children, in start order. */
  function snapshot() {
    const pinned = [];
    for (const agent of agents.values()) {
      if (isTerminalStatus(agent.status)) continue;
      pinned.push({
        id: agent.id,
        name: agent.name,
        profile: agent.profile,
        status: agent.status,
        message: agent.message,
        calls: agent.calls,
        startedAt: agent.startedAt,
        line: subAgentBlockLine(agent),
      });
    }
    return {
      agents: pinned,
      lines: pinned.map((agent) => agent.line),
      blocks: pinned.map((agent) => formatSubAgentBlock(agent)),
      count: agents.size,
      pinned: pinned.length,
    };
  }

  /** Start tracking a child: it becomes pinned immediately, at `running`. */
  function register({ id, name = null, profile = '', message = 'starting' } = {}) {
    const key = String(id ?? '').trim();
    if (key === '') return null;
    const agent = {
      id: key,
      name: name === null || name === undefined ? key : String(name),
      profile: typeof profile === 'string' ? profile : '',
      status: SUBAGENT_BLOCK_STATE.RUNNING,
      message: String(message ?? ''),
      calls: 0,
      startedAt: now(),
    };
    agents.set(key, agent);
    painted += 1;
    sink();
    return { ...agent };
  }

  /**
   * Report a child's latest process message. The newest one replaces the last, so the row
   * always says what the child is doing *now*. An unknown id is ignored rather than
   * creating a half-known entry, so a stray progress report cannot pin a phantom.
   */
  function update(id, message, { calls = undefined } = {}) {
    const key = String(id ?? '').trim();
    const agent = agents.get(key);
    if (!agent) return null;
    if (isTerminalStatus(agent.status)) return { ...agent };
    agent.message = String(message ?? '');
    if (Number.isFinite(calls)) agent.calls = calls;
    sink();
    return { ...agent };
  }

  /**
   * The child has a final response: it is no longer pinned.
   *
   * The entry is kept (so `list()` can still report how it ended) but marked terminal, and
   * `snapshot()` drops it from the pinned view — which is the whole behaviour: "pinned until
   * it has a final response, then just one more chunk as usual".
   */
  function settle(id, { status = SUBAGENT_BLOCK_STATE.DONE, message = null } = {}) {
    const key = String(id ?? '').trim();
    const agent = agents.get(key);
    if (!agent) return null;
    agent.status = isTerminalStatus(status) ? status : SUBAGENT_BLOCK_STATE.DONE;
    if (message !== null) agent.message = String(message);
    sink();
    return { ...agent };
  }

  /** Drop one child entirely (teardown after its result was promoted). */
  function remove(id) {
    const key = String(id ?? '').trim();
    const removed = agents.delete(key);
    if (removed) sink();
    return removed;
  }

  /** Drop every child (a new session, `/new`). */
  function clear() {
    const had = agents.size > 0;
    agents.clear();
    if (had) sink();
    return had;
  }

  /** Every entry ever registered this life, terminal ones included, in start order. */
  function list() {
    return [...agents.values()].map((agent) => ({ ...agent }));
  }

  function stats() {
    return { count: agents.size, pinned: snapshot().pinned, painted };
  }

  return { register, update, settle, remove, clear, snapshot, list, stats };
}
