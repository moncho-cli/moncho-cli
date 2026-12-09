import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { root, makeRepo, withWorktree, runCli, worktreePath } from './support/worktree-harness.js';

/**
 * Parallel sessions, one worktree each (docs/runtime/session-worktrees).
 *
 * Two monchos could not run in one workspace: `bin/lib/common.sh#resolve_workspace` derives
 * the container name, the image and the state volume from `$PWD` alone, and
 * `bin/lib/container.sh#run_container` refuses to start while that container is up. The
 * agent itself has no lock — sessions are already isolated per folder
 * (`agent/sessions/<id>/`) — so the *checkout* is what had to multiply, not the container.
 *
 * The answer is a git worktree per session: `moncho-cli session <name>` creates
 * `.moncho/worktrees/<name>` on branch `moncho/<name>` and runs a second agent into the
 * container that is already up, with its cwd set there. Every state path the agent uses is
 * relative and resolved against `process.cwd()` (`utils/path-safety.js`), so each process's
 * state lands inside its own worktree and two sessions cannot collide.
 *
 * Everything here drives the real thing: the libraries are sourced and called, and the
 * subcommand is reached through the real `bin/moncho-cli` with a stub `docker` on PATH.
 * Nothing is a copy of the logic.
 *
 * The "ready to integrate" signal and the sync it triggers are their own suite
 * (`tests/session-worktree-sync.test.js`); the harness the two share is
 * `tests/support/worktree-harness.js`.
 */

// --- creating a session worktree --------------------------------------------

test('a session gets a worktree of its own on its own branch', () => {
  const repo = makeRepo();
  const result = withWorktree(repo, 'create_worktree s1');

  assert.equal(result.status, 0, result.err);
  // The path is the *return value*, so it is the only thing on stdout — the prose went to
  // stderr (`note`). A `log` here would have been captured as part of the path.
  assert.equal(result.out, worktreePath(repo, 's1'), 'the path is the whole of stdout');
  assert.match(result.err, /Created session 's1'/, 'the prose still reaches the terminal');
  assert.ok(fs.existsSync(path.join(worktreePath(repo, 's1'), 'a.txt')), 'the tree is checked out');

  // `cwd` alone, never `-C repo`: `-C` would read the *main* checkout's HEAD, which is the
  // default branch, and the worktree's own branch would never be observed.
  const branch = spawnSync('git', ['branch', '--show-current'], {
    cwd: worktreePath(repo, 's1'), encoding: 'utf-8',
  });
  assert.equal(branch.stdout.trim(), 'moncho/s1', 'the session is on moncho/<name>');
});

test('the .git pointer is relative, so the worktree survives the container path', () => {
  // The container sees the workspace at /app while git wrote the pointer for the host's
  // path, so an absolute pointer would resolve to a directory that does not exist there and
  // every git command in the worktree would fail. `--relative-paths` is what prevents that.
  const repo = makeRepo();
  withWorktree(repo, 'create_worktree s1 >/dev/null');

  const pointer = fs.readFileSync(path.join(worktreePath(repo, 's1'), '.git'), 'utf-8').trim();
  assert.match(pointer, /^gitdir: /, 'a worktree .git is a file naming its gitdir');
  assert.ok(!pointer.includes(repo), `the pointer must not name the host path: ${pointer}`);
  assert.ok(pointer.includes('../../.git/worktrees/s1'), `expected a relative pointer: ${pointer}`);
});

test('rejoining a session reuses its worktree rather than recreating it', () => {
  // The second `moncho-cli session <name>` is how a user returns to the session they
  // started, so it must not throw away what that session has already done.
  const repo = makeRepo();
  const first = withWorktree(repo, 'create_worktree s1');
  fs.writeFileSync(path.join(worktreePath(repo, 's1'), 'work.txt'), 'in progress\n');

  const again = withWorktree(repo, 'create_worktree s1');
  assert.equal(again.status, 0, again.err);
  assert.equal(again.out, first.out, 'the same path comes back');
  assert.match(again.err, /Reusing/, 'it says it reused rather than created');
  assert.ok(
    fs.existsSync(path.join(worktreePath(repo, 's1'), 'work.txt')),
    'the session\'s work survived the rejoin'
  );
});

// --- refusing what it cannot do safely --------------------------------------

test('a session name that could escape the worktree directory is refused', () => {
  const repo = makeRepo();
  for (const name of ['../escape', 'a/b', '..', '.hidden', '-flag', '']) {
    const result = withWorktree(repo, `create_worktree ${JSON.stringify(name)}`);
    assert.notEqual(result.status, 0, `${JSON.stringify(name)} must be refused`);
    assert.match(result.err, /DIE/, 'the refusal is a die, not a crash');
  }
  assert.ok(!fs.existsSync(path.join(repo, '.moncho', 'escape')), 'nothing escaped');
});

test('a workspace that is not a repository is refused, naming the reason', () => {
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-norepo-'));
  const result = withWorktree(bare, 'create_worktree s1');
  assert.notEqual(result.status, 0);
  assert.match(result.err, /no git repository/, 'it says what is missing');
});

test('git too old for --relative-paths is refused rather than half-done', () => {
  // The runner must not create a worktree whose pointer cannot survive /app.
  const repo = makeRepo();
  const result = withWorktree(repo, [
    'worktree_git_supports_relative() { return 1; }',
    'create_worktree s1',
  ].join('\n'));
  assert.notEqual(result.status, 0);
  assert.match(result.err, /too old/, 'it names the version requirement');
  assert.ok(!fs.existsSync(worktreePath(repo, 's1')), 'no worktree was created');
});

test('a name whose branch already exists is refused rather than overwritten', () => {
  const repo = makeRepo();
  spawnSync('git', ['-C', repo, 'branch', 'moncho/s1'], { encoding: 'utf-8' });
  const result = withWorktree(repo, 'create_worktree s1');
  assert.notEqual(result.status, 0);
  assert.match(result.err, /branch 'moncho\/s1' already exists/, 'it names the branch');
});

// --- listing and removing ----------------------------------------------------

test('the sessions of a workspace are listed, and only its own', () => {
  const repo = makeRepo();
  withWorktree(repo, 'create_worktree alpha >/dev/null; create_worktree beta >/dev/null');
  // A plain branch with no worktree is not a session.
  spawnSync('git', ['-C', repo, 'branch', 'moncho/gamma'], { encoding: 'utf-8' });

  const listed = withWorktree(repo, 'list_worktrees');
  assert.deepEqual(listed.out.split('\n').filter(Boolean), ['alpha', 'beta']);
});

test('removing a session keeps its branch, because that is where the work is', () => {
  const repo = makeRepo();
  withWorktree(repo, 'create_worktree s1 >/dev/null');
  const result = withWorktree(repo, 'remove_worktree s1');

  assert.equal(result.status, 0, result.err);
  assert.match(result.out, /branch moncho\/s1 is kept/, 'it says the branch stayed');
  assert.ok(!fs.existsSync(worktreePath(repo, 's1')), 'the directory is gone');
  const kept = spawnSync('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/moncho/s1']);
  assert.equal(kept.status, 0, 'the branch still exists');
});

test('removing with --delete-branch refuses a branch holding unmerged commits', () => {
  // Discarding work must be deliberate, so an unmerged branch needs --force as well.
  const repo = makeRepo();
  withWorktree(repo, 'create_worktree s1 >/dev/null');
  const wt = worktreePath(repo, 's1');
  fs.writeFileSync(path.join(wt, 'a.txt'), 'changed\n');
  spawnSync('git', ['-C', wt, 'add', 'a.txt'], { encoding: 'utf-8' });
  spawnSync('git', ['-C', wt, 'commit', '-qm', 'session work'], { encoding: 'utf-8' });

  const refused = withWorktree(repo, 'remove_worktree --delete-branch s1');
  assert.notEqual(refused.status, 0, 'an unmerged branch is not dropped silently');
  assert.match(refused.err, /not merged/, 'it says why');

  const forced = withWorktree(repo, 'remove_worktree --delete-branch --force s1');
  assert.equal(forced.status, 0, forced.err);
  const gone = spawnSync('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/moncho/s1']);
  assert.notEqual(gone.status, 0, 'the branch is gone once forced');
});

test('removing a session that does not exist warns instead of failing', () => {
  const repo = makeRepo();
  const result = withWorktree(repo, 'remove_worktree ghost');
  assert.equal(result.status, 0, 'an idempotent cleanup is not an error');
  assert.match(result.out, /no worktree for session 'ghost'/);
});

// --- the worktree inherits moncho's exclusions -------------------------------

test('a session worktree hides moncho files from git, not just in the root checkout', () => {
  // A worktree is a working tree of its own with its own top level, and it reads the one
  // shared exclude file. Patterns matched relative to the *repository root* (`/${rel}/agent/`)
  // match nothing inside a session, so the agent's state would show as untracked in every
  // parallel session. The top-level-anchored patterns are what cover this.
  const repo = makeRepo();
  withWorktree(repo, 'ensure_local_excludes; create_worktree s1 >/dev/null');
  const wt = worktreePath(repo, 's1');
  fs.mkdirSync(path.join(wt, 'agent', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'agent', 'thinking.md'), 'reasoning\n');

  const status = spawnSync('git', ['-C', wt, 'status', '--porcelain'], { encoding: 'utf-8' });
  assert.equal(status.stdout.trim(), '', `the session tree must look clean: ${status.stdout}`);
  assert.equal(status.status, 0, 'git status ran in the worktree');
});

// --- the subcommand, through the real entry point ----------------------------

test('session list names the sessions of this workspace', () => {
  const repo = makeRepo();
  withWorktree(repo, 'create_worktree s1 >/dev/null');

  const result = runCli(['session', 'list'], repo);
  assert.equal(result.status, 0, result.err);
  assert.match(result.out, /s1/, 'the session is named');
  assert.match(result.out, /moncho\/s1/, 'and so is its branch');
});

test('session list says so when there are none', () => {
  const result = runCli(['session', 'list'], makeRepo());
  assert.equal(result.status, 0, result.err);
  assert.match(result.out, /No sessions/, 'it explains rather than printing nothing');
});

test('a bare session is a usage error rather than a guess', () => {
  // A name is what makes the worktree and the branch, so there is nothing to invent.
  const result = runCli(['session'], makeRepo());
  assert.notEqual(result.status, 0);
  assert.match(result.err, /needs a name/, 'it asks for the one thing it needs');
  assert.match(result.err, /session list/, 'and names the way to see what exists');
});

test('session attaches a second agent into the running container, at the worktree', () => {
  // The whole mechanism: one container, several agent processes. The cwd is the
  // load-bearing part — every state path is relative and resolved against it.
  const repo = makeRepo();
  const result = runCli(['session', 's1'], repo);

  assert.equal(result.status, 0, result.err);
  const exec = result.dockerLog.split('\n').find((line) => line.startsWith('exec '));
  assert.ok(exec, `docker exec was called: ${result.dockerLog}`);
  assert.match(exec, /-w \/app\/\.moncho\/worktrees\/s1/, 'the cwd is the session worktree');
  assert.match(exec, /-e MONCHO_BRANCH=moncho\/s1/, 'the branch travels to the agent');
  assert.match(
    exec,
    new RegExp(`-e MONCHO_ORIGIN_PATH=${repo.replace(/[/.]/g, '\\$&')}`),
    'the host worktree path travels, so the window names the checkout rather than /app',
  );
  assert.match(exec, /node \/opt\/moncho-cli\/main\.js/, 'the entrypoint is named explicitly');
  assert.ok(fs.existsSync(worktreePath(repo, 's1')), 'the worktree was created on the host');
});

test('session attaches without a new container, which is what makes it parallel', () => {
  // A second `docker run` would collide on the name `$PWD` derives; `exec` joins the
  // container that is already up, so there is no name to invent and no volume to add.
  const repo = makeRepo();
  const result = runCli(['session', 's1'], repo);
  assert.equal(result.status, 0, result.err);
  assert.doesNotMatch(result.dockerLog, /^run /m, 'no second container is created');
  assert.match(result.dockerLog, /^exec /m, 'the existing container is joined');
});

test('session refuses when no container is running, naming the way to start one', () => {
  const result = runCli(['session', 's1'], makeRepo(), { running: false });
  assert.notEqual(result.status, 0);
  assert.match(result.err, /no container is running/, 'it says what is missing');
  assert.match(result.err, /moncho-cli start/, 'and how to fix it');
});

test('session remove cleans up a worktree and keeps its branch', () => {
  const repo = makeRepo();
  withWorktree(repo, 'create_worktree s1 >/dev/null');
  const result = runCli(['session', 'remove', 's1'], repo);

  assert.equal(result.status, 0, result.err);
  assert.ok(!fs.existsSync(worktreePath(repo, 's1')), 'the worktree is gone');
  const kept = spawnSync('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/moncho/s1']);
  assert.equal(kept.status, 0, 'the branch is kept');
});

test('session is a command moncho-cli owns, never a companion lookup', () => {
  // The seam (`bin/lib/subcommand.sh`) must not hand `session` to `moncho-session`.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-comp-'));
  fs.writeFileSync(path.join(dir, 'moncho-session'), '#!/bin/sh\necho WRONG: companion ran\n', { mode: 0o755 });
  const repo = makeRepo();
  const result = runCli(['session', 'list'], repo);
  assert.doesNotMatch(result.out, /WRONG/, 'the companion did not run');
});

test('the agent flags still reach the agent through session', () => {
  // `session` carries this program's positional words; the agent's grammar (`--exec`,
  // `--turns`, `--mode`, `--prompt`) is passed through untouched, after the entrypoint.
  const repo = makeRepo();
  const result = runCli(['session', 's1', '--turns', '3'], repo);
  assert.equal(result.status, 0, result.err);
  const exec = result.dockerLog.split('\n').find((line) => line.startsWith('exec '));
  assert.match(exec, /node \/opt\/moncho-cli\/main\.js --turns 3$/, `the agent got its argv: ${exec}`);
});

// --- what the agent is told --------------------------------------------------

test('the session context block names the branch a session is working on', async () => {
  // The model cannot infer the branch from a path, and a session that did not know another
  // agent may be editing the same repository would treat this tree as the only one.
  const { formatSessionBlock } = await import('../utils/session-context.js');
  const block = formatSessionBlock({
    id: '2026-01-01T00-00-00-000Z',
    folder: 'agent/sessions/2026-01-01T00-00-00-000Z',
    task: 'agent/sessions/2026-01-01T00-00-00-000Z/task.md',
    plan: 'agent/sessions/2026-01-01T00-00-00-000Z/implementation_plan.md',
    branch: 'moncho/s1',
    worktree: '/app/.moncho/worktrees/s1',
  });

  assert.match(block, /branch moncho\/s1/, 'the branch is stated');
  assert.match(block, /\/app\/\.moncho\/worktrees\/s1/, 'and the worktree it is in');
  assert.match(block, /may be editing this repository at the same time/, 'the concurrency is stated');
});

test('an ordinary session block is unchanged by the worktree support', async () => {
  // The block is constant for a session so a provider prompt cache keeps hitting, so a
  // session with no worktree must be byte-identical to what it always was. The runner now
  // reports the branch for an ordinary run too (the window title names it), so a branch with
  // no worktree must still say nothing: "not on the main checkout" would be a lie there.
  const { formatSessionBlock } = await import('../utils/session-context.js');
  const facts = {
    id: '2026-01-01T00-00-00-000Z',
    folder: 'agent/sessions/2026-01-01T00-00-00-000Z',
    task: 'agent/sessions/2026-01-01T00-00-00-000Z/task.md',
    plan: 'agent/sessions/2026-01-01T00-00-00-000Z/implementation_plan.md',
  };
  const withNulls = formatSessionBlock({ ...facts, branch: null, worktree: null });
  const without = formatSessionBlock(facts);
  assert.equal(withNulls, without, 'no worktree means no extra line');
  assert.doesNotMatch(without, /branch/, 'nothing about branches appears');
  assert.equal(
    formatSessionBlock({ ...facts, branch: 'main' }),
    without,
    'a branch with no worktree is still the ordinary block',
  );
});

test('the worktree and branch are read from the environment the runner sets', async () => {
  const { sessionWorktree, sessionOriginPath, WORKTREE_ENV, BRANCH_ENV, ORIGIN_PATH_ENV } = await import('../utils/session-version.js');
  assert.equal(WORKTREE_ENV, 'MONCHO_WORKTREE');
  assert.equal(BRANCH_ENV, 'MONCHO_BRANCH');
  assert.equal(ORIGIN_PATH_ENV, 'MONCHO_ORIGIN_PATH');

  const set = sessionWorktree({ [WORKTREE_ENV]: '/app/.moncho/worktrees/s1', [BRANCH_ENV]: 'moncho/s1' });
  assert.deepEqual(set, { worktree: '/app/.moncho/worktrees/s1', branch: 'moncho/s1' });

  // An empty `-e` (a value the runner could not resolve) is "no worktree", not a name of "".
  assert.deepEqual(sessionWorktree({ [WORKTREE_ENV]: '  ', [BRANCH_ENV]: '' }), { worktree: null, branch: null });
  assert.deepEqual(sessionWorktree({}), { worktree: null, branch: null });

  // The host path is read the same way, so a bare `-e` falls back to the cwd.
  assert.equal(sessionOriginPath({ [ORIGIN_PATH_ENV]: '/home/me/repo' }), '/home/me/repo');
  assert.equal(sessionOriginPath({ [ORIGIN_PATH_ENV]: '   ' }), null);
  assert.equal(sessionOriginPath({}), null);
});

// --- the container mount is untouched ---------------------------------------

test('the container still shadows .git read-only, which a session worktree does not need changed', () => {
  // A worktree shares this one .git, and a commit would need it writable — but the agent
  // never commits, so the read-only shadow (the fence's boundary, docs/agent/host-fence)
  // stays exactly as it is. Every read the agent performs works through it.
  const source = fs.readFileSync(path.join(root, 'bin/lib/container.sh'), 'utf-8');
  assert.match(source, /-v "\$WORKSPACE\/\.git:\/app\/\.git:ro"/, '.git is still mounted read-only');
  assert.match(source, /GIT_OPTIONAL_LOCKS=0/, 'and git still skips its optional index lock');
});

test('a session worktree does every read the agent needs under a read-only .git', () => {
  // The measurement behind the line above: with the whole .git tree unwritable, the
  // operations the agent actually performs still succeed, and only add/commit fail.
  const repo = makeRepo();
  withWorktree(repo, 'create_worktree s1 >/dev/null');
  const wt = worktreePath(repo, 's1');
  fs.writeFileSync(path.join(wt, 'a.txt'), 'two\n');

  const gd = path.join(repo, '.git');
  const locked = [];
  const lockTree = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name);
      locked.push([target, fs.statSync(target).mode]);
      if (entry.isDirectory()) lockTree(target);
      fs.chmodSync(target, entry.isDirectory() ? 0o555 : 0o444);
    }
  };
  lockTree(gd);
  locked.push([gd, fs.statSync(gd).mode]);
  fs.chmodSync(gd, 0o555);

  const g = (...args) => spawnSync('git', args, {
    cwd: wt, encoding: 'utf-8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });

  try {
    for (const args of [['status', '--porcelain'], ['diff'], ['log', '--oneline', '-1'],
      ['rev-parse', 'HEAD'], ['branch', '--show-current'], ['ls-files']]) {
      const result = g(...args);
      assert.equal(result.status, 0, `git ${args.join(' ')} must work: ${result.stderr}`);
    }
    assert.equal(g('branch', '--show-current').stdout.trim(), 'moncho/s1');
    // The boundary the fence wants: staging is refused, so the agent cannot commit.
    assert.notEqual(g('add', 'a.txt').status, 0, 'staging is refused');
  } finally {
    for (const [target, mode] of locked) fs.chmodSync(target, mode);
  }
});
