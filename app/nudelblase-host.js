import { loadStoredSession } from './session-recorder.js';
import { createNudelblaseEndpoint } from './nudelblase-endpoint.js';
import { createBubbleRunner } from './bubble-runner.js';
import { clearOutbox, readAssetBytes, readOutbox, writeBoard } from '../utils/nudelblase-store.js';
import { readActivity } from '../utils/nudelblase-activity.js';
import { DEFAULT_NUDELBLASE_HOST } from '../config/constants.js';

/**
 * The nudelblase host: binds the endpoint to the **live** session (`noodles.md` §11).
 *
 * The endpoint (`app/nudelblase-endpoint.js`) is built from injected seams so its exchange
 * is provable without a socket, a provider or a session on disk. This module is the other
 * half: it supplies those seams from the running process — the stored session to read, the
 * front end to inject a prompt into, and the turn state to report.
 *
 * **One process holds one session, and every other bubble gets its own process.** A moncho
 * process owns exactly one conversation (`utils/session-live.js`, `docs/runtime/session-live`),
 * so the session it holds is driven through the front end — the same `submit()` a typed
 * prompt takes. A bubble naming any *other* id is not refused any more: it is run as its own
 * process (`app/bubble-runner.js`), which claims its own id, keeps its own window and writes
 * its own session file. Isolation is what a separate process already is, so the invariant is
 * honoured rather than weakened to get it.
 *
 * A prompt for a bubble that is already working is refused rather than raced: two concurrent
 * turns on one conversation is the case `noodles.md` §16 lists as unspecified.
 *
 * Nothing here touches the model path: the host hands a prompt to the front end, or to a
 * child process, and reads the session back.
 */

/**
 * Build the host.
 *
 * @param {object} options
 * @param {object} options.sessions the live session recorder (`app/session-recorder.js`)
 * @param {object|null} [options.tui] the front end, when there is one
 * @param {object|null} [options.abortManager] the turn state (`app/abort-manager.js`)
 * @param {string|null} [options.token] the bearer token required, or `null` for none
 * @param {number|null} [options.port] the port to listen on, or `null` to stay closed
 * @param {string} [options.host] the interface to bind (`config/constants.js#NUDELBLASE_HOST`),
 *   defaulting to loopback so a published port has to be asked for (`docs/runtime/published-ports`)
 * @param {Function} [options.loadSession] the reader, injected so the host is provable
 *   without a session on disk (the real one is `app/session-recorder.js#loadStoredSession`)
 * @param {object|null} [options.bubbles] the bubble runner (`app/bubble-runner.js`), which
 *   gives a bubble this process does not hold its own process; `null` disables it, so a
 *   bubble that is not the held session is refused exactly as it was before
 * @param {Function} [options.log]
 */
export function createNudelblaseHost({
  sessions,
  tui = null,
  abortManager = null,
  token = null,
  port = null,
  host = DEFAULT_NUDELBLASE_HOST,
  loadSession = (id) => loadStoredSession(id),
  log = () => {},
  bubbles = null,
} = {}) {
  // The bubble runner is built here rather than in the signature so it can use `log`: a
  // default parameter cannot see a later one, and a bubble that fails must say so in the
  // host log. `null` disables it, which is what a caller that wants the old refusal passes.
  const bubbleRunner = bubbles === null ? createBubbleRunner({ log }) : bubbles;

  /**
   * The prompt ids this process has already handed over.
   *
   * The endpoint dedupes against the **stored** session, and the store lags: a prompt that
   * has been injected but whose turn has not yet written its first chunk is not in the
   * record, so the next poll would look like new work and the same turn would start twice.
   * Remembering what was handed over is what closes that window, and it is the host's job
   * because only the host knows what it actually injected.
   */
  const injected = new Set();

  /** The last turn's failure, reported until the next turn lands (`noodles.md` §2). */
  let lastError = null;

  /** The session this process holds, or `null` when it holds none yet. */
  const heldId = () => (sessions && typeof sessions === 'object' ? sessions.id ?? null : null);

  const endpoint = createNudelblaseEndpoint({
    loadSession,

    // The board, on disk, between this process and the bubble it spawns. The endpoint records
    // what the holder sent and delivers what the agent produced; the bubble reads and writes
    // the same two files through `read_nudelblase` / `attach_asset`
    // (`utils/nudelblase-store.js`, `docs/protocol/nudelblase-assets`).
    writeBoard,
    readOutbox,
    clearOutbox,
    readActivity,

    // The agent's byte route (`noodles.md` §5.1). `attach_asset` records where each published
    // file lives; this reads it back when a `GET /asset/<session>/<id>` arrives.
    serveAsset: (sessionId, assetId) => readAssetBytes(sessionId, assetId),

    // What the agent is doing, reported as `state.detail`
    // (`docs/protocol/nudelblase-activity`).

    /**
     * Hand a prompt to a conversation.
     *
     * Two paths, and which one is taken is decided by **which session the prompt names**:
     *
     *  - the session this process **holds** goes to the front end. `promptInput.submit()`
     *    settles an armed question when the session is idle — exactly the loop awaiting
     *    `cli.question()` — and queues the message when a turn is in flight
     *    (`app/prompt-input.js`). A remote prompt and a typed one therefore cannot behave
     *    differently.
     *  - any **other** id is a bubble of its own, and gets its own process
     *    (`app/bubble-runner.js`). That is what gives a board many bubbles without breaking
     *    "one process holds one session": the child claims the id itself, keeps its own
     *    window and writes its own session file.
     */
    inject: (prompt, { sessionId, messageId } = {}) => {
      const text = String(prompt ?? '');
      if (!text.trim()) return false;

      const key = `${sessionId}\u0000${messageId ?? text}`;
      if (injected.has(key)) return false;

      const held = heldId();
      const isHeld = Boolean(held) && String(sessionId) === String(held);

      if (!isHeld) {
        // A bubble this process does not hold. Its own process runs the turn, so the answer
        // lands in the conversation the caller named rather than in this one.
        const started = bubbleRunner.run(sessionId, text);
        if (started) injected.add(key);
        return started;
      }

      const submit = tui?.promptInput?.submit;
      if (typeof submit !== 'function') return false;

      // A new turn is starting, so the previous failure is no longer the state of the
      // conversation: the phase moves to `working` and the error is cleared.
      lastError = null;
      injected.add(key);
      submit(text);
      return true;
    },

    // The turn state of the held session is this process's own; a bubble's is its child
    // process's, which is why the runner is asked rather than `abortManager`.
    isWorking: (sessionId) => {
      if (String(sessionId) !== String(heldId())) return bubbleRunner.isWorking(sessionId);
      return Boolean(abortManager?.hasActiveTask);
    },

    lastError: (sessionId) => (String(sessionId) === String(heldId())
      ? lastError
      : bubbleRunner.lastError(sessionId)),

    authorize: (request) => {
      if (!token) return { ok: true };
      const header = String(request?.headers?.authorization ?? '');
      const presented = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
      if (!presented) return { ok: false, code: 'UNAUTHORIZED' };
      if (presented !== token) return { ok: false, code: 'FORBIDDEN' };
      return { ok: true };
    },

    log,
  });

  /** The listening server, once `listen()` has been called. */
  let server = null;

  return {
    endpoint,
    /** The handler, for a caller that owns its own server. */
    handler: endpoint.handler,
    /** The socket, or `null` when the endpoint never listened. */
    get server() {
      return server;
    },
    /**
     * Start listening, or stay closed when no port was asked for.
     *
     * Opt-in on purpose: the endpoint accepts a POST that becomes a prompt to an agent that
     * runs commands and writes files, so a session that never asked for one never opens a
     * socket (`config/constants.js#NUDELBLASE_PORT`).
     */
    listen: () => {
      server = endpoint.listen({ port, host });
      return server;
    },
    /**
     * Record a failed turn, so the next poll reports `state: error` with the reason.
     *
     * The loop calls this before the failure propagates (`app/session-loop.js#onTurnError`).
     * A failure is news a board has to see: a bubble that silently stopped working is worse
     * than one that says why.
     */
    noteTurnError(error) {
      lastError = error?.message ? String(error.message) : String(error ?? 'turn failed');
    },
    /** Clear the failure, because a turn landed and the conversation moved on. */
    noteTurnLanded() {
      lastError = null;
    },
    /** Forget what was injected, so a resumed conversation is not deduped against a stale set. */
    reset() {
      injected.clear();
      lastError = null;
    },
    /**
     * Kill every bubble process still running.
     *
     * Startup calls this with the socket (`main.js`): a child outliving the host that started
     * it would keep writing turns into a conversation nobody is serving any more.
     */
    stop() {
      bubbleRunner.stop();
    },
    /** The bubble runner, so a caller can inspect the pool (`stats()`). */
    bubbles: bubbleRunner,
  };
}
