import test from 'node:test';
import assert from 'node:assert/strict';

import { createSubAgentService } from '../app/subagent-service.js';
import { SUBAGENT_STATUS } from '../app/subagent-runtime.js';
import { SUBAGENT_BLOCK_STATE, createSubAgentBlocks } from '../app/subagent-block.js';

/**
 * The orchestrator's sub-agent service and its `investigate` tool
 * (`app/subagent-service.js`, `tools/investigate.js`, `docs/context/subagents`).
 *
 * The runtime suite proves one child; this one proves the *seam* the orchestrator uses —
 * the service that pins each child before it runs, settles it when it lands, bounds the
 * fan-out, and hands the tool one result per question. It is driven by a stub provider, so
 * no network is involved and a fan-out is provable without waiting.
 */

/** A stub provider that answers a scripted list, one `message` per call. */
function stubCallModel(answers) {
  const calls = [];
  return {
    calls,
    callModel: async (messages, tools, signal) => {
      calls.push({ messages, tools, signal });
      const next = answers.shift();
      if (!next) throw new Error('the child asked for more answers than the stub holds');
      return next;
    },
  };
}

const reply = (content) => ({ message: { content } });

/** The tool definitions the service filters a child's read-only set from. */
const PARENT_TOOLS = [
  { type: 'function', function: { name: 'grep' } },
  { type: 'function', function: { name: 'write_file' } },
  { type: 'function', function: { name: 'investigate' } },
  { type: 'function', function: { name: 'compact_context' } },
];

test('a spawn pins the child before it runs and settles it when it lands', async () => {
  const { callModel } = stubCallModel([reply('the answer')]);
  const seen = [];
  const service = createSubAgentService({
    callModel,
    getTools: () => PARENT_TOOLS,
    toolFunctions: { grep: async () => 'x' },
    // The paint sink is the real contract the host binds: every mutation repaints, so a
    // sink records exactly what the reader would have on screen.
    blocks: createSubAgentBlocks({ paint: (view) => seen.push(view.pinned) }),
  });

  const [result] = await service.run({ questions: ['where is x?'], name: 'q' });

  assert.equal(result.status, SUBAGENT_STATUS.DONE);
  assert.equal(result.summary, 'the answer');
  assert.equal(result.name, 'q');
  assert.ok(seen.includes(1), 'the child was pinned while it ran');
  assert.equal(service.blocks.snapshot().pinned, 0, 'and unpinned once it landed');
});

test('a fan-out bounds how many children run at once and answers in question order', async () => {
  const { callModel } = stubCallModel([
    reply('a'), reply('b'), reply('c'), reply('d'),
  ]);
  let inflight = 0;
  let peak = 0;
  const service = createSubAgentService({
    callModel: async (...args) => {
      inflight += 1;
      peak = Math.max(peak, inflight);
      try {
        return await callModel(...args);
      } finally {
        inflight -= 1;
      }
    },
    getTools: () => PARENT_TOOLS,
    pool: undefined,
  });

  const results = await service.run({ questions: ['a?', 'b?', 'c?', 'd?'], name: 'fan' });
  assert.deepEqual(results.map((r) => r.summary), ['a', 'b', 'c', 'd'], 'results in question order');
  assert.ok(peak <= 3, `at most SUBAGENT_MAX_INFLIGHT children ran at once (peak ${peak})`);
});

test('a child is never offered investigate or compact_context, and never a writer', async () => {
  const { callModel, calls } = stubCallModel([reply('done')]);
  const service = createSubAgentService({
    callModel,
    getTools: () => PARENT_TOOLS,
    toolFunctions: { grep: async () => 'x', write_file: async () => 'nope', compact_context: async () => 'nope' },
  });

  await service.run({ questions: ['q?'] });
  const advertised = calls[0].tools.map((t) => t.function.name);
  assert.ok(advertised.includes('grep'), 'a reader is offered');
  assert.ok(!advertised.includes('investigate'), 'nesting is denied');
  assert.ok(!advertised.includes('compact_context'), 'the parent window is unreachable');
  assert.ok(!advertised.includes('write_file'), 'a writer is never offered');
});

test('every question comes back with a result, even when the children fail', async () => {
  const { callModel } = stubCallModel([]);
  const service = createSubAgentService({ callModel, getTools: () => PARENT_TOOLS });

  const results = await service.run({ questions: ['one?', 'two?'], name: 'fan' });
  assert.equal(results.length, 2);
  assert.ok(results.every((r) => r.status === SUBAGENT_STATUS.FAILED), 'a child with no answer fails');
  assert.ok(results.every((r) => typeof r.summary === 'string' && r.summary !== ''), 'and still answers a summary');
});

test('unnamed children get distinct labels, and a fan-out suffixes a shared name', async () => {
  const { callModel } = stubCallModel([reply('a'), reply('b')]);
  const service = createSubAgentService({ callModel, getTools: () => PARENT_TOOLS });

  const results = await service.run({ questions: ['a?', 'b?'] });
  assert.equal(new Set(results.map((r) => r.name)).size, 2, 'two unnamed children never collide');

  const { callModel: second } = stubCallModel([reply('c'), reply('d')]);
  const serviceB = createSubAgentService({ callModel: second, getTools: () => PARENT_TOOLS });
  const named = await serviceB.run({ questions: ['c?', 'd?'], name: 'probe' });
  assert.deepEqual(named.map((r) => r.name), ['probe-1', 'probe-2']);
});

test('the service refuses to be built without a provider call', () => {
  assert.throws(() => createSubAgentService({}), /callModel/);
});

test('the blocks registry exposes the pinned view the reader is painted from', async () => {
  const { callModel } = stubCallModel([reply('answer')]);
  const painted = [];
  const service = createSubAgentService({
    callModel,
    getTools: () => PARENT_TOOLS,
    blocks: createSubAgentBlocks({ paint: (view) => painted.push(view.lines) }),
  });

  await service.run({ questions: ['q?'], profile: 'investigator', name: 'scan' });
  const flat = painted.flat();
  assert.ok(flat.some((line) => line.includes('scan') && line.includes('investigator')), 'the pinned row names the child and its profile');
  assert.equal(service.blocks.snapshot().pinned, 0, 'and clears when the child lands');
});

test('the pinned block carries the tool status marks, so a glance reads the state', async () => {
  const { callModel } = stubCallModel([reply('ok')]);
  const service = createSubAgentService({ callModel, getTools: () => PARENT_TOOLS });
  // A settled-but-painted view is not reachable through the public run path, so probe the
  // registry directly for the three shapes the reader must tell apart.
  service.blocks.register({ id: 'a', name: 'a', profile: 'investigator' });
  const running = service.blocks.snapshot().lines[0];
  assert.match(running, /^● a \[investigator\]/);
  service.blocks.settle('a', { status: SUBAGENT_BLOCK_STATE.DONE });
  assert.equal(service.blocks.snapshot().pinned, 0, 'a settled child is unpinned');
});

test('the service stats report the pool bound and the pinned count', async () => {
  const { callModel } = stubCallModel([reply('x')]);
  const service = createSubAgentService({ callModel, getTools: () => PARENT_TOOLS });
  await service.run({ questions: ['q?'] });
  const stats = service.stats();
  assert.equal(stats.pool.maxInflight, 3);
  assert.equal(stats.blocks.pinned, 0);
});
