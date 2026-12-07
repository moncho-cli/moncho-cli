import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';

import { createBubbleRunner, BUBBLE_MAX_INFLIGHT } from '../app/bubble-runner.js';
import { BUBBLE_HOME_DIR, BUBBLE_HOME_ENV, bubbleHome } from '../utils/bubble-home.js';

/**
 * The bubble runner (`docs/protocol/nudelblase-host`).
 *
 * A moncho process holds one session, so a bubble the process does not hold is given its own
 * process: the child claims the id itself, keeps its own window and writes its own session
 * file. Isolation is then what a separate process already is, and the invariant is honoured
 * rather than weakened to get it.
 *
 * The **place** is the other half, and the reason this suite grew: a separate process is not
 * by itself a separate directory, so the child used to inherit the app repository as its cwd
 * and drop its session folder and its work product there. It is now spawned in a home of its
 * own under the untracked `agent/` tree (`utils/bubble-home.js`).
 *
 * The spawner and the directory maker are injected, so every case here is decided without
 * starting a process or touching a filesystem.
 */

/** A child stand-in that records its argv and can be made to exit. */
function fakeChild() {
  const child = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  return child;
}

/** A spawner that records every call and hands back a controllable child. */
function fakeSpawn() {
  const calls = [];
  const spawnFn = (command, args, options) => {
    const child = fakeChild();
    calls.push({ command, args, options, child });
    return child;
  };
  return { spawnFn, calls };
}

/** A directory maker that records what it was asked to create, creating nothing. */
function fakeMkdir() {
  const made = [];
  return { made, mkdirFn: (dir) => { made.push(dir); } };
}

/** A runner with both seams faked, so no process and no directory is ever real. */
function runnerWith(options = {}) {
  const { spawnFn, calls } = fakeSpawn();
  const { made, mkdirFn } = fakeMkdir();
  const runner = createBubbleRunner({ spawnFn, mkdirFn, cwd: '/workspace', ...options });
  return { runner, calls, made };
}

test('a bubble gets its own process, named by --session so the answer lands in it', () => {
  const { runner, calls } = runnerWith();

  assert.equal(runner.run('nud_abc', 'chart the revenue'), true);
  assert.equal(calls.length, 1);
  // `--session` is the whole point: without it the child would mint a timestamped id and the
  // answer would land in a conversation nobody asked about.
  assert.deepEqual(calls[0].args, [
    path.resolve('/workspace/main.js'), '--prompt', 'chart the revenue', '--session', 'nud_abc',
  ]);
  assert.equal(runner.isWorking('nud_abc'), true, 'the bubble reads as working while it runs');
});

test('the child runs in a home of its own, not in the app repository', () => {
  // The contamination this ends: the child inherited the parent's cwd, and every state path in
  // the app is cwd-relative, so a bubble's session folder and its work product landed in the
  // repository. Its cwd is its sandbox root, so one change contains all of it.
  const { runner, calls, made } = runnerWith();

  runner.run('nud_abc', 'do the thing');

  const home = path.resolve('/workspace', bubbleHome('nud_abc'));
  assert.equal(calls[0].options.cwd, home, 'the child is spawned in its own home');
  assert.match(home, new RegExp(`${BUBBLE_HOME_DIR}/nud_abc$`), 'under the untracked agent tree');
  assert.deepEqual(made, [home], 'and the home exists before the spawn, or Node refuses to start');
});

test('the home is under agent/, which is the untracked tree', () => {
  // The whole point of the location: `bin/lib/git.sh#ensure_local_excludes` excludes `/agent/`,
  // so a bubble's entire life is invisible to the user's history with no rule of its own.
  assert.equal(BUBBLE_HOME_DIR, 'agent/bubbles');
  assert.equal(bubbleHome('nud_abc'), 'agent/bubbles/nud_abc');
  // An id is a name, never a path.
  assert.throws(() => bubbleHome('../escape'), /Unsafe/);
  assert.throws(() => bubbleHome('a/b'), /Unsafe/);
});

test('the child is told where its home is, and its state paths are relative to it', () => {
  // The child needs the home for one thing the sandbox cannot give it: naming a file it
  // produced in a way the **parent** can resolve (tools/attach_asset.js). The three state paths
  // are relative, so they land inside the child's cwd — its home — rather than beside it.
  const { runner, calls } = runnerWith();

  runner.run('nud_abc', 'do the thing');
  const env = calls[0].options.env;

  assert.equal(env[BUBBLE_HOME_ENV], bubbleHome('nud_abc'));
  assert.equal(env.SESSION_DIR, 'sessions', 'the store the parent resolves for this bubble');
  assert.equal(env.LOG_FILE, 'logs/moncho.log');
  assert.equal(env.THINKING_FILE, 'thinking.md');
  assert.equal(env.MONCHO_NUDELBLASE_BUBBLE, '1', 'and it is told it serves a board');
});

test('the child does not open the endpoint port, because the parent is the one serving', () => {
  const { runner, calls } = runnerWith({ env: { MONCHO_NUDELBLASE_PORT: '32456', KEEP: 'yes' } });

  runner.run('nud_abc', 'do the thing');

  // A child that opened its own socket would fight the parent for the port the board is
  // talking to, so the name is cleared rather than passed on.
  assert.equal(calls[0].options.env.MONCHO_NUDELBLASE_PORT, '');
  assert.equal(calls[0].options.env.KEEP, 'yes', 'everything else is inherited');
});

test('a home that cannot be created is a failure, not a bubble that silently never ran', () => {
  const { spawnFn, calls } = fakeSpawn();
  const runner = createBubbleRunner({
    spawnFn,
    cwd: '/workspace',
    mkdirFn: () => { throw new Error('read-only'); },
  });

  assert.equal(runner.run('nud_abc', 'do the thing'), false);
  assert.equal(calls.length, 0, 'no process is started in a directory that is not there');
  assert.match(runner.lastError('nud_abc'), /read-only/, 'and the reason is the bubble state');
});

test('one turn at a time per bubble, so two concurrent turns never race', () => {
  const { runner, calls } = runnerWith();

  assert.equal(runner.run('nud_abc', 'first'), true);
  // Two concurrent turns on one conversation is the case `noodles.md` §16 lists as
  // unspecified, so the second is refused rather than raced.
  assert.equal(runner.run('nud_abc', 'second'), false);
  assert.equal(calls.length, 1, 'no second process was started');

  // A different bubble is a different conversation, so it is not blocked by the first.
  assert.equal(runner.run('nud_def', 'other'), true);
  assert.equal(calls.length, 2);
});

test('the pool bounds how many bubbles run at once', () => {
  const { runner, calls } = runnerWith({ maxInflight: 2 });

  assert.equal(runner.run('a', 'one'), true);
  assert.equal(runner.run('b', 'two'), true);
  assert.equal(runner.run('c', 'three'), false, 'the bound refuses the third');
  assert.equal(calls.length, 2);
  assert.deepEqual(runner.stats(), { inflight: 2, maxInflight: 2, started: 2 });
});

test('a turn that landed clears the failure, and one that did not becomes the state', () => {
  const { runner, calls } = runnerWith();

  runner.run('nud_abc', 'do the thing');
  calls[0].child.emit('exit', 1, null);
  assert.match(runner.lastError('nud_abc'), /code 1/, 'a failed turn is the bubble state');
  assert.equal(runner.isWorking('nud_abc'), false, 'and it is no longer running');

  runner.run('nud_abc', 'try again');
  calls[1].child.emit('exit', 0, null);
  assert.equal(runner.lastError('nud_abc'), null, 'a landed turn clears it');
});

test('stop() kills every bubble still running', () => {
  const { runner, calls } = runnerWith();

  runner.run('a', 'one');
  runner.run('b', 'two');
  runner.stop();

  assert.ok(calls.every((call) => call.child.killed), 'no child outlives the host');
  assert.equal(runner.isWorking('a'), false);
  assert.equal(runner.stats().inflight, 0);
});

test('the default bound is the configured one, and a broken value falls back to one', () => {
  assert.equal(BUBBLE_MAX_INFLIGHT, 3);
  assert.equal(createBubbleRunner({ spawnFn: fakeSpawn().spawnFn, maxInflight: 0 }).stats().maxInflight, 1);
  assert.equal(createBubbleRunner({ spawnFn: fakeSpawn().spawnFn, maxInflight: 'many' }).stats().maxInflight, 1);
});
