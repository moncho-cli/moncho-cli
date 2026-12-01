import test from 'node:test';
import assert from 'node:assert/strict';

import {
  LOOP_REASK_INSTRUCTION,
  NEEDS_USER_MARKER,
  formatReaskPrompt,
  needsReask,
  pendingItems,
  wantsUser,
} from '../app/loop-guard.js';

/**
 * Proof for the work-mode loop guard (docs/agent/loop-guard).
 *
 * The guard's whole job is one decision made before the session returns to the user: with
 * `work:on` and unchecked items in `task.md`, re-ask the model rather than go quiet. These
 * cases pin the decision, the marker that overrides it, and the bound that keeps it from
 * looping forever.
 */

const items = (...states) => states.map(([text, done]) => ({ text, done }));

test('a pending item under the work lock forces a re-ask instead of returning to the user', () => {
  assert.equal(needsReask({
    work: true,
    items: items(['ship the thing', false]),
    reply: 'Done for now, let me know how you would like to proceed.',
    reasks: 0,
    max: 2,
  }), true);
});

test('the guard is inert when the work lock is off', () => {
  assert.equal(needsReask({
    work: false,
    items: items(['ship the thing', false]),
    reply: '',
    reasks: 0,
    max: 2,
  }), false);
});

test('a finished checklist needs no re-ask, so the session may go quiet', () => {
  assert.equal(needsReask({
    work: true,
    items: items(['done one', true], ['done two', true]),
    reply: 'All items are complete.',
    reasks: 0,
    max: 2,
  }), false);
});

test('a session with no task.md has nothing to walk, so nothing is enforced', () => {
  assert.equal(needsReask({ work: true, items: null, reply: '', reasks: 0, max: 2 }), false);
});

test('the marker is the one way a reply says it needs the user', () => {
  assert.equal(wantsUser(`I need a decision here. ${NEEDS_USER_MARKER}`), true);
  assert.equal(wantsUser(`i need a decision here. ${NEEDS_USER_MARKER.toLowerCase()}`), true);
  assert.equal(wantsUser('Let me know how you would like to proceed.'), false);
  assert.equal(wantsUser(null), false);
});

test('a reply carrying the marker is respected, so a real question is never suppressed', () => {
  assert.equal(needsReask({
    work: true,
    items: items(['ship the thing', false]),
    reply: `I need the API key before I can continue. ${NEEDS_USER_MARKER}`,
    reasks: 0,
    max: 2,
  }), false);
});

test('the re-ask is bounded, so a model that will not answer cannot loop forever', () => {
  const state = { work: true, items: items(['stuck item', false]), reply: 'still nothing' };
  assert.equal(needsReask({ ...state, reasks: 0, max: 2 }), true);
  assert.equal(needsReask({ ...state, reasks: 1, max: 2 }), true);
  assert.equal(needsReask({ ...state, reasks: 2, max: 2 }), false);
});

test('a zero bound disables the guard entirely', () => {
  assert.equal(needsReask({
    work: true,
    items: items(['ship the thing', false]),
    reply: '',
    reasks: 0,
    max: 0,
  }), false);
});

test('the re-ask prompt names the items still open, so the model is told what it left', () => {
  const prompt = formatReaskPrompt(items(['first open', false], ['already done', true], ['second open', false]));
  assert.ok(prompt.includes(LOOP_REASK_INSTRUCTION));
  assert.ok(prompt.includes('- [ ] first open'));
  assert.ok(prompt.includes('- [ ] second open'));
  assert.ok(!prompt.includes('already done'));
});

test('pendingItems keeps order and reports only what is open', () => {
  const open = pendingItems(items(['a', false], ['b', true], ['c', false]));
  assert.deepEqual(open.map((item) => item.text), ['a', 'c']);
});
