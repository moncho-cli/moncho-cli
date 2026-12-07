import { spawn } from 'node:child_process';
import path from 'node:path';

/**
 * Running one **bubble** as its own process (`docs/protocol/nudelblase-host`).
 *
 * A moncho process holds exactly one session (`docs/runtime/session-live`): one live claim,
 * one conversation it can drive. A board, though, carries many bubbles, and each one is its
 * own conversation — so the endpoint cannot serve them by driving them all in this process.
 *
 * The way out is the one the runner already uses for two projects: a bubble that is not the
 * session this process holds gets **its own process**. It claims its own id in the live
 * registry, keeps its own window and its own abort state, and writes its own session file.
 * Isolation is then not something this module implements — it is what a separate process
 * already is, and the invariant is not weakened to get it.
 *
 * `--session <id>` is what makes that possible: without it the child would mint a timestamped
 * id and the answer would land in a conversation nobody asked about
 * (`utils/run-flags.js#SESSION_FLAG`, `app/session-open.js`).
 *
 * Two rules bound it, both from the protocol rather than from taste:
 *
 *  - **one turn at a time per bubble** — two concurrent turns on one conversation is the
 *    case `noodles.md` §16 lists as unspecified, so a second prompt while one is in flight
 *    is refused rather than raced;
 *  - **a bound on how many run at once** — the same shape as the subagent pool
 *    (`app/subagent-runtime.js#createSubAgentPool`), so a board with many bubbles cannot
 *    start an unbounded number of agents at once.
 */
export const BUBBLE_MAX_INFLIGHT = 3;

/**
 * Build the bubble runner.
 *
 * @param {object} [options]
 * @param {string} [options.cwd] the workspace the child runs in
 * @param {string} [options.mainPath] the entry point, defaulting to `<cwd>/main.js`
 * @param {number} [options.maxInflight] how many bubbles may run at once
 * @param {object} [options.env] the environment the child inherits
 * @param {Function} [options.spawnFn] the spawner, injected so a test needs no process
 * @param {Function} [options.log]
 * @returns {{run: Function, isWorking: Function, lastError: Function, stop: Function, stats: Function}}
 */
export function createBubbleRunner({
  cwd = process.cwd(),
  mainPath = null,
  maxInflight = BUBBLE_MAX_INFLIGHT,
  env = process.env,
  spawnFn = spawn,
  log = () => {},
} = {}) {
  const limit = Number.isFinite(maxInflight) && maxInflight > 0 ? Math.floor(maxInflight) : 1;
  const entry = mainPath ?? path.join(cwd, 'main.js');

  /** The bubbles with a turn in flight right now. */
  const running = new Map();
  /** The last failure per bubble, reported until a later turn lands. */
  const failures = new Map();
  let started = 0;

  /**
   * The environment a bubble inherits.
   *
   * Two names are cleared rather than passed on. The endpoint's port is the *parent's*: a
   * child that opened its own would fight for the same socket, and the parent is the one the
   * board is talking to. `MONCHO_CONTINUE` would reopen the newest conversation, which is
   * exactly what `--session` is naming instead.
   */
  const childEnv = () => ({
    ...env,
    MONCHO_NUDELBLASE_PORT: '',
    MONCHO_CONTINUE: '',
    // The child exists to serve a board, and it has to be *told* so: left to the terminal
    // prompt it narrates its own bookkeeping into the bubble (`utils/nudelblase-context.js`).
    MONCHO_NUDELBLASE_BUBBLE: '1',
  });

  const isWorking = (id) => running.has(String(id));
  const lastError = (id) => failures.get(String(id)) ?? null;

  /**
   * Start one turn for one bubble.
   *
   * @param {string} sessionId the bubble's session
   * @param {string} prompt the prompt to run
   * @returns {boolean} whether a turn was started
   */
  function run(sessionId, prompt) {
    const id = String(sessionId ?? '').trim();
    if (!id) return false;
    // One turn at a time per bubble (`noodles.md` §16), and the pool bound beyond that.
    if (running.has(id)) return false;
    if (running.size >= limit) {
      log(`[Nudelblase] ${id} is waiting: ${running.size} bubbles already running (max ${limit})`);
      return false;
    }

    let child;
    try {
      child = spawnFn(process.execPath, [entry, '--prompt', String(prompt ?? ''), '--session', id], {
        cwd,
        env: childEnv(),
        // The child's own output is not this process's transcript; its stderr is kept so a
        // bubble that fails says why in the host log rather than vanishing.
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch (error) {
      failures.set(id, error?.message ?? 'spawn failed');
      log(`[Nudelblase] bubble ${id} could not start: ${error?.message ?? error}`);
      return false;
    }

    running.set(id, child);
    failures.delete(id);
    started += 1;

    child.stderr?.on?.('data', (piece) => {
      const line = String(piece).trim();
      if (line) log(`[Nudelblase] bubble ${id}: ${line}`);
    });
    child.on('error', (error) => {
      running.delete(id);
      failures.set(id, error?.message ?? 'spawn failed');
      log(`[Nudelblase] bubble ${id} failed: ${error?.message ?? error}`);
    });
    child.on('exit', (code, signal) => {
      running.delete(id);
      // A turn that landed clears the failure; one that did not becomes the bubble's state,
      // so the next poll answers `error` with the reason rather than looking idle.
      if (code === 0) failures.delete(id);
      else failures.set(id, `turn exited with ${signal ? `signal ${signal}` : `code ${code}`}`);
    });
    return true;
  }

  /** Kill every bubble still running, so no child outlives the host that started it. */
  function stop() {
    for (const child of running.values()) {
      try {
        child.kill?.();
      } catch {
        // Already gone: nothing to reap, and a shutdown must not throw.
      }
    }
    running.clear();
  }

  return {
    run,
    isWorking,
    lastError,
    stop,
    stats: () => ({ inflight: running.size, maxInflight: limit, started }),
  };
}
