import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The live-session registry (`docs/runtime/session-live`).
 *
 * A session folder says a conversation exists; nothing said whether a process is holding
 * it. That gap is what makes `--continue` unsafe once two monchos can run at once — two
 * processes would both find the same "newest" session and both open it. `utils/session-live.js`
 * is the missing fact, and this suite proves the three properties the rule depends on:
 *
 *  - a claim is exclusive, so two processes cannot hold one conversation;
 *  - liveness is the **pid**, so a killed process leaves a reclaimable marker rather than a
 *    session nobody can ever open again;
 *  - the claim follows the identity, so `/new` and `/sessions` do not strand a marker on
 *    the conversation the process left.
 *
 * The registry is a plain directory of JSON markers, so the suite drives the real module
 * against a scratch directory and stands in for the kernel only where it must: `kill(pid, 0)`
 * is injected, because a test cannot spawn a process and then prove it dead.
 */

const root = path.resolve(import.meta.dirname, '..');
const liveModule = path.join(root, 'utils/session-live.js');

/** A dead pid the fake kernel refuses, and a live one it accepts. */
const DEAD = 999999;

/** Stand in for the kernel: only `DEAD` does not exist. */
const fakeKill = (pid) => {
  if (Number(pid) === DEAD) {
    const error = new Error('no such process');
    error.code = 'ESRCH';
    throw error;
  }
};

/**
 * Run `fn` against a scratch workspace whose cwd is the temp dir.
 *
 * The registry resolves through the sandbox against `process.cwd()`, so the cwd has to be
 * the scratch directory for the relative default to be exercised at all.
 */
async function withScratch(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-live-'));
  const previous = process.cwd();
  process.chdir(dir);
  try {
    return await fn(dir);
  } finally {
    process.chdir(previous);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** A marker written directly, as a crashed process leaves it. */
function writeMarker(dir, id, { pid, at = '2020-01-01T00:00:00.000Z' } = {}) {
  fs.mkdirSync(path.join(dir, '.moncho/live'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.moncho/live', `${id}.json`),
    JSON.stringify({ id, pid, at }),
    'utf-8',
  );
}

const load = () => import(`${liveModule}?t=${Date.now()}`);

test('a claim is exclusive: a second process cannot take a session that is live', async () => {
  await withScratch(async (dir) => {
    const { markLive, isLive, readLive } = await load();

    const first = markLive('s1', { dir: '.moncho/live', pid: 4242, kill: fakeKill });
    assert.equal(first.ok, true, 'the first claim lands');
    assert.equal(isLive('s1', { dir: '.moncho/live', kill: fakeKill }), true);

    // The whole point: the second process is refused, and told who holds it.
    const second = markLive('s1', { dir: '.moncho/live', pid: 5555, kill: fakeKill });
    assert.equal(second.ok, false);
    assert.equal(second.code, 'ALREADY_LIVE');
    assert.equal(second.heldBy, 4242, 'the refusal names the holder');

    // And the first claim is untouched by the attempt.
    assert.equal(readLive('s1', { dir: '.moncho/live' }).pid, 4242);
    assert.ok(fs.existsSync(path.join(dir, '.moncho/live/s1.json')));
  });
});

test('liveness is the pid: a marker whose process is gone is reclaimed, not locked out', async () => {
  await withScratch(async (dir) => {
    const { markLive, readLive, activeSessions, liveSessions } = await load();

    // Exactly what `kill -9` leaves behind: a marker naming a process that no longer exists.
    writeMarker(dir, 's1', { pid: DEAD });

    const before = liveSessions({ dir: '.moncho/live', kill: fakeKill });
    assert.equal(before.length, 1, 'the marker is reported rather than hidden');
    assert.equal(before[0].live, false, 'and reported as not live');
    assert.deepEqual(activeSessions({ dir: '.moncho/live', kill: fakeKill }), [], 'nothing is active');

    // The reclaim: reading the file alone would have made this session unopenable for ever.
    const taken = markLive('s1', { dir: '.moncho/live', pid: 4242, kill: fakeKill });
    assert.equal(taken.ok, true);
    assert.equal(taken.code, 'STALE_REPLACED');
    assert.equal(readLive('s1', { dir: '.moncho/live' }).pid, 4242, 'the claim is the new process');

    // And a live holder is still refused afterwards.
    const blocked = markLive('s1', { dir: '.moncho/live', pid: 5555, kill: fakeKill });
    assert.equal(blocked.code, 'ALREADY_LIVE');
  });
});

test('activeSessions() answers "who is running", and a dead one is swept on request', async () => {
  await withScratch(async (dir) => {
    const { markLive, activeSessions, sweepStale, liveSessions } = await load();

    markLive('live-1', { dir: '.moncho/live', pid: 4242, kill: fakeKill });
    markLive('live-2', { dir: '.moncho/live', pid: 4343, kill: fakeKill });
    writeMarker(dir, 'dead-1', { pid: DEAD });

    const active = activeSessions({ dir: '.moncho/live', kill: fakeKill });
    assert.deepEqual(active.map((entry) => entry.id).sort(), ['live-1', 'live-2']);
    assert.ok(active.every((entry) => entry.live === true));

    // Sweeping is explicit: reporting a stale marker and removing it are different acts,
    // so a caller that only wants the answer never writes.
    assert.deepEqual(sweepStale({ dir: '.moncho/live', kill: fakeKill }), ['dead-1']);
    assert.deepEqual(
      liveSessions({ dir: '.moncho/live', kill: fakeKill }).map((entry) => entry.id).sort(),
      ['live-1', 'live-2'],
    );
  });
});

test('the claim follows the identity when the process changes session', async () => {
  await withScratch(async () => {
    const { markLive, moveLive, isLive } = await load();

    markLive('old', { dir: '.moncho/live', pid: 4242, kill: fakeKill });
    moveLive('old', 'new', { dir: '.moncho/live', pid: 4242, kill: fakeKill });

    // Without the move the session just left would stay marked live for as long as the
    // process runs, and could never be reopened by anybody.
    assert.equal(isLive('old', { dir: '.moncho/live', kill: fakeKill }), false, 'the old id is freed');
    assert.equal(isLive('new', { dir: '.moncho/live', kill: fakeKill }), true, 'the new one is claimed');
  });
});

test('clearLive() is idempotent, and an unreadable registry is not an error', async () => {
  await withScratch(async (dir) => {
    const { clearLive, markLive, liveSessions, activeSessions } = await load();

    markLive('s1', { dir: '.moncho/live', pid: 4242, kill: fakeKill });
    assert.equal(clearLive('s1', { dir: '.moncho/live' }), true);
    assert.equal(clearLive('s1', { dir: '.moncho/live' }), false, 'a second clear is a no-op');

    // A registry that was never created answers "nobody", rather than throwing into
    // whatever asked — the worst case is the one the module already handles.
    assert.deepEqual(liveSessions({ dir: '.moncho/live', kill: fakeKill }), []);
    assert.deepEqual(activeSessions({ dir: '.moncho/live', kill: fakeKill }), []);

    // A corrupt marker is skipped rather than taking the listing down with it.
    fs.mkdirSync(path.join(dir, '.moncho/live'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.moncho/live/broken.json'), '{not json', 'utf-8');
    const listed = liveSessions({ dir: '.moncho/live', kill: fakeKill });
    assert.deepEqual(listed.map((entry) => entry.id), ['broken']);
    assert.equal(listed[0].live, false, 'an unreadable marker is not a live session');
  });
});

test('a session id that could escape the registry is refused, never a path', async () => {
  await withScratch(async () => {
    const { markLive, livePath, isLive } = await load();

    for (const bad of ['../evil', 'a/b', 'a\\b', '', '  ']) {
      assert.equal(livePath(bad, { dir: '.moncho/live' }), null, `${JSON.stringify(bad)} has no path`);
      assert.equal(markLive(bad, { dir: '.moncho/live' }).ok, false, `${JSON.stringify(bad)} is refused`);
      assert.equal(isLive(bad, { dir: '.moncho/live', kill: fakeKill }), false);
    }
  });
});

test('pidAlive() treats EPERM as alive, so a process owned by another user is not mistaken for dead', async () => {
  const { pidAlive } = await load();

  assert.equal(pidAlive(4242, { kill: () => {} }), true, 'no throw means the process exists');
  assert.equal(pidAlive(DEAD, { kill: fakeKill }), false, 'ESRCH means it does not');
  const eperm = () => { const error = new Error('not permitted'); error.code = 'EPERM'; throw error; };
  assert.equal(pidAlive(4242, { kill: eperm }), true, 'EPERM means it exists and is not ours');
  assert.equal(pidAlive(0), false, 'a pid that could not be one is not alive');
  assert.equal(pidAlive('nonsense'), false);
  assert.equal(pidAlive(undefined), false);
});

test('the --continue path refuses while a session is live, and proceeds when none is', async () => {
  // The rule the registry exists for, read out of `main.js` as the source of truth: the
  // decision has to happen *before* the newest session is picked, or two processes could
  // both pass the check and both open the same conversation.
  const source = fs.readFileSync(path.join(root, 'main.js'), 'utf-8');
  const block = source.slice(source.indexOf("if (process.env.MONCHO_CONTINUE === '1')"));
  const decision = block.slice(0, block.indexOf('const liveMark'));

  assert.match(decision, /activeSessions\(\)/, 'the live registry is consulted');
  assert.match(decision, /running\.length > 0/, 'a live session blocks the pick');
  assert.match(decision, /listStoredSessions\(\)/, 'and the newest is only picked in the else');
  assert.ok(
    decision.indexOf('activeSessions()') < decision.indexOf('listStoredSessions()'),
    'the check precedes the pick, which is the whole ordering contract',
  );
  // The claim is taken *after* the decision, so a run that declined to open does not
  // claim the id it named.
  assert.ok(source.indexOf('const liveMark') > source.indexOf('activeSessions()'));
  assert.match(source, /process\.on\('exit', \(\) => clearLive\(sessions\.id\)\)/, 'and released on exit');
});

test('a session another process holds cannot be claimed through /sessions', async () => {
  const source = fs.readFileSync(path.join(root, 'app/commands.js'), 'utf-8');
  assert.match(source, /isLive\(picked\.id/, '/sessions asks the registry before opening');
  assert.match(source, /SESSION_LIVE/, 'and refuses with a stable code');
  assert.ok(
    source.indexOf('isLive(picked.id') < source.indexOf('sessionVerdict(picked'),
    'the claim check precedes the version gate, so a refused claim loads no chunks',
  );
});

test('the registry is cleared when a container is created or started', async () => {
  // Inside a container pids start at 1 every time, so a marker left by a killed container
  // names a pid the *next* container reuses — a stale claim that looks permanently live.
  const source = fs.readFileSync(path.join(root, 'bin/lib/container.sh'), 'utf-8');
  const runBody = source.slice(source.indexOf('run_container() {'));
  const startBody = source.slice(source.indexOf('start_container() {'));

  assert.match(runBody.slice(0, 400), /reset_live_registry/, 'a created container clears it');
  assert.match(startBody.slice(0, 400), /reset_live_registry/, 'a started one does too');

  const reset = source.slice(source.indexOf('reset_live_registry() {'));
  const body = reset.slice(0, reset.indexOf('\n}'));
  assert.match(body, /\.moncho\/live/, 'the workspace registry');
  assert.match(body, /worktrees\/\*\/\.moncho\/live/, 'and each session worktree\'s own');
});
