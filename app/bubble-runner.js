import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { bubbleChildEnv, bubbleHome } from '../utils/bubble-home.js';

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
 * ## The child runs in a home of its own
 *
 * A separate process is not by itself a separate *place*. Left alone the child inherits this
 * process's working directory, and every state path in the app is cwd-relative — so a bubble's
 * session folder landed in the shared `agent/sessions/`, and whatever it produced landed in the
 * repository root. That is the contamination `utils/bubble-home.js` ends: the child is spawned
 * with `cwd` set to `agent/bubbles/<id>`, and because the sandbox root *is* the cwd, that one
 * change contains the storage, the logs, the thinking capture and every file the agent creates.
 *
 * Two consequences follow, and both are handled here rather than left to the child:
 *
 *  - **the entry point must be absolute.** `main.js` lives in the workspace, and the child's
 *    cwd is no longer the workspace, so a relative entry would not resolve. It is resolved
 *    once, at construction, against the workspace this runner was built for.
 *  - **the home must exist before the spawn.** Node refuses to start a process in a directory
 *    that is not there, and the failure would read as a bubble that never ran.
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
 * @param {string} [options.cwd] the workspace the child runs in, and the root its home sits under
 * @param {string} [options.mainPath] the entry point, defaulting to `<cwd>/main.js`
 * @param {number} [options.maxInflight] how many bubbles may run at once
 * @param {object} [options.env] the environment the child inherits
 * @param {Function} [options.spawnFn] the spawner, injected so a test needs no process
 * @param {Function} [options.mkdirFn] the directory maker, injected for the same reason
 * @param {Function} [options.log]
 * @returns {{run: Function, isWorking: Function, lastError: Function, stop: Function, stats: Function}}
 */
export function createBubbleRunner({
  cwd = process.cwd(),
  mainPath = null,
  maxInflight = BUBBLE_MAX_INFLIGHT,
  env = process.env,
  spawnFn = spawn,
  mkdirFn = (dir) => fs.mkdirSync(dir, { recursive: true }),
  log = () => {},
} = {}) {
  const limit = Number.isFinite(maxInflight) && maxInflight > 0 ? Math.floor(maxInflight) : 1;
  // Absolute, because the child's cwd is its own home rather than this workspace: a relative
  // entry would be resolved against `agent/bubbles/<id>` and would not exist.
  const entry = path.resolve(cwd, mainPath ?? 'main.js');

  /** The bubbles with a turn in flight right now. */
  const running = new Map();
  /** The last failure per bubble, reported until a later turn lands. */
  const failures = new Map();
  let started = 0;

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

    // The child's own home, which is both its working directory and the root its state paths
    // are relative to (`utils/bubble-home.js`). Created before the spawn: Node refuses to start
    // a process in a directory that is not there, and that failure would read as a bubble that
    // never ran rather than as a missing folder.
    const home = path.resolve(cwd, bubbleHome(id));
    try {
      mkdirFn(home);
    } catch (error) {
      failures.set(id, error?.message ?? 'could not create the bubble home');
      log(`[Nudelblase] bubble ${id} has no home: ${error?.message ?? error}`);
      return false;
    }

    let child;
    try {
      child = spawnFn(process.execPath, [entry, '--prompt', String(prompt ?? ''), '--session', id], {
        cwd: home,
        env: bubbleChildEnv(id, { env }),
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
