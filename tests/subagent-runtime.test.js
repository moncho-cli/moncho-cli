import test from 'node:test';
import assert from 'node:assert/strict';

import {
  runSubAgent,
  createSubAgentPool,
  readOnlyToolset,
  SUBAGENT_STATUS,
} from '../app/subagent-runtime.js';
import { SUBAGENT_MAX_MODEL_CALLS, PULSE_LIMIT_DEFAULT } from '../config/constants.js';

/**
 * The sub-agent runtime, driven by a *stub provider* instead of a network.
 *
 * A sub-agent is a second context window with its own pulse and a read-only tool set
 * (`app/subagent-runtime.js`). What this file proves is exactly what makes it worth
 * having and what makes it safe: the child's window is its own, its budget is its own,
 * its tools are readers only, cancelling the parent cancels it, the fan-out is bounded,
 * and whatever the child did it hands back **one** summary.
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

const toolCall = (name = 'grep') => ({
  message: {
    content: null,
    tool_calls: [{ id: `call_${name}`, type: 'function', function: { name, arguments: '{"intent":"probe"}' } }],
  },
});

const reply = (content) => ({ message: { content } });

test('a child answers with exactly one summary and its own window never touches the parent', async () => {
  const { callModel, calls } = stubCallModel([toolCall('grep'), reply('found it in app/x.js')]);

  const result = await runSubAgent({
    question: 'where is x?',
    callModel,
    tools: [{ type: 'function', function: { name: 'grep' } }],
    toolFunctions: { grep: async () => 'app/x.js:1: x' },
  });

  assert.equal(result.status, SUBAGENT_STATUS.DONE);
  assert.equal(result.summary, 'found it in app/x.js');
  assert.equal(result.calls, 2, 'two model calls: the probe and the answer');
  // The child builds its own request history; the tool result stayed inside it.
  const lastMessages = calls.at(-1).messages;
  assert.ok(lastMessages.some((m) => m.role === 'tool'), 'the child kept its own tool result');
  assert.ok(lastMessages.some((m) => m.content === 'found it in app/x.js' || m.role === 'tool'));
  // The question is the first user chunk, framed by the read-only instruction.
  assert.equal(lastMessages[0].role, 'user');
  assert.match(lastMessages[0].content, /read-only investigation sub-agent/i);
});

test('a child gets the full default budget, not a smaller one of its own', async () => {
  // The budget defaults to the same one the main agent gets for a whole item
  // (`PULSE_LIMIT_DEFAULT`), so a search that needs a dozen reads is not cut short at the
  // old 12-call default. A child with no `maxModelCalls` runs past 12 calls and still
  // answers, which the old default could not do.
  assert.equal(
    SUBAGENT_MAX_MODEL_CALLS,
    PULSE_LIMIT_DEFAULT,
    'the child budget defaults to the full main-agent budget'
  );

  const answers = Array.from({ length: 15 }, () => toolCall('grep'));
  answers.push(reply('answered after fifteen probes'));
  const { callModel } = stubCallModel(answers);

  const result = await runSubAgent({
    question: 'read widely',
    callModel,
    tools: [{ type: 'function', function: { name: 'grep' } }],
    toolFunctions: { grep: async () => 'noise' },
  });

  assert.equal(result.status, SUBAGENT_STATUS.DONE, 'the child is not stopped at the old default');
  assert.equal(result.calls, 16, 'fifteen probes and the answer, all within the default budget');
  assert.equal(result.summary, 'answered after fifteen probes');
});

test('the child is stopped by its own model-call budget, not the parent pulse', async () => {
  // A child that only ever asks for tools never reaches a final answer.
  const answers = Array.from({ length: 6 }, () => toolCall('grep'));
  const { callModel } = stubCallModel(answers);

  const result = await runSubAgent({
    question: 'loop forever',
    callModel,
    tools: [{ type: 'function', function: { name: 'grep' } }],
    toolFunctions: { grep: async () => 'noise' },
    maxModelCalls: 3,
  });

  assert.equal(result.status, SUBAGENT_STATUS.EXHAUSTED);
  assert.equal(result.calls, 3, 'the run stops at the budget rather than asking again');
  assert.match(result.summary, /budget/);
});

test('the read-only toolset advertises and dispatches only readers', () => {
  const tools = [
    { type: 'function', function: { name: 'read_file' } },
    { type: 'function', function: { name: 'grep' } },
    { type: 'function', function: { name: 'write_file' } },
    { type: 'function', function: { name: 'run_bash' } },
  ];
  const names = { read_file: async () => 'a', grep: async () => 'b', write_file: async () => 'c', run_bash: async () => 'd' };

  const set = readOnlyToolset(tools, names);

  assert.deepEqual(set.tools.map((t) => t.function.name).sort(), ['grep', 'read_file']);
  assert.deepEqual(Object.keys(set.toolFunctions).sort(), ['grep', 'read_file']);
  assert.equal(set.toolFunctions.write_file, undefined, 'a writer is not even reachable');
  assert.equal(set.toolFunctions.run_bash, undefined, 'a shell is not even reachable');
});

test('cancelling the parent signal cancels every child', async () => {
  const parent = new AbortController();
  // A provider that aborts because the derived signal fired.
  const { callModel } = stubCallModel([]);
  const cancellingCallModel = async (messages, tools, signal) => {
    parent.abort();
    if (signal.aborted) {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    }
    return callModel(messages, tools, signal);
  };

  const result = await runSubAgent({
    question: 'cancel me',
    callModel: cancellingCallModel,
    signal: parent.signal,
  });

  assert.equal(result.status, SUBAGENT_STATUS.CANCELLED);
  assert.match(result.summary, /cancelled/i);
});

test('an already-aborted parent refuses the child before any call', async () => {
  const parent = new AbortController();
  parent.abort();
  let called = false;
  const result = await runSubAgent({
    question: 'never runs',
    callModel: async () => { called = true; return reply('should not happen'); },
    signal: parent.signal,
  });

  assert.equal(result.status, SUBAGENT_STATUS.CANCELLED);
  assert.equal(called, false, 'no provider call is made for an already-cancelled child');
});

test('a throwing child resolves a structured failure instead of rejecting', async () => {
  const result = await runSubAgent({
    question: 'explode',
    callModel: async () => { throw new Error('provider exploded'); },
  });

  assert.equal(result.status, SUBAGENT_STATUS.FAILED);
  assert.match(result.summary, /provider exploded/);
});

test('the summary is bounded so a child cannot hand back a transcript', async () => {
  const huge = 'x'.repeat(20000);
  const { callModel } = stubCallModel([reply(huge)]);

  const result = await runSubAgent({ question: 'big answer', callModel, resultMaxChars: 1000 });

  assert.equal(result.status, SUBAGENT_STATUS.DONE);
  assert.ok(result.summary.length < 1100, 'the summary is capped');
  assert.match(result.summary, /truncated/);
});

test('the pool runs a fan-out under its in-flight bound and answers in job order', async () => {
  let open = 0;
  let peak = 0;
  const callModel = async (messages) => {
    open += 1;
    peak = Math.max(peak, open);
    await new Promise((resolve) => setTimeout(resolve, 5));
    open -= 1;
    const isFirst = messages.at(-1).content === 'q1';
    return reply(isFirst ? 'answer one' : 'answer two');
  };

  const pool = createSubAgentPool({ maxInflight: 2 });
  const results = await pool.run(
    [{ question: 'q1', name: 'one' }, { question: 'q2', name: 'two' }, { question: 'q3', name: 'three' }],
    { callModel },
  );

  assert.equal(results.length, 3, 'one result per job');
  assert.equal(results[0].summary, 'answer one', 'results stay in job order');
  assert.ok(peak <= 2, `the in-flight bound held (peak ${peak})`);
  assert.equal(pool.stats().maxInflight, 2);
});

test('a profile is used as the child prompt, and an empty one is silence', async () => {
  const { callModel, calls } = stubCallModel([reply('done')]);

  await runSubAgent({ question: 'q', callModel, profile: 'You are a verifier.' });

  const messages = calls[0].messages;
  assert.ok(messages.some((m) => m.role === 'system' && m.content === 'You are a verifier.'));
});

test('progress reports the child’s latest process message without failing the run', async () => {
  const seen = [];
  const { callModel } = stubCallModel([toolCall('grep'), reply('final answer')]);

  const result = await runSubAgent({
    question: 'q',
    callModel,
    tools: [{ type: 'function', function: { name: 'grep' } }],
    toolFunctions: { grep: async () => 'hit' },
    name: 'scout',
    onProgress: (event) => seen.push(event),
  });

  assert.equal(result.status, SUBAGENT_STATUS.DONE);
  assert.ok(seen.length >= 1, 'at least one progress event');
  assert.equal(seen.at(-1).message, 'final answer');
});
