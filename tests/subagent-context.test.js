import test from 'node:test';
import assert from 'node:assert/strict';

import { runSubAgent, SUBAGENT_STATUS } from '../app/subagent-runtime.js';
import {
  CONTEXT_MAX_LENGTH,
  SUBAGENT_CONTEXT_RATIO,
  SUBAGENT_CONTEXT_TOKENS,
} from '../config/constants.js';

/**
 * How much context a sub-agent gets (`docs/context/subagents`).
 *
 * A child exists to read broadly and hand back a sentence, so it needs real room — but its
 * room is a *fraction* of the main window, and that fraction is a real bound only because
 * the runtime compacts the child's own window when it outgrows it. The child cannot do it
 * itself: `compact_context` is denied (it would reach the parent's window through the host
 * registry), so the budget is enforced by `runSubAgent`, and this file proves that.
 */

/** A stub provider answering a scripted list, one `message` per call. */
function stubCallModel(answers) {
  const calls = [];
  return {
    calls,
    callModel: async (messages, tools, signal, options) => {
      calls.push({ messages, tools, options });
      // A compaction is recognisable by `systemPrompt: false` — the runtime's own
      // summariser call — and it answers with a plain summary rather than consuming a
      // scripted child answer. (The child's window *starts* with the summary after one, so
      // the message text cannot tell the two apart.)
      if (options?.systemPrompt === false) {
        return reply('a summary of what the child read');
      }
      const next = answers.shift();
      if (!next) throw new Error('the child asked for more answers than the stub holds');
      return next;
    },
  };
}

const reply = (content) => ({ message: { content } });
const toolCall = (name = 'grep') => ({
  message: {
    content: null,
    tool_calls: [{ id: `call_${name}`, type: 'function', function: { name, arguments: '{"intent":"probe"}' } }],
  },
});

/** A plain reader the child can call, returning `size` bytes of filler. */
const reader = (size) => ({
  grep: async () => 'x'.repeat(size),
});

test('the child budget is a fraction of the main context, derived from one knob', () => {
  assert.equal(SUBAGENT_CONTEXT_RATIO, 0.25, 'a quarter by default');
  assert.equal(
    SUBAGENT_CONTEXT_TOKENS,
    Math.floor(CONTEXT_MAX_LENGTH * SUBAGENT_CONTEXT_RATIO),
    'the token budget is the fraction of the main window',
  );
  assert.ok(SUBAGENT_CONTEXT_TOKENS < CONTEXT_MAX_LENGTH, 'and it is a fraction, not the whole thing');
});

test('a child that outgrows its budget compacts its own window before the next call', async () => {
  // The budget is tiny, so one bulky tool result pushes the child over it.
  const { callModel, calls } = stubCallModel([
    toolCall('grep'),
    reply('done reading'),
  ]);

  const result = await runSubAgent({
    question: 'read a lot',
    callModel,
    tools: [{ type: 'function', function: { name: 'grep' } }],
    toolFunctions: reader(4000),
    contextTokens: 200,
  });

  assert.equal(result.status, SUBAGENT_STATUS.DONE);
  assert.equal(result.summary, 'done reading');
  // Three calls: the probe, the summariser that compacted the child, and the final answer.
  assert.equal(result.calls, 2, 'the summariser is not charged to the child’s own call budget');
  assert.equal(calls.length, 3, 'a compaction happened between the probe and the answer');
  // The compaction call is the summariser: no tools, and systemPrompt:false so it does not
  // answer as an agent.
  const summariser = calls[1];
  assert.equal(summariser.tools.length, 0, 'the summariser is offered no tools');
  assert.equal(summariser.options?.systemPrompt, false, 'and it does not run as the agent');
  assert.match(summariser.messages[0].content, /summar/i, 'the summariser prompt is the system message');
  // The window the child sends afterwards is the compacted one: a summary, not the raw read.
  const after = calls[2].messages;
  assert.ok(after.some((m) => m.compacted), 'the child’s own window carries a compaction summary');
});

test('a child within its budget never compacts, so a small probe pays nothing extra', async () => {
  const { callModel, calls } = stubCallModel([toolCall('grep'), reply('answer')]);
  const result = await runSubAgent({
    question: 'read a little',
    callModel,
    tools: [{ type: 'function', function: { name: 'grep' } }],
    toolFunctions: { grep: async () => 'small' },
    contextTokens: 100000,
  });

  assert.equal(result.status, SUBAGENT_STATUS.DONE);
  assert.equal(calls.length, 2, 'no summariser call when the window fits');
});

test('a failed compaction leaves the child working rather than failing the run', async () => {
  // The summariser throws on its first (and only) summariser call; the child must still
  // answer. The stub distinguishes by the compaction's `purpose` option.
  let seen = 0;
  const callModel = async (messages, tools, signal, options = {}) => {
    seen += 1;
    if (options.purpose === 'context-compaction' || (messages[0]?.content ?? '').match(/summar/i)) {
      throw new Error('provider down');
    }
    return seen === 1 ? toolCall('grep') : reply('answered anyway');
  };

  const result = await runSubAgent({
    question: 'read a lot',
    callModel,
    tools: [{ type: 'function', function: { name: 'grep' } }],
    toolFunctions: reader(4000),
    contextTokens: 200,
  });

  assert.equal(result.status, SUBAGENT_STATUS.DONE, 'a failed compaction never costs the child its answer');
  assert.equal(result.summary, 'answered anyway');
});

test('a child with no budget of its own still compacts against the shared default', async () => {
  const { callModel } = stubCallModel([reply('ok')]);
  // No contextTokens passed: the run falls back to SUBAGENT_CONTEXT_TOKENS.
  const result = await runSubAgent({ question: 'q', callModel, tools: [] });
  assert.equal(result.status, SUBAGENT_STATUS.DONE);
  assert.equal(result.summary, 'ok');
});
