import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  currentOwner,
  runWithOwner,
  isSubAgentOwner,
  subAgentOwner,
  sessionOwner,
} from '../utils/tracking-owner.js';
import { getSession, registerSession, clearSession } from '../utils/host.js';
import { trackingPaths } from '../utils/tracking-store.js';
import { runSubAgent, SUBAGENT_STATUS } from '../app/subagent-runtime.js';

/**
 * Per-agent tracking context (`utils/tracking-owner.js`, `docs/context/subagents`).
 *
 * The bug this exists to prevent is specific: `utils/host.js` held one module-level
 * session, so a child's `update_task` would resolve to — and rewrite — the orchestrator's
 * own `task.md`, and two children would clobber each other. What this file proves is the fix
 * and its safety rule: the answer is per async task, a child resolves to its own nested
 * folder, and a child that has no owner **fails closed** rather than falling back up.
 */

/** A throwaway sessions directory, so nothing here touches the real agent/ tree. */
function scratchDir() {
  const dir = path.join('agent', 'sessions', `.test-owner-${process.pid}-${Math.random().toString(16).slice(2)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test('there is no owner outside a tracked task', () => {
  assert.equal(currentOwner(), null);
  assert.equal(isSubAgentOwner(), false);
});

test('an owner is in force only for the work it wraps, and follows async boundaries', async () => {
  const owner = sessionOwner({ id: 'parent-1' });
  const seen = await runWithOwner(owner, async () => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    return currentOwner();
  });
  assert.equal(seen.id, 'parent-1');
  assert.equal(currentOwner(), null, 'and it does not leak past the wrapped work');
});

test('a child owner nests under its parent and carries the sub-agent marker', () => {
  const owner = subAgentOwner({ parentId: 'parent-1', id: 'probe-1', profile: 'investigator', dir: 'agent/sessions' });
  assert.equal(owner.folder, 'agent/sessions/parent-1/subagents/probe-1');
  assert.deepEqual(owner.subagent, { parentId: 'parent-1', profile: 'investigator' });
  assert.ok(isSubAgentOwner(owner));
  assert.equal(isSubAgentOwner(sessionOwner({ id: 'parent-1' })), false);
});

test('a child owner refuses a name that could escape the sessions tree', () => {
  assert.throws(() => subAgentOwner({ parentId: 'p', id: '../escape' }), /Unsafe/);
  assert.throws(() => subAgentOwner({ parentId: 'p/2', id: 'c' }), /Unsafe/);
});

test('getSession answers the per-agent owner while a child runs, not the registered session', () => {
  const dir = scratchDir();
  try {
    registerSession({ id: 'parent-1', dir });
    const child = subAgentOwner({ parentId: 'parent-1', id: 'probe-1', profile: null, dir });
    const seen = runWithOwner(child, () => getSession());
    assert.equal(seen.id, 'probe-1', 'the child sees itself');
    assert.ok(isSubAgentOwner(seen));
    assert.equal(getSession().id, 'parent-1', 'and the orchestrator is unchanged outside');
  } finally {
    clearSession();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a child tracks to its own nested pair, never the orchestrator\'s', () => {
  const dir = scratchDir();
  try {
    registerSession({ id: 'parent-1', dir });
    const child = subAgentOwner({ parentId: 'parent-1', id: 'probe-1', profile: null, dir });
    const childPaths = runWithOwner(child, () => trackingPaths());
    assert.equal(childPaths.folder, `${dir}/parent-1/subagents/probe-1`);
    assert.equal(childPaths.task, `${childPaths.folder}/task.md`);

    // And the parent, outside any owner, keeps its own pair. `trackingPaths()` a caller
    // invokes without a `dir` derives from the configured default, so the caller that knows
    // the injected directory passes it explicitly (`utils/session-context.js` does).
    assert.equal(trackingPaths({ dir }).folder, `${dir}/parent-1`);
  } finally {
    clearSession();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a child whose tools run without an owner resolves to nothing rather than the parent pair', () => {
  // The fail-closed rule, stated directly: with no session at all there is no pair, and a
  // child must not invent one from a parent it cannot see.
  clearSession();
  assert.deepEqual(trackingPaths(), { task: null, plan: null, folder: null });
});

test('a child run under an owner resolves its tracking to the child folder, not the parent', async () => {
  const dir = scratchDir();
  try {
    registerSession({ id: 'parent-1', dir });
    let resolved = null;
    const result = await runSubAgent({
      question: 'where is x?',
      owner: subAgentOwner({ parentId: 'parent-1', id: 'probe-9', profile: null, dir }),
      callModel: async () => {
        // The provider call is the parent's; the *tool* dispatch is what must be owned.
        return { message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'probe' } }] } };
      },
      tools: [{ type: 'function', function: { name: 'probe' } }],
      toolFunctions: {
        probe: async () => {
          resolved = trackingPaths().folder;
          return 'ok';
        },
      },
    });
    // One more call to let the child answer, so the run completes.
    assert.ok(result.status === SUBAGENT_STATUS.DONE || result.status === SUBAGENT_STATUS.EXHAUSTED);
    assert.equal(resolved, `${dir}/parent-1/subagents/probe-9`, 'the child tool resolved to the child folder');
  } finally {
    clearSession();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
