import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * **Who** a piece of work belongs to, carried per async task rather than per process
 * (`docs/context/subagents`).
 *
 * `utils/host.js` holds **one** module-level `currentSession`, and the tracking store
 * (`utils/tracking-store.js`) resolves every path through it. That is right for one
 * conversation and wrong the moment a sub-agent runs beside it: a child's `update_task`
 * would rewrite the orchestrator's own `task.md`, and two children would clobber each
 * other — the exact corruption the sub-agent feature must never cause.
 *
 * The fix is not a second global; a second global has the same problem, only now with two
 * ways to be wrong. It is to make the answer **per async task**: the orchestrator's turn
 * runs under its own owner, each child runs under its own, and a plain tool call — outside
 * any owner — falls back to the registered top-level session exactly as it did before. The
 * mechanism is Node's `AsyncLocalStorage`: it follows the async call graph, so a child's
 * tool call deep inside a `Promise.all` still sees the child, and the parent's own call
 * never sees it.
 *
 * The one rule that keeps this safe is **fail closed**. A child that cannot find its own
 * owner must be refused (`NO_SESSION`), never fall back up to the parent's pair: silently
 * writing into the orchestrator's checklist is worse than a refused call, because it is
 * invisible and it corrupts the plan the session is driving itself from. So an owner
 * carries its *own* `id`/`folder` and does not inherit the parent's; absence is a refusal.
 *
 * Pure: it holds one `AsyncLocalStorage` and answers what is current. No filesystem, no
 * clock, no screen.
 */

const storage = new AsyncLocalStorage();

/**
 * The owner of the work running right now, or `null` outside any tracked task.
 *
 * An owner is `{ id, dir, folder, subagent }`:
 *  - `id` names the session (the child's own id, never the parent's);
 *  - `dir` is the sessions directory it lives under (a test's non-default one included);
 *  - `folder` is the **resolved** folder, so a child nested under its parent does not need
 *    its id to encode the nesting (`sessionDir()` refuses a `/` in an id);
 *  - `subagent` is the marker — `{ parentId, profile }` for a child, `null` for a session
 *    a person is driving.
 *
 * @returns {{id: string, dir?: string|null, folder?: string|null, subagent?: object|null}|null}
 */
export function currentOwner() {
  return storage.getStore() || null;
}

/**
 * Run `fn` with `owner` as the current tracking context, and hand back its result.
 *
 * The owner is only in force for the synchronous and asynchronous work `fn` starts, so a
 * child's run cannot leak its owner into the orchestrator's turn. `fn` may be sync or
 * async; the store follows both.
 *
 * @param {object} owner `{ id, dir?, folder?, subagent? }`
 * @param {Function} fn the work to run under it
 */
export function runWithOwner(owner, fn) {
  return storage.run(owner || null, fn);
}

/**
 * Is this owner a sub-agent's? True when it carries the `subagent` marker.
 *
 * Answering off the marker rather than off a naming convention is what keeps "read-only as
 * a session" honest: a child is defined by what it recorded, not by where its folder sits.
 */
export function isSubAgentOwner(owner = currentOwner()) {
  return Boolean(owner && owner.subagent && typeof owner.subagent === 'object');
}

/**
 * A child owner, resolved to the folder it owns under its parent:
 * `<dir>/<parentId>/subagents/<childId>`.
 *
 * Nesting is deliberate, and it is what makes the child's record *unmistakably* a
 * sub-agent's: it lives under the conversation it belongs to, never loose among the user's
 * own sessions. The `subagent` marker on the owner (and later on the record) is the second
 * half of the same fact, so a reader does not have to know the folder convention to see it.
 *
 * @param {object} options
 * @param {string} options.parentId the orchestrator's session id
 * @param {string} options.id the child's own id (never the parent's)
 * @param {string} [options.dir] the sessions directory (a test's non-default one)
 * @param {string} [options.profile] the profile the child runs under
 * @returns {object} the owner, ready for `runWithOwner()`
 */
export function subAgentOwner({ parentId, id, dir = null, profile = null }) {
  const base = String(dir || process.env.SESSION_DIR || 'agent/sessions').replace(/\/+$/, '');
  const parent = safeName(parentId, 'parentId');
  const child = safeName(id, 'id');
  return {
    id: child,
    dir: dir ?? null,
    folder: `${base}/${parent}/subagents/${child}`,
    subagent: { parentId: parent, profile: profile ?? null },
  };
}

/**
 * The owner of a top-level session, resolved the way `utils/session-store.js` resolves one.
 *
 * Kept here so the *derivation* of a folder lives in one place for both halves: a child is
 * nested, a session sits directly under the sessions directory, and neither can name a path
 * that escapes it.
 */
export function sessionOwner({ id, dir = null, subagent = null } = {}) {
  const base = String(dir || process.env.SESSION_DIR || 'agent/sessions').replace(/\/+$/, '');
  return {
    id: safeName(id, 'id'),
    dir: dir ?? null,
    folder: `${base}/${safeName(id, 'id')}`,
    subagent: subagent ?? null,
  };
}

/** A segment that cannot escape the sessions directory. */
function safeName(value, field) {
  const name = String(value ?? '').trim();
  if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) {
    throw new Error(`Unsafe ${field} for a tracking owner: ${value}`);
  }
  return name;
}
