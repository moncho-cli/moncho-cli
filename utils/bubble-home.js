import { SESSION_DIR } from './session-store.js';

/**
 * Where a **bubble** lives (`docs/protocol/nudelblase-host`).
 *
 * A bubble is a conversation a board raised, and it runs as its own process
 * (`app/bubble-runner.js`). Left alone that child inherits the parent's working directory —
 * the app repository — and **every** state path in the app is cwd-relative (`SESSION_DIR`,
 * `agent/logs`, `agent/thinking.md`, the tracking pair, each resolved through the sandbox
 * against `process.cwd()`). So a bubble's whole world landed in the repository: its session
 * folder in the shared `agent/sessions/`, and whatever it produced — a board note, a chart —
 * wherever the model named it, which is the repository root.
 *
 * That is contamination, and it is what this module ends. A bubble gets a **home of its own**
 * under the untracked `agent/` tree, and that home is the child's working directory. Because
 * the sandbox root *is* the cwd, one change contains everything at once: the storage, the
 * logs, the thinking capture, and every file the agent creates. Nothing else has to be
 * enumerated, and nothing can be forgotten — a path the model invents is inside the bubble's
 * tree by construction.
 *
 *     agent/bubbles/<id>/sessions/<id>/context.json   the conversation
 *     agent/bubbles/<id>/sessions/<id>/nudelblase.json the board
 *     agent/bubbles/<id>/logs/moncho.log              the log
 *     agent/bubbles/<id>/thinking.md                  the thinking capture
 *     agent/bubbles/<id>/<whatever the agent wrote>   its work product
 *
 * ## Both sides must agree, and that is the whole difficulty
 *
 * The board travels between two processes: the **parent** writes `nudelblase.json` and the
 * **child** reads it, and each resolves that path against its own cwd. Moving only the child
 * would leave the parent writing to `agent/sessions/<id>/` while the child read
 * `agent/bubbles/<id>/sessions/<id>/` — the board would silently vanish, and the endpoint
 * would report a bubble with no conversation. So the parent resolves a bubble's store through
 * the same helpers below (`app/nudelblase-host.js`), and the two cannot drift because there is
 * one definition of where a bubble lives rather than a path spelled out twice.
 *
 * ## The trade-off, stated plainly
 *
 * A bubble no longer sees the project tree: its cwd is its home, so `read_file` and `grep`
 * reach the bubble's own files and not the repository's. That is deliberate — a bubble serves
 * a **board**, and the board is where its work is handed over — but it is a real change, and a
 * bubble that needs the project's sources is a different feature rather than a bug here.
 */

/**
 * The directory holding one folder per bubble, relative to the workspace.
 *
 * Under `agent/` for the reason the session store is (`bin/lib/git.sh#ensure_local_excludes`
 * excludes `/agent/`): it is the untracked tree, so a bubble's whole life is invisible to the
 * user's history without a rule of its own.
 */
export const BUBBLE_HOME_DIR = 'agent/bubbles';

/**
 * The environment name carrying a bubble's home into the child.
 *
 * The child needs it for one thing the sandbox cannot give it: naming a file it produced in a
 * way the **parent** can resolve. The child writes `report.md` (relative to its own cwd) and
 * the parent must find it, so the recorded path is prefixed with the home — which is relative
 * to the workspace, the directory the parent resolves against (`tools/attach_asset.js`).
 */
export const BUBBLE_HOME_ENV = 'MONCHO_BUBBLE_HOME';

/** The one rule every path below obeys: an id is a name, never a path. */
function safeName(id) {
  const name = String(id ?? '').trim();
  if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
    throw new Error(`Unsafe bubble id: ${JSON.stringify(id)}`);
  }
  return name;
}

/** The bubble's own root: `agent/bubbles/<id>`. */
export function bubbleHome(id, { dir = BUBBLE_HOME_DIR } = {}) {
  return `${String(dir).replace(/\/+$/, '')}/${safeName(id)}`;
}

/**
 * The bubble's session store: `agent/bubbles/<id>/sessions`.
 *
 * The **parent** resolves a bubble's board, outbox, inbox and record here, and the child
 * reaches the same place by being spawned with its home as cwd and `SESSION_DIR=sessions`
 * (`bubbleChildEnv`). One definition, so the two cannot disagree.
 */
export function bubbleSessionDir(id, { dir = BUBBLE_HOME_DIR } = {}) {
  return `${bubbleHome(id, { dir })}/sessions`;
}

/**
 * The environment a bubble's child process is spawned with.
 *
 * Two names are cleared rather than passed on. The endpoint's port is the *parent's*: a child
 * that opened its own would fight for the same socket, and the parent is the one the board
 * talks to. `MONCHO_CONTINUE` would reopen the newest conversation, which is exactly what
 * `--session` is naming instead.
 *
 * The three state paths are set **relative**, so they land inside the child's cwd — its home —
 * rather than at `agent/...` under it. `SESSION_DIR` is the load-bearing one: it is what makes
 * the parent's `bubbleSessionDir()` and the child's own store the same directory.
 */
export function bubbleChildEnv(id, { env = process.env, dir = BUBBLE_HOME_DIR } = {}) {
  return {
    ...env,
    MONCHO_NUDELBLASE_PORT: '',
    MONCHO_CONTINUE: '',
    // The child exists to serve a board, and it has to be *told* so: left to the terminal
    // prompt it narrates its own bookkeeping into the bubble (`utils/nudelblase-context.js`).
    MONCHO_NUDELBLASE_BUBBLE: '1',
    SESSION_DIR: 'sessions',
    LOG_FILE: 'logs/moncho.log',
    THINKING_FILE: 'thinking.md',
    [BUBBLE_HOME_ENV]: bubbleHome(id, { dir }),
  };
}

/**
 * A path a bubble produced, named so the **parent** can resolve it.
 *
 * The child's cwd is its home, so `report.md` means `<home>/report.md` — and the parent
 * resolves a published asset against the workspace root (`utils/nudelblase-store.js#readAssetBytes`).
 * Prefixing the home is what makes the two agree. Outside a bubble the home is unset and the
 * path is returned untouched, so an ordinary session is unchanged.
 *
 * @param {string} uri the path as the agent named it, relative to its own cwd
 * @param {{home?: string|null}} [options] the home, defaulting to the child's own environment
 * @returns {string} the workspace-relative path
 */
export function bubbleAssetPath(uri, { home = process.env[BUBBLE_HOME_ENV] } = {}) {
  const base = String(home ?? '').trim().replace(/\/+$/, '');
  if (!base) return uri;
  return `${base}/${String(uri).replace(/^\/+/, '')}`;
}

/**
 * The session directory a store seam should use for this id, or `{}` for an ordinary session.
 *
 * The shape the host's seams take (`{ dir }`), so a caller spreads it and an ordinary session
 * sends exactly what it sent before.
 *
 * @param {string} id the session
 * @param {boolean} isBubble whether this id is a bubble this process spawned
 * @param {{dir?: string}} [options]
 * @returns {{dir?: string}}
 */
export function bubbleStoreOptions(id, isBubble, { dir = BUBBLE_HOME_DIR } = {}) {
  return isBubble ? { dir: bubbleSessionDir(id, { dir }) } : {};
}

/** The default the session store uses, re-exported so a reader of this module sees the pair. */
export { SESSION_DIR };
