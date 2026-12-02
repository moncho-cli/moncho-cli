import test from 'node:test';
import assert from 'node:assert/strict';

import { definition, execute, normalizeQuestions } from '../tools/investigate.js';
import { createSubAgentService } from '../app/subagent-service.js';
import { registerSubAgentService, clearSubAgentService } from '../utils/host.js';
import { SUBAGENT_STATUS } from '../app/subagent-runtime.js';

/**
 * `investigate` (`tools/investigate.js`, `docs/context/subagents`).
 *
 * The tool is thin on purpose — it reads the service from the registry, normalises its
 * arguments into questions, and returns one JSON body carrying every child's summary. What
 * this file proves is the contract the orchestrator relies on: the intent parameter is
 * declared, an absent service is refused rather than half-started, and a set of questions
 * comes back as one result the batch will store as one `tool` chunk.
 */

const reply = (content) => ({ message: { content } });

/** A stub provider that answers a scripted list. */
function stubCallModel(answers) {
  return async () => {
    const next = answers.shift();
    if (!next) throw new Error('the stub ran out of answers');
    return next;
  };
}

/** Run a body through the tool as the loader would, with a registry service in place. */
async function withService(service, fn) {
  registerSubAgentService(service);
  try {
    return await fn();
  } finally {
    clearSubAgentService();
  }
}

test('investigate declares the required intent parameter', () => {
  const params = definition.function.parameters;
  assert.ok(params.properties.intent, 'intent is declared');
  assert.ok(params.required.includes('intent'), 'and required');
  assert.equal(definition.function.name, 'investigate');
});

test('normalizeQuestions takes one question, a list, or both, and drops blanks', () => {
  assert.deepEqual(normalizeQuestions({ question: 'one?' }), ['one?']);
  assert.deepEqual(normalizeQuestions({ questions: ['a?', 'b?'] }), ['a?', 'b?']);
  assert.deepEqual(normalizeQuestions({ question: 'one?', questions: ['two?'] }), ['one?', 'two?']);
  assert.deepEqual(normalizeQuestions({ questions: ['a?', '  ', ''] }), ['a?']);
  assert.deepEqual(normalizeQuestions({}), []);
});

test('investigate refuses an empty call rather than spawning nothing', async () => {
  const service = createSubAgentService({ callModel: stubCallModel([reply('x')]), getTools: () => [] });
  const body = await withService(service, () => execute({ intent: 'probe' }));
  const parsed = JSON.parse(body);
  assert.equal(parsed.status, 'error');
  assert.equal(parsed.code, 'EMPTY_QUESTION');
});

test('investigate refuses when no service is registered', async () => {
  clearSubAgentService();
  const body = await execute({ question: 'anything?', intent: 'probe' });
  const parsed = JSON.parse(body);
  assert.equal(parsed.status, 'error');
  assert.equal(parsed.code, 'NO_SUBAGENT_SERVICE');
});

test('investigate returns every child summary in one body, in question order', async () => {
  const service = createSubAgentService({
    callModel: stubCallModel([reply('first'), reply('second')]),
    getTools: () => [],
  });
  const body = await withService(service, () => execute({
    questions: ['one?', 'two?'],
    intent: 'probe',
  }));
  const parsed = JSON.parse(body);
  assert.equal(parsed.status, 'success');
  assert.equal(parsed.count, 2);
  assert.equal(parsed.answered, 2);
  assert.deepEqual(parsed.agents.map((a) => a.summary), ['first', 'second']);
  // The single field the model reads: both answers, in order, in one result.
  assert.equal(parsed.summary, 'first\n\nsecond');
});

test('investigate reports a partial fan-out when some children cannot answer', async () => {
  const service = createSubAgentService({ callModel: stubCallModel([]), getTools: () => [] });
  const body = await withService(service, () => execute({ question: 'unanswerable?', intent: 'probe' }));
  const parsed = JSON.parse(body);
  assert.equal(parsed.status, 'partial');
  assert.equal(parsed.answered, 0);
  assert.equal(parsed.agents[0].status, SUBAGENT_STATUS.FAILED);
});

test('investigate passes the named profile through to the child prompt', async () => {
  let seen = null;
  const service = createSubAgentService({
    callModel: async (messages) => { seen = messages; return reply('ok'); },
    getTools: () => [],
  });
  // A profile is named, not inlined: the service resolves it to the child's prompt
  // (utils/subagent-profile.js), so the shipped `verifier` profile reaches the child.
  await withService(service, () => execute({ question: 'q?', profile: 'verifier', intent: 'probe' }));
  assert.ok(
    seen.some((m) => m.role === 'system' && /verification sub-agent/i.test(m.content)),
    'the named profile reached the child',
  );
});
