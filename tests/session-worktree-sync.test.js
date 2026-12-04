import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  makeRepo, withWorktree, runCli, worktreePath, seedSession, markLive,
} from './support/worktree-harness.js';

/**
 * "Ready to integrate": the deterministic signal, and the sync it triggers
 * (`docs/runtime/session-worktrees`).
 *
 * A session's work sits in its worktree **uncommitted**: inside the container `.git` is
 * mounted read-only, so the agent can edit but cannot stage or commit
 * (`docs/agent/host-fence`). The host is therefore the only thing that can turn a session's
 * tree into a commit, and these cases prove the two halves of that:
 *
 *  - **the signal** — `worktree_ready()` answers "is this session finished and safe to
 *    integrate?" from two facts, the newest checklist's `status: done` and the absence of a
 *    live marker, and never from a model's opinion; and
 *  - **the sync** — `integrate_worktree()` commits the session's tree on its own branch and
 *    merges it into the main checkout, refusing a dirty checkout *before* committing anything
 *    and leaving a conflict in progress rather than throwing it away.
 *
 * The worktree lifecycle itself (create, list, remove, attach) is its own suite
 * (`tests/session-worktrees.test.js`); the harness the two share is
 * `tests/support/worktree-harness.js`.
 */

// --- the deterministic signal -------------------------------------------------

test('a session whose checklist reads done and whose process is gone is ready to integrate', () => {
  const repo = makeRepo();
  withWorktree(repo, 'create_worktree s1 >/dev/null');
  seedSession(repo, 's1', 'done');
  fs.writeFileSync(path.join(worktreePath(repo, 's1'), 'a.txt'), 'changed\n');

  const ready = withWorktree(repo, 'worktree_ready s1');
  assert.equal(ready.status, 0, `expected ready, got: ${ready.out} ${ready.err}`);
  assert.equal(ready.out, '', 'the reason is empty when it is ready');
});

test('a finished checklist that changed nothing is reported as having nothing to integrate', () => {
  const repo = makeRepo();
  withWorktree(repo, 'create_worktree s1 >/dev/null');
  seedSession(repo, 's1', 'done');

  // No edit, and the branch is still at the base: there is no work to merge, which is not a
  // failure but is not a sync either — the caller is told rather than given an empty merge.
  const ready = withWorktree(repo, 'worktree_ready s1');
  assert.notEqual(ready.status, 0, 'nothing to integrate is not ready');
  assert.match(ready.out, /nothing to integrate/);
});

test('a session still running is never ready, whatever its checklist says', () => {
  const repo = makeRepo();
  withWorktree(repo, 'create_worktree s1 >/dev/null');
  seedSession(repo, 's1', 'done');
  fs.writeFileSync(path.join(worktreePath(repo, 's1'), 'a.txt'), 'changed\n');
  // This very test process is alive, so the marker names a live pid.
  markLive(repo, 's1', process.pid);

  const ready = withWorktree(repo, 'worktree_ready s1');
  assert.notEqual(ready.status, 0, 'a running session is not ready');
  assert.match(ready.out, /still running/);
});

test('a live marker naming a dead process is a crash, not a running session', () => {
  const repo = makeRepo();
  withWorktree(repo, 'create_worktree s1 >/dev/null');
  seedSession(repo, 's1', 'done');
  fs.writeFileSync(path.join(worktreePath(repo, 's1'), 'a.txt'), 'changed\n');
  // A pid that cannot exist: the marker is the leftover of a killed session, and refusing
  // here would leave the session unclaimable for ever.
  markLive(repo, 's1', 2147483646);

  const ready = withWorktree(repo, 'worktree_ready s1');
  assert.equal(ready.status, 0, `a dead pid must not block readiness: ${ready.out} ${ready.err}`);
});

test('a checklist that is not done, and one that is missing, are each refused with a reason', () => {
  const repo = makeRepo();
  withWorktree(repo, 'create_worktree s1 >/dev/null');
  fs.writeFileSync(path.join(worktreePath(repo, 's1'), 'a.txt'), 'changed\n');

  // No session folder at all: there is no checklist to read.
  const missing = withWorktree(repo, 'worktree_ready s1');
  assert.notEqual(missing.status, 0);
  assert.match(missing.out, /no checklist/);

  seedSession(repo, 's1', 'pending');
  const unfinished = withWorktree(repo, 'worktree_ready s1');
  assert.notEqual(unfinished.status, 0);
  assert.match(unfinished.out, /not finished/);
});

test('"status: done" is read as a whole word, so a checklist that says "not done" is refused', () => {
  const repo = makeRepo();
  withWorktree(repo, 'create_worktree s1 >/dev/null');
  fs.writeFileSync(path.join(worktreePath(repo, 's1'), 'a.txt'), 'changed\n');
  const dir = seedSession(repo, 's1', 'pending');
  // The line is anchored at the start of the line and `done` is a whole word, so this is not
  // a finished checklist — the rule the format module defines, applied to the status line.
  fs.writeFileSync(path.join(dir, 'task.md'), '# Task list\n\nstatus: not done\n\n## Items\n\n- [ ] one\n');

  const ready = withWorktree(repo, 'worktree_ready s1');
  assert.notEqual(ready.status, 0, 'not done is not done');
  assert.match(ready.out, /not finished/);
});

test('the newest session of a worktree is the checklist that is read', () => {
  const repo = makeRepo();
  withWorktree(repo, 'create_worktree s1 >/dev/null');
  fs.writeFileSync(path.join(worktreePath(repo, 's1'), 'a.txt'), 'changed\n');
  // An older, unfinished session beside a newer finished one: the id sorts newest-first, so
  // the newer checklist is the one that answers for the session.
  seedSession(repo, 's1', 'pending', { id: '2026-01-01T00-00-00-000Z' });
  seedSession(repo, 's1', 'done', { id: '2026-02-01T00-00-00-000Z' });

  const ready = withWorktree(repo, 'worktree_ready s1');
  assert.equal(ready.status, 0, `the newest checklist is the one read: ${ready.out} ${ready.err}`);
});

// --- the sync the main path runs ----------------------------------------------

test('integrating a finished session commits its work and merges it into the checkout', () => {
  const repo = makeRepo();
  withWorktree(repo, 'create_worktree s1 >/dev/null');
  seedSession(repo, 's1', 'done');
  // The agent can edit but cannot commit (the read-only .git), so the work sits uncommitted
  // in the worktree and the *host* is what turns it into a commit and a merge.
  fs.writeFileSync(path.join(worktreePath(repo, 's1'), 'b.txt'), 'from the session\n');

  const sync = withWorktree(repo, 'integrate_worktree s1');
  assert.equal(sync.status, 0, `sync failed: ${sync.out} ${sync.err}`);
  assert.match(sync.out, /Committed session 's1'/);
  assert.match(sync.out, /Integrated session 's1'/);

  // The file arrived, and the merge is a merge rather than a fast-forward, so the history
  // says the work arrived as one unit.
  assert.equal(fs.readFileSync(path.join(repo, 'b.txt'), 'utf-8'), 'from the session\n');
  const log = spawnSync('git', ['log', '--oneline', '-1', '--merges'], { cwd: repo, encoding: 'utf-8' });
  assert.match(log.stdout, /Integrate moncho session s1/);
});

test('an unfinished session is refused by the sync, and --force overrides it', () => {
  const repo = makeRepo();
  withWorktree(repo, 'create_worktree s1 >/dev/null');
  seedSession(repo, 's1', 'pending');
  fs.writeFileSync(path.join(worktreePath(repo, 's1'), 'b.txt'), 'wip\n');

  const refused = withWorktree(repo, 'integrate_worktree s1');
  assert.notEqual(refused.status, 0, 'an unfinished session is refused');
  assert.match(refused.err, /not ready to integrate/);
  assert.match(refused.err, /--force/);
  assert.equal(fs.existsSync(path.join(repo, 'b.txt')), false, 'and nothing was merged');

  const forced = withWorktree(repo, 'integrate_worktree --force s1');
  assert.equal(forced.status, 0, `--force integrates anyway: ${forced.out} ${forced.err}`);
  assert.equal(fs.readFileSync(path.join(repo, 'b.txt'), 'utf-8'), 'wip\n');
});

test('a dirty checkout is refused before anything is committed, so a refusal changes nothing', () => {
  const repo = makeRepo();
  withWorktree(repo, 'create_worktree s1 >/dev/null');
  seedSession(repo, 's1', 'done');
  fs.writeFileSync(path.join(worktreePath(repo, 's1'), 'b.txt'), 'session work\n');
  // A merge into a dirty tree would mix the user's uncommitted edits with the session's
  // commit, so it is refused — and refused *before* the session is committed.
  fs.writeFileSync(path.join(repo, 'a.txt'), 'user edit\n');

  const sync = withWorktree(repo, 'integrate_worktree s1');
  assert.notEqual(sync.status, 0, 'a dirty checkout is refused');
  assert.match(sync.err, /uncommitted changes/);

  // The session's own branch was not committed to either: a refusal that had committed
  // first would leave a commit behind for a sync the user was told did not happen.
  const branch = spawnSync('git', ['log', '--oneline', 'moncho/s1'], { cwd: repo, encoding: 'utf-8' });
  assert.equal(branch.stdout.trim().split('\n').length, 1, 'the branch still holds only the base commit');
});

test('a session that already committed by hand is merged without an empty commit', () => {
  const repo = makeRepo();
  withWorktree(repo, 'create_worktree s1 >/dev/null');
  seedSession(repo, 's1', 'done');
  const wt = worktreePath(repo, 's1');
  fs.writeFileSync(path.join(wt, 'b.txt'), 'hand committed\n');
  // The human committed inside the worktree themselves (they have a writable .git); the
  // sync must not add a second, empty commit on top of it.
  spawnSync('git', ['add', '-A'], { cwd: wt });
  spawnSync('git', ['commit', '-qm', 'human commit'], { cwd: wt });

  const sync = withWorktree(repo, 'integrate_worktree s1');
  assert.equal(sync.status, 0, `sync failed: ${sync.out} ${sync.err}`);
  assert.doesNotMatch(sync.out, /Committed session/, 'no empty commit was made');
  assert.equal(fs.readFileSync(path.join(repo, 'b.txt'), 'utf-8'), 'hand committed\n');
});

// --- the subcommands that expose the signal -----------------------------------

test('session status names the readiness of every session, using the same rule the sync enforces', () => {
  const repo = makeRepo();
  withWorktree(repo, 'create_worktree ready-one >/dev/null');
  withWorktree(repo, 'create_worktree wip-one >/dev/null');
  seedSession(repo, 'ready-one', 'done');
  fs.writeFileSync(path.join(worktreePath(repo, 'ready-one'), 'b.txt'), 'done work\n');
  seedSession(repo, 'wip-one', 'pending');

  const result = runCli(['session', 'status'], repo);
  assert.equal(result.status, 0, `status failed: ${result.err}`);
  assert.match(result.out, /ready-one\s+ready to integrate/);
  assert.match(result.out, /wip-one\s+not ready/);
  // The report names the way to act on it, and the reason the other one cannot be.
  assert.match(result.out, /session sync ready-one/);
  assert.match(result.out, /not finished/);
});

test('session status says so when a workspace has no sessions at all', () => {
  const repo = makeRepo();
  const result = runCli(['session', 'status'], repo);
  assert.equal(result.status, 0, `status failed: ${result.err}`);
  assert.match(result.out, /No sessions for this workspace yet/);
});

test('session sync merges a finished session through the real entry point', () => {
  const repo = makeRepo();
  withWorktree(repo, 'create_worktree s1 >/dev/null');
  seedSession(repo, 's1', 'done');
  fs.writeFileSync(path.join(worktreePath(repo, 's1'), 'b.txt'), 'synced\n');

  const result = runCli(['session', 'sync', 's1'], repo);
  assert.equal(result.status, 0, `sync failed: ${result.out} ${result.err}`);
  assert.equal(fs.readFileSync(path.join(repo, 'b.txt'), 'utf-8'), 'synced\n');
  // The sync is the host's job: it is a git operation in the checkout, so no container is
  // created, started or joined. (`docker info` is the reachability probe every command that
  // may need docker runs first, so only the container verbs are asserted absent.)
  for (const verb of ['run', 'start', 'exec', 'stop']) {
    assert.doesNotMatch(result.dockerLog, new RegExp(`^${verb}\\b`, 'm'), `no 'docker ${verb}' was needed`);
  }
});

test('session sync refuses an unfinished session without --force, naming the override', () => {
  const repo = makeRepo();
  withWorktree(repo, 'create_worktree s1 >/dev/null');
  seedSession(repo, 's1', 'pending');
  fs.writeFileSync(path.join(worktreePath(repo, 's1'), 'b.txt'), 'wip\n');

  const result = runCli(['session', 'sync', 's1'], repo);
  assert.notEqual(result.status, 0, 'the sync refuses');
  assert.match(result.err, /not ready to integrate/);
  assert.equal(fs.existsSync(path.join(repo, 'b.txt')), false, 'nothing was merged');
});
