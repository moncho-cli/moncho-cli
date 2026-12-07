import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { createBubbleRunner, BUBBLE_MAX_INFLIGHT } from '../app/bubble-runner.js';

/**
 * The bubble runner (`docs/protocol/nudelblase-host`).
 *
 * A moncho process holds one session, so a bubble the process does not hold is given its own
 * process: the child claims the id itself, keeps its own window and writes its own session
 * file. Isolation is then what a separate process already is, and the invariant is honoured
 * rather than weakened to get it.
 *
 * The spawner is injected, so every case here is decided without starting a process.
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

test('a bubble gets its own process, named by --session so the answer lands in it', () => {
  const { spawnFn, calls } = fakeSpawn();
  const runner = createBubbleRunner({ spawnFn, cwd: '/workspace', mainPath: '/workspace/main.js' });

  assert.equal(runner.run('nud_abc', 'chart the revenue'), true);
  assert.equal(calls.length, 1);
  // `--session` is the whole point: without it the child would mint a timestamped id and the
  // answer would land in a conversation nobody asked about.
  assert.deepEqual(calls[0].args, [
    '/workspace/main.js', '--prompt', 'chart the revenue', '--session', 'nud_abc',
  ]);
  assert.equal(runner.isWorking('nud_abc'), true, 'the bubble reads as working while it runs');
});

test('the child does not open the endpoint port, because the parent is the one serving', () => {
  const { spawnFn, calls } = fakeSpawn();
  const runner = createBubbleRunner({ spawnFn, env: { MONCHO_NUDELBLASE_PORT: '32456', KEEP: 'yes' } });

  runner.run('nud_abc', 'do the thing');

  // A child that opened its own socket would fight the parent for the port the board is
  // talking to, so the name is cleared rather than passed on.
  assert.equal(calls[0].options.env.MONCHO_NUDELBLASE_PORT, '');
  assert.equal(calls[0].options.env.KEEP, 'yes', 'everything else is inherited');
});

test('one turn at a time per bubble, so two concurrent turns never race', () => {
  const { spawnFn, calls } = fakeSpawn();
  const runner = createBubbleRunner({ spawnFn });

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
  const { spawnFn, calls } = fakeSpawn();
  const runner = createBubbleRunner({ spawnFn, maxInflight: 2 });

  assert.equal(runner.run('a', 'one'), true);
  assert.equal(runner.run('b', 'two'), true);
  assert.equal(runner.run('c', 'three'), false, 'the bound refuses the third');
  assert.equal(calls.length, 2);
  assert.deepEqual(runner.stats(), { inflight: 2, maxInflight: 2, started: 2 });
});

test('a turn that landed clears the failure, and one that did not becomes the state', () => {
  const { spawnFn, calls } = fakeSpawn();
  const runner = createBubbleRunner({ spawnFn });

  runner.run('nud_abc', 'do the thing');
  calls[0].child.emit('exit', 1, null);
  assert.match(runner.lastError('nud_abc'), /code 1/, 'a failed turn is the bubble state');
  assert.equal(runner.isWorking('nud_abc'), false, 'and it is no longer running');

  runner.run('nud_abc', 'try again');
  calls[1].child.emit('exit', 0, null);
  assert.equal(runner.lastError('nud_abc'), null, 'a landed turn clears it');
});

test('stop() kills every bubble still running', () => {
  const { spawnFn, calls } = fakeSpawn();
  const runner = createBubbleRunner({ spawnFn });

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
