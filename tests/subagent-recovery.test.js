import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  SUBAGENT_RECOVERY_INTENT,
  attributeCaptures,
  buildRecoveryChunk,
  danglingSubAgentCalls,
  planSubAgentRecovery,
  readChildCaptures,
  recoverySummary,
} from '../app/subagent-recovery.js';
import { recoverInterruptedFanOut } from '../app/session-open.js';
import { ContextWindow } from '../app/context-window.js';
import { parseToolChunk } from '../app/tool-call-format.js';
import { analyzeToolPairing } from '../api/provider-analysis.js';
import { SUBAGENT_CAPTURE_STATUS, subAgentCaptureOutcome } from '../utils/subagent-capture.js';
import { createSubAgentCaptureWriter, listSubAgentChildren } from '../utils/subagent-capture-store.js';
import { subAgentOwner } from '../utils/tracking-owner.js';

/**
 * Recovering an interrupted fan-out (`docs/context/subagents`).
 *
 * The bug this exists to prevent is specific and nasty: the assistant chunk carrying an
 * `investigate` fan-out is stored *before* the batch dispatches, so a crash mid-fan-out leaves a
 * stored history whose `tool_calls` have no results. The resume path restores that verbatim, and a
 * provider refuses such a history with a 400 — permanently. The session is then unusable *and* the
 * captures the children wrote are unreachable through it, which is exactly backwards.
 *
 * What these cases prove is the repair and its bounds: only a dangling `investigate` call is
 * touched, a child's own capture is what answers it — carrying the finding it had really reached,
 * never a bare step count — the recovered chunk is the ordinary tool shape, and a history that was
 * already well-formed is left exactly as it was.
 */

/** A throwaway sessions directory, so nothing here touches the real agent/ tree. */
function scratchDir() {
  const dir = path.join('agent', 'sessions', `.test-recovery-${process.pid}-${Math.random().toString(16).slice(2)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** The assistant chunk a fan-out leaves behind: the calls, and no results. */
function fanOutChunk(calls) {
  return {
    role: 'assistant',
    content: null,
    tool_calls: calls.map(({ id, name = 'investigate', args = '{}' }) => ({
      id,
      type: 'function',
      function: { name, arguments: args },
    })),
  };
}

/**
 * A capture **outcome**, built the way the runtime builds one: a record goes through the real
 * `subAgentCaptureOutcome()`, so these cases exercise the digest that answers a recovered call
 * rather than a hand-written stand-in for it.
 */
function capture({ id, callId = null, status = SUBAGENT_CAPTURE_STATUS.RUNNING, summary = null, steps = 1 }) {
  return subAgentCaptureOutcome({
    id,
    parentId: 'parent-1',
    callId,
    profile: '',
    question: 'where is x?',
    status,
    calls: steps,
    startedAt: '2026-02-14T10:30:00.000Z',
    updatedAt: '2026-02-14T10:31:00.000Z',
    summary,
    steps: Array.from({ length: steps }, (_, i) => ({
      at: '2026-02-14T10:30:00.000Z',
      kind: 'tool',
      name: 'grep',
      text: `step ${i}`,
    })),
  });
}

test('a dangling investigate call is found, and a balanced history yields none', () => {
  const dangling = [fanOutChunk([{ id: 'c1' }, { id: 'c2' }])];
  assert.deepEqual(danglingSubAgentCalls(dangling).map((c) => c.id), ['c1', 'c2']);

  // The same history with its results is well-formed, so there is nothing to repair.
  const balanced = [...dangling, { role: 'tool', tool_call_id: 'c1', content: 'a' }, { role: 'tool', tool_call_id: 'c2', content: 'b' }];
  assert.deepEqual(danglingSubAgentCalls(balanced), [], 'a balanced history needs no repair');
  assert.equal(danglingSubAgentCalls([]).length, 0);
});

test('a dangling call that is not a sub-agent spawn is left alone', () => {
  // A history can be unbalanced for reasons that have nothing to do with sub-agents. Inventing a
  // result for a `read_file` would be a lie about what the tool returned, so it is not touched.
  const chunks = [fanOutChunk([{ id: 'r1', name: 'read_file' }, { id: 'c1' }])];
  const found = danglingSubAgentCalls(chunks);
  assert.deepEqual(found.map((c) => c.id), ['c1'], 'only the spawn is a candidate');
});

test('a capture answers the call it recorded, and an unnamed capture is matched by position', () => {
  const calls = [{ id: 'c1' }, { id: 'c2' }];
  const named = attributeCaptures([capture({ id: 'child-1', callId: 'c2' })], calls);
  assert.equal(named.get('c2').length, 1, 'the capture that named the call answers it');
  assert.equal(named.get('c1').length, 0);

  // A capture written before the call id existed answers the call that took none, in order.
  const positional = attributeCaptures(
    [capture({ id: 'child-a', callId: 'c1' }), capture({ id: 'child-b' })],
    calls,
  );
  assert.equal(positional.get('c1')[0].id, 'child-a', 'an exact match is never stolen');
  assert.equal(positional.get('c2')[0].id, 'child-b', 'the leftover goes to the call that took none');
});

test('a landed child is reported as its finding, and an unfinished one as the failure it is', () => {
  const landed = recoverySummary({ id: 'c1' }, [capture({ id: 'child-1', status: SUBAGENT_CAPTURE_STATUS.DONE, summary: 'the answer' })]);
  assert.equal(landed.failed, false);
  assert.match(landed.text, /the answer/);

  const interrupted = recoverySummary({ id: 'c1' }, [capture({ id: 'child-1', status: SUBAGENT_CAPTURE_STATUS.RUNNING })]);
  assert.equal(interrupted.failed, true, 'a child that never landed is a failure');
  assert.match(interrupted.text, /never finished/, 'and the model is told so');
  // The substance, not a step count: what the child had actually found is what answers the call.
  assert.match(interrupted.text, /grep: step 0/, 'the finding it had reached is reported');

  const nothing = recoverySummary({ id: 'c1' }, []);
  assert.equal(nothing.failed, true);
  assert.match(nothing.text, /ask it again/, 'with no capture at all, the question is simply unanswered');
});

test('the recovered chunk is the ordinary tool shape, marked as a recovery', () => {
  const chunk = buildRecoveryChunk({ id: 'c1' }, [capture({ id: 'child-1', status: SUBAGENT_CAPTURE_STATUS.DONE, summary: 'found it' })]);
  assert.equal(chunk.role, 'tool');
  assert.equal(chunk.tool_call_id, 'c1', 'it answers the call that was left dangling');

  // The same builder every other result uses, so the model reads it as it reads a read_file.
  const parsed = parseToolChunk(chunk.content);
  assert.equal(parsed.intent, SUBAGENT_RECOVERY_INTENT);
  assert.equal(parsed.isError, false);
  assert.match(parsed.body, /found it/);

  const failed = parseToolChunk(buildRecoveryChunk({ id: 'c1' }, []).content);
  assert.equal(failed.isError, true, 'a call with no capture is marked as the failure it is');
});

test('the repair closes every dangling call and leaves a balanced history untouched', () => {
  const chunks = [fanOutChunk([{ id: 'c1' }, { id: 'c2' }])];
  const plan = planSubAgentRecovery({
    chunks,
    parentFolder: 'agent/sessions/parent-1',
    children: ['child-1', 'child-2'],
    readCapture: (folder) => (folder.endsWith('child-1')
      ? capture({ id: 'child-1', callId: 'c1', status: SUBAGENT_CAPTURE_STATUS.DONE, summary: 'the first answer' })
      : capture({ id: 'child-2', callId: 'c2' })),
    log: () => {},
  });

  assert.equal(plan.repaired, true);
  assert.equal(plan.recovered, 2, 'both calls had a capture');
  assert.equal(plan.chunks.length, 2, 'one chunk per dangling call');
  // The whole point: the history the provider will be sent is well-formed again.
  const repaired = [...chunks, ...plan.chunks];
  assert.equal(analyzeToolPairing(repaired).balanced, true);

  const balanced = [...chunks, { role: 'tool', tool_call_id: 'c1', content: 'x' }, { role: 'tool', tool_call_id: 'c2', content: 'y' }];
  const untouched = planSubAgentRecovery({ chunks: balanced, log: () => {} });
  assert.equal(untouched.repaired, false, 'nothing to repair means nothing is touched');
  assert.deepEqual(untouched.chunks, []);
});

test('a child whose capture cannot be read is simply absent, never a throw', () => {
  const outcomes = readChildCaptures({
    parentFolder: 'agent/sessions/parent-1',
    children: ['child-1', 'child-2'],
    readCapture: (folder) => {
      if (folder.endsWith('child-2')) throw new Error('the file is half-written');
      return capture({ id: 'child-1', callId: 'c1' });
    },
  });
  assert.equal(outcomes.length, 1, 'the unreadable child is absent rather than fatal');
  assert.equal(outcomes[0].id, 'child-1');
  assert.deepEqual(readChildCaptures({ parentFolder: null, children: ['x'] }), []);
});

test('the children of a fan-out are found on disk, and a session with none answers nothing', () => {
  const dir = scratchDir();
  try {
    const parentFolder = `${dir}/parent-1`;
    const owner = subAgentOwner({ parentId: 'parent-1', id: 'child-1', dir });
    createSubAgentCaptureWriter({ folder: owner.folder, id: 'child-1', callId: 'c1', question: 'q?' });

    assert.deepEqual(listSubAgentChildren(parentFolder), ['child-1']);
    assert.deepEqual(listSubAgentChildren(`${dir}/no-such-parent`), [], 'a session that never spawned a child is not a failure');

    const outcomes = readChildCaptures({ parentFolder, children: listSubAgentChildren(parentFolder) });
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].callId, 'c1', 'the call the child answers survives to disk and back');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a resumed window is repaired in place, so the next call is well-formed', () => {
  const dir = scratchDir();
  try {
    const parentFolder = `${dir}/parent-1`;
    const owner = subAgentOwner({ parentId: 'parent-1', id: 'child-1', dir });
    const writer = createSubAgentCaptureWriter({ folder: owner.folder, id: 'child-1', callId: 'c1', question: 'where is x?' });
    // A finding the child reached before the process died.
    writer.step('tool', 'the finding it had already reached', { name: 'grep' });

    const chunks = [fanOutChunk([{ id: 'c1' }])];
    const window = new ContextWindow({ maxTokens: 100000 });
    window.replace(chunks);

    const report = recoverInterruptedFanOut(
      { contextWindow: window },
      { id: 'parent-1', folder: parentFolder },
    );

    assert.equal(report.repaired, true);
    assert.equal(report.recovered, 1);
    // The window is what the next call sends, so closing the gap there is what makes the resume work.
    assert.equal(analyzeToolPairing(window.chunks).balanced, true);
    assert.equal(window.chunks.length, 2, 'the recovered result was appended, not spliced in');
    const parsed = parseToolChunk(window.chunks[1].content);
    assert.match(parsed.body, /the finding it had already reached/, 'the partial work is what answers the call');
    assert.equal(parsed.isError, true, 'and it is marked as the interrupted run it was');
    // The three index-aligned arrays followed the append, so the record stays consistent.
    assert.equal(window.stamps.length, 2);
    assert.equal(window.items.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a window with no dangling call is left exactly as it was', () => {
  const window = new ContextWindow({ maxTokens: 100000 });
  window.replace([fanOutChunk([{ id: 'c1' }]), { role: 'tool', tool_call_id: 'c1', content: 'a result' }]);
  const before = window.chunks.slice();

  const report = recoverInterruptedFanOut({ contextWindow: window }, { id: 'parent-1', folder: 'agent/sessions/parent-1' });

  assert.equal(report.repaired, false);
  assert.deepEqual(window.chunks, before, 'a well-formed history keeps every byte it had');
});
