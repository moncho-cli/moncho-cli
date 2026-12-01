import test from 'node:test';
import assert from 'node:assert/strict';

import {
  EMPTY_REPLY_CODE,
  EMPTY_REPLY_EXHAUSTED_NOTICE,
  EMPTY_REPLY_INSTRUCTION,
  EMPTY_REPLY_NOTICE,
  isEmptyReply,
  needsEmptyReplyReask,
} from '../app/empty-reply.js';
import { runTurn } from '../app/turn-runner.js';
import { ContextWindow } from '../app/context-window.js';

/**
 * Proof for `app/empty-reply.js` (docs/agent/empty-reply).
 *
 * The defect this closes is silent: an assistant message with no tool call and no text was
 * read as a final reply, so the turn ended on an empty chunk with the work still pending.
 * The assertions are about the rule, not about a transcript: what counts as an answer, what
 * the model is told, and the bound that keeps a model which will not answer from looping.
 */

/** A session with everything runTurn() touches, over a real ContextWindow. */
function createSession(answers, overrides = {}) {
  const calls = [];
  const notices = [];
  const lines = [];
  const session = {
    contextWindow: new ContextWindow({ maxTokens: 100000, tools: () => [] }),
    onUserMessage: null,
    getTools: () => [{ type: 'function', function: { name: 'read_file' } }],
    getAbortSignal: () => 'the-signal',
    log: (line) => lines.push(String(line)),
    notifyContextChange: () => {},
    notifyRetry: () => {},
    notifyNotice: (kind, text, options = {}) => notices.push({ kind, text, ...options }),
    beginModelCall: () => [],
    formatFailure: (error) => `Provider call failed: ${error.message}`,
    recordUsage: () => {},
    resetPulse: () => {},
    maybeCompact: async () => ({ compacted: false }),
    callModel: async () => {
      const next = answers.shift();
      if (!next) throw new Error('the turn asked for more answers than the stub holds');
      return next;
    },
    handleToolCalls: async () => false,
    handleFinalResponse: async (content) => {
      session.contextWindow.add({ role: 'assistant', content });
      calls.push({ reply: content });
    },
    ...overrides,
  };
  return { session, calls, notices, lines };
}

const blank = () => ({ message: { content: '' } });
const noContent = () => ({ message: { content: null } });
const toolCall = () => ({
  message: {
    content: null,
    tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
  },
});

test('a message with no text and no tool call is not an answer', () => {
  assert.equal(isEmptyReply({ content: '' }), true, 'an empty string answers nothing');
  assert.equal(isEmptyReply({ content: null }), true, 'a null content answers nothing');
  assert.equal(isEmptyReply({ content: '   ' }), true, 'whitespace is not prose');
  assert.equal(isEmptyReply({}), true, 'a message with neither field answers nothing');
  assert.equal(isEmptyReply(null), true, 'a missing message cannot be an answer');
});

test('a message that carries prose or a tool call is an answer', () => {
  assert.equal(isEmptyReply({ content: 'done' }), false, 'prose closes the turn');
  assert.equal(isEmptyReply({ content: [], tool_calls: [{ id: 'c1' }] }), false, 'a call is an answer');
  assert.equal(isEmptyReply({ content: '', tool_calls: [{ id: 'c1' }] }), false, 'a bare call is an answer');
});

test('the re-ask is bounded, so a model that will not answer cannot loop forever', () => {
  assert.equal(needsEmptyReplyReask({ empties: 0, max: 2 }), true, 'the first blank answer is re-asked');
  assert.equal(needsEmptyReplyReask({ empties: 1, max: 2 }), true, 'the second is too');
  assert.equal(needsEmptyReplyReask({ empties: 2, max: 2 }), false, 'the bound is spent');
  assert.equal(needsEmptyReplyReask({ empties: 0, max: 0 }), false, 'a zero bound disables the guard');
  assert.equal(needsEmptyReplyReask({}), false, 'the default is inert');
});

test('a blank answer does not end the turn: the model is told and asked again', async () => {
  const { session, calls, notices } = createSession([blank(), { message: { content: 'all done' } }], {
    emptyReplyMaxReasks: 2,
  });

  const result = await runTurn(session, 'do the work');

  assert.deepEqual(result, { ended: 'reply' });
  assert.equal(calls.at(-1).reply, 'all done', 'the turn ends on the real reply, not the blank');
  assert.equal(notices[0].code, EMPTY_REPLY_CODE, 'the reader is told what happened');
  assert.equal(notices[0].text, EMPTY_REPLY_NOTICE);
  // The instruction is a *chunk*, so it is in the model's context and in the transcript.
  const instruction = session.contextWindow.chunks.find((c) => c.content === EMPTY_REPLY_INSTRUCTION);
  assert.ok(instruction, 'the model is told to continue, in a chunk it can see');
  assert.equal(instruction.role, 'user');
  assert.ok(
    !calls.some((c) => c.reply === ''),
    'no blank assistant chunk is ever stored as the reply'
  );
});

test('the bound is spent and the blank answer is accepted, with the skip said once', async () => {
  const { session, calls, notices } = createSession([blank(), blank(), blank()], {
    emptyReplyMaxReasks: 2,
  });

  const result = await runTurn(session, 'go');

  assert.deepEqual(result, { ended: 'reply' });
  assert.equal(calls.filter((c) => c.reply === '').length, 1, 'the turn ends on the blank answer once');
  const exhausted = notices.filter((n) => n.text === EMPTY_REPLY_EXHAUSTED_NOTICE);
  assert.equal(exhausted.length, 1, 'the skip is announced exactly once, so the turn is not starved');
});

test('a session that declares no bound accepts a blank answer exactly as it always did', async () => {
  const { session, calls, notices } = createSession([blank()]);

  const result = await runTurn(session, 'go');

  assert.deepEqual(result, { ended: 'reply' });
  assert.equal(calls.at(-1).reply, '', 'an unpoliced session behaves as it did before this rule');
  assert.deepEqual(notices, [], 'and nothing is announced');
});

test('a tool batch is untouched by the guard, and a blank one is not re-asked twice', async () => {
  const { session, calls } = createSession([toolCall(), { message: { content: 'done' } }], {
    emptyReplyMaxReasks: 2,
  });

  const result = await runTurn(session, 'go');

  assert.deepEqual(result, { ended: 'reply' });
  assert.equal(calls.at(-1).reply, 'done', 'a tool batch runs and the turn continues');
});
