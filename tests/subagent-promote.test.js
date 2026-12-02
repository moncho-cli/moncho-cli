import test from 'node:test';
import assert from 'node:assert/strict';

import { ContextWindow } from '../app/context-window.js';
import { createSubAgentBlocks } from '../app/subagent-block.js';
import { SUBAGENT_STATUS } from '../app/subagent-runtime.js';
import {
  promoteSubAgentResult,
  promoteSubAgentResults,
  subAgentResultFailed,
  subAgentCallSignature,
  SUBAGENT_PROMOTION_INTENT,
} from '../app/subagent-promote.js';
import { parseToolChunk } from '../app/tool-call-format.js';
import { SUBAGENT_TOOL_NAME } from '../config/constants.js';

/**
 * The promotion of a landed sub-agent (`docs/context/subagents`).
 *
 * A running child is a pinned host-state row and never a chunk
 * (`app/subagent-block.js`); the moment it has a final response it becomes one ordinary
 * `tool` chunk in the parent window and stops being pinned. These cases prove that
 * crossing: exactly one chunk per child whatever its fate, the ordinary tool shape, and
 * the pin clearing as the result lands.
 */

/** A `done` result, as `runSubAgent()` resolves it. */
function done(summary = 'found it in app/context-window.js#ContextWindow', name = 'scout') {
  return { status: SUBAGENT_STATUS.DONE, summary, calls: 3, name };
}

test('a landed sub-agent becomes exactly one ordinary tool chunk', () => {
  const window = new ContextWindow({ tools: () => [] });
  const before = window.chunks.length;

  const report = promoteSubAgentResult({
    result: done(),
    callId: 'call_1',
    window,
  });

  assert.equal(window.chunks.length, before + 1, 'one chunk, not one per child outcome');
  const chunk = window.chunks.at(-1);
  assert.equal(chunk.role, 'tool');
  assert.equal(chunk.tool_call_id, 'call_1', 'the provider pairs the result with its call id');

  const parsed = parseToolChunk(chunk.content);
  assert.equal(parsed.intent, SUBAGENT_PROMOTION_INTENT);
  assert.equal(parsed.body, 'found it in app/context-window.js#ContextWindow');
  assert.equal(parsed.isError, false);
  assert.equal(report.promoted, true);
});

test('the promoted chunk carries the investigate call signature, never the child own calls', () => {
  const window = new ContextWindow({ tools: () => [] });
  promoteSubAgentResult({
    result: done(),
    callId: 'call_2',
    window,
    args: { question: 'where is the window class?', intent: 'locate the class' },
  });

  const parsed = parseToolChunk(window.chunks.at(-1).content);
  assert.equal(parsed.signature, 'investigate(question=string(26), intent=string(16))');
  assert.match(parsed.signature, new RegExp(`^${SUBAGENT_TOOL_NAME}\\(`));
  assert.ok(
    !parsed.signature.includes('read_file'),
    'the signature names the investigate call, never a tool the child called',
  );
});

test('a failed, cancelled or exhausted child still promotes exactly one marked chunk', () => {
  for (const status of [SUBAGENT_STATUS.FAILED, SUBAGENT_STATUS.CANCELLED, SUBAGENT_STATUS.EXHAUSTED]) {
    const window = new ContextWindow({ tools: () => [] });
    const report = promoteSubAgentResult({
      result: { status, summary: 'no answer', name: 'scout' },
      callId: `call_${status}`,
      window,
    });

    assert.equal(window.chunks.length, 1, `${status} must still yield one result per call id`);
    const chunk = window.chunks.at(-1);
    const parsed = parseToolChunk(chunk.content);
    assert.equal(parsed.isError, true, `${status} is marked as a failure the model can react to`);
    // The marker rides inside the multicall envelope, exactly as a batch result does
    // (app/tool-batch.js checks `outcome.isError`, not the enveloped chunk), so the
    // `[error]` prefix is inside the payload `parseToolChunk` unwraps.
    assert.match(chunk.content, /<tool-call name="[^"]*">\n\[error\] /);
    assert.equal(report.failed, true);
    assert.equal(subAgentResultFailed({ status }), true);
  }
});

test('a child that answered nothing still promotes a readable chunk rather than an empty one', () => {
  const window = new ContextWindow({ tools: () => [] });
  promoteSubAgentResult({
    result: { status: SUBAGENT_STATUS.DONE, summary: '   ', name: 'scout' },
    callId: 'call_3',
    window,
  });
  const parsed = parseToolChunk(window.chunks.at(-1).content);
  assert.match(parsed.body, /returned no answer/, 'an empty summary says so instead of landing blank');
  assert.equal(parsed.isError, false, 'a done child that said nothing is not a failure');
});

test('promotion clears the pin, so a finished child stops being pinned', () => {
  const blocks = createSubAgentBlocks();
  blocks.register({ id: 'scout', name: 'scout' });
  assert.equal(blocks.stats().pinned, 1, 'a running child is pinned');

  promoteSubAgentResult({
    result: done(),
    callId: 'call_4',
    blocks,
    agentId: 'scout',
  });

  assert.equal(blocks.stats().pinned, 0, 'a settled child is no longer pinned');
  assert.equal(blocks.list().length, 0, 'the entry is dropped after its result was promoted');
});

test('the result lands before the pin clears, so the hand-over has no gap', () => {
  const window = new ContextWindow({ tools: () => [] });
  const seen = [];
  const blocks = createSubAgentBlocks({
    paint: () => seen.push({ chunks: window.chunks.length }),
  });
  blocks.register({ id: 'scout' });
  const beforePromotion = seen.length; // the register frame, before the result exists

  promoteSubAgentResult({ result: done(), callId: 'call_5', window, blocks, agentId: 'scout' });

  // Every paint *during the promotion* saw the chunk already in the window.
  const duringPromotion = seen.slice(beforePromotion);
  assert.ok(duringPromotion.length > 0, 'the promotion repainted the pinned region');
  assert.ok(duringPromotion.every((frame) => frame.chunks === 1), 'the chunk was added before the pin cleared');
});

test('a fan-out promotes one chunk per child, in call order', () => {
  const window = new ContextWindow({ tools: () => [] });
  const reports = promoteSubAgentResults(
    [
      { result: done('first', 'a'), callId: 'call_a' },
      { result: done('second', 'b'), callId: 'call_b' },
      { result: { status: SUBAGENT_STATUS.FAILED, summary: 'third failed', name: 'c' }, callId: 'call_c' },
    ],
    { window },
  );

  assert.equal(window.chunks.length, 3);
  assert.deepEqual(window.chunks.map((chunk) => chunk.tool_call_id), ['call_a', 'call_b', 'call_c']);
  assert.equal(parseToolChunk(window.chunks[0].content).body, 'first');
  assert.equal(parseToolChunk(window.chunks[1].content).body, 'second');
  assert.equal(parseToolChunk(window.chunks[2].content).isError, true);
  assert.deepEqual(reports.map((report) => report.failed), [false, false, true]);
});

test('promotion works with no window and no registry, building the chunk only', () => {
  const report = promoteSubAgentResult({ result: done(), callId: 'call_6' });
  assert.equal(report.promoted, true);
  assert.equal(report.chunk.role, 'tool');
  assert.equal(report.chunk.tool_call_id, 'call_6');
  assert.match(report.content, /found it in app\/context-window.js/);
});

test('the autosave hook fires once and a throwing one never costs the result', () => {
  let calls = 0;
  promoteSubAgentResult({ result: done(), callId: 'call_7', notify: () => { calls += 1; } });
  assert.equal(calls, 1);

  assert.doesNotThrow(() => {
    promoteSubAgentResult({
      result: done(),
      callId: 'call_8',
      notify: () => { throw new Error('broken autosave'); },
    });
  });
});

test('subAgentCallSignature names the investigate call, with no arguments when there were none', () => {
  assert.equal(subAgentCallSignature({ args: null }), `${SUBAGENT_TOOL_NAME}()`);
  assert.match(subAgentCallSignature({ args: { question: 'why' } }), /^investigate\(question=string\(3\)\)$/);
});
