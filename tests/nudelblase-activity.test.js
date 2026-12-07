import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createNudelblaseEndpoint } from '../app/nudelblase-endpoint.js';
import { ConversationManager } from '../app/conversation-manager.js';
import { stateFromSession } from '../app/nudelblase-bridge.js';
import { createNudelblase } from '../utils/nudelblase/model.js';
import {
  ACTIVITY_KINDS, activityPath, clearActivity, formatActivity, readActivity, writeActivity,
} from '../utils/nudelblase-activity.js';

/**
 * What the agent is doing, reported as `state.detail` (`docs/protocol/nudelblase-activity`).
 *
 * `state.phase` is one bit, and it is the same bit whether the agent is thinking or running the
 * test suite. A board showing `working` for four minutes cannot tell a busy agent from a wedged
 * one. These cases prove the line that fills that in.
 */

const DIR = `agent/sessions-test-activity-${process.pid}`;
const ID = 'nud_activity';

const board = () => createNudelblase({
  id: ID,
  conversation: { messages: [{ id: 'm1', role: 'user', text: 'chart the revenue' }] },
});

test.before(() => fs.rmSync(DIR, { recursive: true, force: true }));
test.after(() => fs.rmSync(DIR, { recursive: true, force: true }));

test('formatActivity names the activity, and the vocabulary is closed', () => {
  assert.deepEqual(ACTIVITY_KINDS, ['thinking', 'tool']);
  assert.equal(formatActivity({ kind: 'thinking' }), 'thinking');
  assert.equal(formatActivity({ kind: 'tool', tools: ['grep'] }), 'running grep');
  assert.equal(formatActivity({ kind: 'tool', tools: ['read_file', 'grep'] }), 'running read_file, grep');
  // A batch longer than the row is cut, and says how much it left out.
  assert.equal(formatActivity({ kind: 'tool', tools: ['a', 'b', 'c', 'd', 'e'] }), 'running a, b, c (+2)');
  // An unknown kind is not a status, so it renders as nothing rather than as a guess.
  assert.equal(formatActivity({ kind: 'dancing' }), '');
  assert.equal(formatActivity(null), '');
});

test('the activity is written, read back, and cleared', () => {
  writeActivity(ID, { kind: 'thinking' }, { dir: DIR });
  assert.equal(readActivity(ID, { dir: DIR }).detail, 'thinking');

  writeActivity(ID, { kind: 'tool', tools: ['grep'] }, { dir: DIR });
  assert.equal(readActivity(ID, { dir: DIR }).detail, 'running grep');

  clearActivity(ID, { dir: DIR });
  assert.equal(readActivity(ID, { dir: DIR }), null, 'a cleared activity is not a state');
});

test('an activity with nothing to say clears rather than writes a stale line', () => {
  writeActivity(ID, { kind: 'thinking' }, { dir: DIR });
  writeActivity(ID, { kind: 'unknown-kind' }, { dir: DIR });
  assert.equal(readActivity(ID, { dir: DIR }), null);
});

test('the activity file lives inside the session folder, and refuses an id that could escape', () => {
  assert.equal(activityPath('abc', { dir: 'agent/sessions' }), 'agent/sessions/abc/nudelblase-activity.json');
  for (const bad of ['../escape', 'a/b', 'a\\b', '']) {
    assert.throws(() => activityPath(bad, { dir: 'agent/sessions' }), `${JSON.stringify(bad)} must be refused`);
  }
});

test('stateFromSession reports the activity as detail, and only while working', () => {
  assert.deepEqual(
    stateFromSession({ working: true, detail: 'running grep' }),
    { phase: 'working', detail: 'running grep' },
  );
  // An idle agent has nothing to report: a leftover line would describe work that already ended.
  assert.deepEqual(stateFromSession({ working: false, detail: 'running grep' }), { phase: 'idle' });
  // A failure keeps its own detail, which is the reason, not the activity.
  assert.equal(stateFromSession({ working: true, error: 'boom', detail: 'running grep' }).detail, 'boom');
});

test('the endpoint reports the activity on the poll that follows, and only while working', () => {
  writeActivity(ID, { kind: 'tool', tools: ['grep'] }, { dir: DIR });
  const endpoint = createNudelblaseEndpoint({
    loadSession: () => ({ chunks: [] }),
    inject: () => true,
    isWorking: () => true,
    readActivity: (id) => readActivity(id, { dir: DIR }),
  });

  const reply = endpoint.answerOne(board(), null);
  assert.equal(reply.status, 200);
  assert.equal(reply.body.state.phase, 'working');
  assert.equal(reply.body.state.detail, 'running grep', 'the board is told what it is doing');
  assert.ok(reply.body.state.since, 'and when that activity began');

  // Idle: the activity is not reported, because there is none to report.
  const idle = createNudelblaseEndpoint({
    loadSession: () => ({ chunks: [] }),
    isWorking: () => false,
    readActivity: (id) => readActivity(id, { dir: DIR }),
  });
  const idleReply = idle.answerOne(board(), null);
  assert.ok(!idleReply.body?.state?.detail, 'an idle bubble does not describe work that ended');
});

test('a change of activity is a change of state, so the next poll carries it', () => {
  writeActivity(ID, { kind: 'thinking' }, { dir: DIR });
  const endpoint = createNudelblaseEndpoint({
    loadSession: () => ({ chunks: [] }),
    isWorking: () => true,
    readActivity: (id) => readActivity(id, { dir: DIR }),
  });

  // The holder already knows it is `working` — but not *what* it is working on, so the
  // activity alone is news and must be sent rather than swallowed as "no change".
  const held = { ...board(), state: { phase: 'working' } };
  const reply = endpoint.answerOne(held, null);
  assert.equal(reply.status, 200);
  assert.equal(reply.body.state.detail, 'thinking');

  // And once the holder has it, the same activity is a no-op — the idempotence rule.
  const settled = { ...board(), state: { phase: 'working', detail: 'thinking' } };
  assert.equal(endpoint.answerOne(settled, null).status, 204);
});

test('the manager reports thinking before a model call and the tools before a batch', async () => {
  const seen = [];
  const manager = new ConversationManager({}, () => [], () => null, {
    log: () => {},
    onActivity: (activity) => seen.push(activity),
  });

  manager.beginModelCall();
  assert.deepEqual(seen.at(-1), { kind: 'thinking' }, 'the agent is about to think');

  await manager.handleToolCalls([
    { id: 'c1', name: 'grep', args: { intent: 'x' }, intent: 'x' },
    { id: 'c2', name: 'read_file', args: { intent: 'y' }, intent: 'y' },
  ], null, {});
  assert.deepEqual(seen.at(-1), { kind: 'tool', tools: ['grep', 'read_file'] });

  await manager.handleFinalResponse('done');
  assert.equal(seen.at(-1), null, 'the turn is over, so the status is nothing');
});

test('a terminal session reports nothing, because there is no board to tell', () => {
  const manager = new ConversationManager({}, () => [], () => null, { log: () => {} });
  assert.equal(manager.onActivity, null);
  assert.equal(manager.noteActivity({ kind: 'thinking' }), null, 'and it is not an error');
});

test('a broken activity sink never costs the user their turn', () => {
  const manager = new ConversationManager({}, () => [], () => null, {
    log: () => {},
    onActivity: () => { throw new Error('the sink blew up'); },
  });
  assert.equal(manager.noteActivity({ kind: 'thinking' }), null);
});
