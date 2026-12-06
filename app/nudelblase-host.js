import { loadStoredSession } from './session-recorder.js';
import { createNudelblaseEndpoint } from './nudelblase-endpoint.js';
import { DEFAULT_NUDELBLASE_HOST } from '../config/constants.js';

/**
 * The nudelblase host: binds the endpoint to the **live** session (`noodles.md` §11).
 *
 * The endpoint (`app/nudelblase-endpoint.js`) is built from injected seams so its exchange
 * is provable without a socket, a provider or a session on disk. This module is the other
 * half: it supplies those seams from the running process — the stored session to read, the
 * front end to inject a prompt into, and the turn state to report.
 *
 * **One process holds one session.** A moncho process owns exactly one conversation
 * (`utils/session-live.js`, `docs/runtime/session-live`), so this host answers for that one
 * and refuses to inject into any other. A poll naming a different session is still *read*
 * — `loadStoredSession()` is a pure disk read and a board may inventory every conversation
 * from one endpoint — but a prompt for a session this process does not hold is refused
 * rather than queued, because queueing it would start a turn in a conversation the caller
 * did not name.
 *
 * Nothing here touches the model path: the host hands a prompt to the front end and reads
 * the session back.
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
} = {}) {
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

    /**
     * Hand a prompt to the running conversation.
     *
     * The front end is the seam: `promptInput.submit()` settles an armed question when the
     * session is idle — which is exactly the loop awaiting `cli.question()` — and queues the
     * message when a turn is in flight (`app/prompt-input.js`). Either way the prompt reaches
     * the loop through the path a typed one takes, so a remote prompt and a typed one cannot
     * behave differently.
     */
    inject: (prompt, { sessionId, messageId } = {}) => {
      const text = String(prompt ?? '');
      if (!text.trim()) return false;

      // Only the session this process holds may be driven. A prompt for another session is
      // refused rather than queued: the caller named a conversation nobody here is in.
      const held = heldId();
      if (!held || String(sessionId) !== String(held)) {
        log(`[Nudelblase] refused a prompt for ${sessionId}: this process holds ${held ?? 'no session'}`);
        return false;
      }

      const key = `${sessionId}\u0000${messageId ?? text}`;
      if (injected.has(key)) return false;

      const submit = tui?.promptInput?.submit;
      if (typeof submit !== 'function') return false;

      // A new turn is starting, so the previous failure is no longer the state of the
      // conversation: the phase moves to `working` and the error is cleared.
      lastError = null;
      injected.add(key);
      submit(text);
      return true;
    },

    // The turn state is the process's own: a session this process does not hold is never
    // working *here*, whatever it is doing somewhere else.
    isWorking: (sessionId) => {
      if (String(sessionId) !== String(heldId())) return false;
      return Boolean(abortManager?.hasActiveTask);
    },

    lastError: (sessionId) => (String(sessionId) === String(heldId()) ? lastError : null),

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
  };
}
