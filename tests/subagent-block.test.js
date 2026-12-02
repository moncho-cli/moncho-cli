import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SUBAGENT_BLOCK_MAX_MESSAGE,
  SUBAGENT_BLOCK_STATE,
  boundMessage,
  createSubAgentBlocks,
  formatSubAgentBlock,
  isTerminalStatus,
  subAgentBlockLine,
} from '../app/subagent-block.js';
import { ContextWindow } from '../app/context-window.js';

test('boundMessage flattens a process message to one bounded line', () => {
  assert.equal(boundMessage('  running\n  tools  '), 'running tools');
  assert.equal(boundMessage(''), '');
  const long = 'x'.repeat(SUBAGENT_BLOCK_MAX_MESSAGE + 50);
  const bounded = boundMessage(long);
  assert.equal(bounded.length, SUBAGENT_BLOCK_MAX_MESSAGE + 1, 'the ellipsis is the extra cell');
  assert.ok(bounded.endsWith('…'));
});

test('isTerminalStatus tells a finished child from a working one', () => {
  assert.equal(isTerminalStatus(SUBAGENT_BLOCK_STATE.RUNNING), false);
  assert.equal(isTerminalStatus(SUBAGENT_BLOCK_STATE.DONE), true);
  assert.equal(isTerminalStatus(SUBAGENT_BLOCK_STATE.FAILED), true);
  assert.equal(isTerminalStatus(SUBAGENT_BLOCK_STATE.CANCELLED), true);
  assert.equal(isTerminalStatus('something-else'), false);
});

test('subAgentBlockLine leads with the status mark and carries the profile', () => {
  const line = subAgentBlockLine({ name: 'reader', profile: 'investigator', status: 'running', message: 'grepping' });
  assert.match(line, /^● reader \[investigator\] — grepping$/);
  assert.match(subAgentBlockLine({ name: 'reader', status: 'done', message: 'found it' }), /^✔ /);
  assert.match(subAgentBlockLine({ name: 'reader', status: 'failed' }), /^✖ /);
  assert.equal(subAgentBlockLine({}), '', 'no label means no row');
  assert.equal(subAgentBlockLine(null), '');
});

test('formatSubAgentBlock is the tracking-style block shape', () => {
  const block = formatSubAgentBlock({ name: 'reader', profile: 'verifier', status: 'running', calls: 3 });
  assert.equal(block.header, '[Sub-agent] reader · verifier — running · 3 call(s)');
  assert.equal(block.collapsed, false);
  assert.ok(block.bodyColor, 'the block asks for a colour the sink wraps the body in');
});

test('register pins a child immediately, and update keeps only the latest message', () => {
  const paints = [];
  const blocks = createSubAgentBlocks({ paint: (view) => paints.push(view) });

  blocks.register({ id: 'a1', name: 'reader', profile: 'investigator' });
  assert.equal(blocks.snapshot().pinned, 1, 'a registered child is pinned at once');

  blocks.update('a1', 'grepping');
  blocks.update('a1', 'reading utils/host.js');
  const [agent] = blocks.snapshot().agents;
  assert.equal(agent.message, 'reading utils/host.js', 'the newest message replaces the last');
  assert.equal(blocks.snapshot().lines.length, 1, 'one child is one row, not a history');
  assert.ok(paints.length >= 3, 'every mutation paints the pinned region');
});

test('an unknown progress report is ignored rather than pinning a phantom', () => {
  const blocks = createSubAgentBlocks();
  assert.equal(blocks.update('ghost', 'hello'), null);
  assert.equal(blocks.snapshot().pinned, 0);
});

test('settle clears the pin, so a finished child is no longer pinned', () => {
  const paints = [];
  const blocks = createSubAgentBlocks({ paint: (view) => paints.push(view) });
  blocks.register({ id: 'a1', name: 'reader' });
  assert.equal(blocks.snapshot().pinned, 1);

  const settled = blocks.settle('a1', { status: SUBAGENT_BLOCK_STATE.DONE, message: 'found it' });
  assert.equal(settled.status, 'done');
  assert.equal(blocks.snapshot().pinned, 0, 'a child with a final response is not pinned');
  assert.equal(blocks.list().length, 1, 'it is still listed, as a settled entry');
  assert.equal(paints.at(-1).pinned, 0, 'the settlement painted the cleared view');
});

test('a settled child ignores later progress, so it cannot be re-pinned', () => {
  const blocks = createSubAgentBlocks();
  blocks.register({ id: 'a1', name: 'reader' });
  blocks.settle('a1', { status: 'done' });
  const after = blocks.update('a1', 'still talking');
  assert.equal(after.status, 'done');
  assert.equal(blocks.snapshot().pinned, 0);
});

test('several children stay pinned in the order they started', () => {
  const blocks = createSubAgentBlocks();
  blocks.register({ id: 'b', name: 'second' });
  blocks.register({ id: 'a', name: 'first' });
  assert.deepEqual(blocks.snapshot().agents.map((agent) => agent.name), ['second', 'first']);
});

test('remove and clear tear the registry down, and a settled-only clear paints nothing', () => {
  const paints = [];
  const blocks = createSubAgentBlocks({ paint: (view) => paints.push(view) });
  blocks.register({ id: 'a1', name: 'reader' });
  blocks.register({ id: 'a2', name: 'verifier' });

  assert.equal(blocks.remove('a1'), true);
  assert.equal(blocks.remove('a1'), false, 'removing twice is not a change');
  assert.equal(blocks.clear(), true);
  assert.equal(blocks.snapshot().pinned, 0);

  const quiet = createSubAgentBlocks({ paint: () => paints.push('x') });
  assert.equal(quiet.clear(), false, 'clearing an empty registry is not a change');
});

test('a broken paint sink never costs the registry its state', () => {
  const blocks = createSubAgentBlocks({ paint: () => { throw new Error('no screen'); } });
  assert.doesNotThrow(() => blocks.register({ id: 'a1', name: 'reader' }));
  assert.equal(blocks.snapshot().pinned, 1, 'the state landed even though the paint threw');
});

test('the pinned block is host state: it never appears in a window request', () => {
  const blocks = createSubAgentBlocks();
  blocks.register({ id: 'a1', name: 'reader' });
  blocks.update('a1', 'grepping the tree');

  const window = new ContextWindow({ tools: () => [] });
  window.add({ role: 'user', content: 'the parent prompt' });

  const sent = JSON.stringify(window.request());
  assert.equal(sent.includes('reader'), false, 'the pinned row is never sent to the provider');
  assert.equal(sent.includes('grepping the tree'), false);
  assert.equal(window.chunks.length, 1, 'and it added no chunk to the parent window');
});
