import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  SUBAGENT_CAPTURE_FILE,
  SUBAGENT_CAPTURE_STATUS,
  SUBAGENT_CAPTURE_STEP,
  SUBAGENT_CAPTURE_VERSION,
  SubAgentCaptureError,
  appendSubAgentStep,
  boundCaptureText,
  emptySubAgentCapture,
  formatSubAgentCapture,
  parseSubAgentCapture,
  serializeSubAgentCapture,
  settleSubAgentCapture,
  subAgentCaptureOutcome,
} from '../utils/subagent-capture.js';
import {
  createSubAgentCaptureWriter,
  readSubAgentCapture,
  subAgentCapturePath,
  writeSubAgentCapture,
} from '../utils/subagent-capture-store.js';
import { runSubAgent, SUBAGENT_STATUS } from '../app/subagent-runtime.js';
import { subAgentOwner } from '../utils/tracking-owner.js';
import { registerSession, clearSession } from '../utils/host.js';

/**
 * The durable capture of a sub-agent's work (`docs/context/subagents`).
 *
 * The bug this exists to prevent is specific: a child's working is deliberately absent from
 * the parent's window, so a fan-out that never finished left *nothing* behind — a crash, a
 * killed process or a resumed session lost every child that had not yet answered, including
 * the ones that had already produced a finding. What these cases prove is the fix and its
 * bounds: the file grows as the child works, a truncated run still holds what it produced,
 * every step is bounded so a capture cannot become a transcript, and a child with no folder
 * writes nothing rather than throwing.
 */

/** A throwaway sessions directory, so nothing here touches the real agent/ tree. */
function scratchDir() {
  const dir = path.join('agent', 'sessions', `.test-capture-${process.pid}-${Math.random().toString(16).slice(2)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** A stub provider answering a scripted list, one `message` per call. */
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

test('the capture shape is versioned, and a foreign version is refused rather than guessed', () => {
  const record = emptySubAgentCapture({ id: 'child-1', parentId: 'parent-1', question: 'where is x?' });
  assert.equal(record.version, SUBAGENT_CAPTURE_VERSION);
  assert.equal(record.status, SUBAGENT_CAPTURE_STATUS.RUNNING);
  assert.equal(record.steps.length, 0);
  assert.equal(record.parentId, 'parent-1');

  const text = formatSubAgentCapture(record);
  assert.equal(parseSubAgentCapture(text).id, 'child-1');

  const bumped = JSON.parse(text);
  bumped.version = SUBAGENT_CAPTURE_VERSION + 1;
  assert.throws(() => parseSubAgentCapture(JSON.stringify(bumped)), /not supported/);
  assert.throws(() => parseSubAgentCapture('not json'), SubAgentCaptureError);
  assert.throws(() => emptySubAgentCapture({ id: '  ' }), /child id/);
});

test('a step is bounded and the cut is stated, so a capture cannot become a transcript', () => {
  const long = 'x'.repeat(5008);
  const bounded = boundCaptureText(long, 100);
  assert.ok(bounded.length > 100, 'the cut is stated, so the text is longer than the cap');
  assert.match(bounded, /\[4908 chars after\]$/);
  assert.equal(boundCaptureText('a\n\n  b\tc', 100), 'a b c', 'a step is flattened to one line');

  const record = appendSubAgentStep(emptySubAgentCapture({ id: 'c' }), { kind: 'tool', text: long, name: 'grep' });
  assert.equal(record.steps.length, 1);
  assert.equal(record.steps[0].kind, 'tool');
  assert.equal(record.steps[0].name, 'grep');
  assert.match(record.steps[0].text, /chars after\]$/, 'the bound is applied by the shape, not the caller');
});

test('the capture grows step by step and records how the child ended', () => {
  let record = emptySubAgentCapture({ id: 'c', question: 'q?' });
  record = appendSubAgentStep(record, { kind: 'progress', text: 'reading' });
  record = appendSubAgentStep(record, { kind: 'answer', text: 'the file says so' });
  record = appendSubAgentStep(record, { kind: 'tool', text: 'a grep result', name: 'grep' });

  assert.deepEqual(record.steps.map((s) => s.kind), ['progress', 'answer', 'tool']);
  assert.equal(record.status, SUBAGENT_CAPTURE_STATUS.RUNNING);

  const settled = settleSubAgentCapture(record, { status: SUBAGENT_CAPTURE_STATUS.DONE, summary: 'the answer', calls: 4 });
  assert.equal(settled.status, 'done');
  assert.equal(settled.summary, 'the answer');
  assert.equal(settled.calls, 4);
  // Every step survives the ending, and the summary is a step too: a reader paging the
  // steps sees the answer where it happened rather than only in the header.
  assert.equal(settled.steps.length, 4);
  assert.equal(settled.steps.at(-1).kind, SUBAGENT_CAPTURE_STEP.SUMMARY);
  assert.equal(settled.steps.at(-1).text, 'the answer');

  // The outcome is the cheap view a resumed session reads first.
  const outcome = subAgentCaptureOutcome(settled);
  assert.equal(outcome.status, 'done');
  assert.equal(outcome.steps, 4);
  assert.equal(outcome.summary, 'the answer');
});

test('the capture lands in the child own folder, beside its tracking pair', () => {
  const owner = subAgentOwner({ parentId: 'parent-1', id: 'child-1', dir: 'agent/sessions' });
  assert.equal(subAgentCapturePath(owner.folder), 'agent/sessions/parent-1/subagents/child-1/capture.json');
  assert.equal(subAgentCapturePath(null), null, 'no folder means no path at all');
  assert.equal(SUBAGENT_CAPTURE_FILE, 'capture.json');
});

test('a writer flushes every step, so a crash keeps what the child already produced', () => {
  const dir = scratchDir();
  try {
    const owner = subAgentOwner({ parentId: 'parent-1', id: 'child-1', dir });
    const writer = createSubAgentCaptureWriter({
      folder: owner.folder,
      id: 'child-1',
      parentId: 'parent-1',
      question: 'where is x?',
    });

    // The file exists from the first moment: a child killed on its first call is findable.
    const started = readSubAgentCapture(owner.folder);
    assert.equal(started.id, 'child-1');
    assert.equal(started.question, 'where is x?');
    assert.equal(started.status, 'running');

    writer.step('tool', 'the first grep result', { name: 'grep' });
    // Read from disk, not from the handle: this is what a crash would leave behind.
    const afterOne = readSubAgentCapture(owner.folder);
    assert.equal(afterOne.steps.length, 1);
    assert.equal(afterOne.steps[0].text, 'the first grep result');

    writer.step('answer', 'a finding already reached');
    const afterTwo = readSubAgentCapture(owner.folder);
    assert.equal(afterTwo.steps.length, 2, 'the earlier step is still there');
    assert.equal(afterTwo.steps[1].text, 'a finding already reached');
    assert.equal(afterTwo.status, 'running', 'nothing has settled it yet');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a child with no folder writes nothing rather than throwing', () => {
  assert.equal(createSubAgentCaptureWriter({ folder: null, id: 'child-1' }), null);
  assert.equal(createSubAgentCaptureWriter({ folder: '', id: 'child-1' }), null);
  assert.equal(createSubAgentCaptureWriter({ folder: 'agent/x', id: '  ' }), null);
  assert.equal(readSubAgentCapture(null), null, 'and reading one answers null');
  assert.throws(() => writeSubAgentCapture(null, emptySubAgentCapture({ id: 'c' })), /child folder/);
});

test('a broken or missing capture file reads as null, never a throw', () => {
  const dir = scratchDir();
  try {
    const folder = `${dir}/parent-1/subagents/child-1`;
    assert.equal(readSubAgentCapture(folder), null, 'missing is null');

    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, SUBAGENT_CAPTURE_FILE), '{ half-written');
    assert.equal(readSubAgentCapture(folder), null, 'unreadable is null too');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a failing write never costs the child its answer', () => {
  const failures = [];
  const writer = createSubAgentCaptureWriter({
    // A folder that escapes the project: the sandbox every file tool uses refuses it, so
    // every write fails. The capture is insurance, not the channel the answer travels on,
    // so the failure is reported and the child carries on.
    folder: '../outside-the-project/child',
    id: 'c',
    onError: (error) => failures.push(error),
  });
  assert.ok(writer, 'the handle still exists');
  assert.equal(failures.length, 1, 'the start write failed and was reported');
  assert.doesNotThrow(() => writer.step('tool', 'x'));
  assert.equal(failures.length, 2, 'and so was the step');
  assert.doesNotThrow(() => writer.settle({ status: 'done', summary: 'the answer' }));
  assert.equal(failures.length, 3, 'and the settle');
});

test('a run writes the capture as it works, and settles it when the child lands', async () => {
  const dir = scratchDir();
  try {
    registerSession({ id: 'parent-1', dir });
    const owner = subAgentOwner({ parentId: 'parent-1', id: 'child-9', profile: 'investigator', dir });
    const { callModel } = stubCallModel([
      { message: { content: 'let me look', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'probe' } }] } },
      reply('the answer'),
    ]);

    const result = await runSubAgent({
      question: 'where is x?',
      owner,
      callModel,
      tools: [{ type: 'function', function: { name: 'probe' } }],
      toolFunctions: { probe: async () => 'the probe result' },
    });

    assert.equal(result.status, SUBAGENT_STATUS.DONE);
    const capture = readSubAgentCapture(owner.folder);
    assert.equal(capture.id, 'child-9');
    assert.equal(capture.parentId, 'parent-1');
    assert.equal(capture.profile, 'investigator');
    assert.equal(capture.status, 'done');
    assert.equal(capture.summary, 'the answer');
    assert.equal(capture.calls, 2);

    const kinds = capture.steps.map((s) => s.kind);
    assert.ok(kinds.includes(SUBAGENT_CAPTURE_STEP.TOOL), 'what the child read is recorded');
    assert.ok(kinds.includes(SUBAGENT_CAPTURE_STEP.ANSWER), 'the prose beside its calls is recorded');
    assert.equal(capture.steps.at(-1).kind, SUBAGENT_CAPTURE_STEP.SUMMARY);
    const toolStep = capture.steps.find((s) => s.kind === SUBAGENT_CAPTURE_STEP.TOOL);
    assert.equal(toolStep.name, 'probe', 'the call that produced a finding is named');
    assert.equal(toolStep.text, 'the probe result');
  } finally {
    clearSession();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a child that fails mid-work still leaves everything it had produced', async () => {
  const dir = scratchDir();
  try {
    registerSession({ id: 'parent-1', dir });
    const owner = subAgentOwner({ parentId: 'parent-1', id: 'child-fail', dir });
    let call = 0;
    const callModel = async () => {
      call += 1;
      if (call === 1) {
        return { message: { content: 'reading', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'probe' } }] } };
      }
      throw new Error('the provider died');
    };

    const result = await runSubAgent({
      question: 'where is x?',
      owner,
      callModel,
      tools: [{ type: 'function', function: { name: 'probe' } }],
      toolFunctions: { probe: async () => 'a finding already reached' },
    });

    assert.equal(result.status, SUBAGENT_STATUS.FAILED);
    // The whole point: the finding the child had already reached is still on disk, and the
    // capture says the run failed rather than reading `running` forever.
    const capture = readSubAgentCapture(owner.folder);
    assert.equal(capture.status, 'failed');
    assert.ok(capture.steps.some((s) => s.text === 'a finding already reached'), 'the finding survived the crash');
    assert.ok(capture.steps.some((s) => s.kind === SUBAGENT_CAPTURE_STEP.ANSWER));
  } finally {
    clearSession();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a child with no owner writes no capture at all', async () => {
  const { callModel } = stubCallModel([reply('an answer')]);
  const result = await runSubAgent({ question: 'q?', callModel });
  assert.equal(result.status, SUBAGENT_STATUS.DONE, 'the run is unaffected');
  // No owner means no folder, so there is nowhere to write and nothing is invented.
  assert.equal(readSubAgentCapture(null), null);
});

test('an exhausted child settles as exhausted rather than staying running', async () => {
  const dir = scratchDir();
  try {
    registerSession({ id: 'parent-1', dir });
    const owner = subAgentOwner({ parentId: 'parent-1', id: 'child-exhausted', dir });
    const { callModel } = stubCallModel([
      { message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'probe' } }] } },
    ]);

    const result = await runSubAgent({
      question: 'q?',
      owner,
      callModel,
      maxModelCalls: 1,
      tools: [{ type: 'function', function: { name: 'probe' } }],
      toolFunctions: { probe: async () => 'x' },
    });

    assert.equal(result.status, SUBAGENT_STATUS.EXHAUSTED);
    assert.equal(readSubAgentCapture(owner.folder).status, 'exhausted');
  } finally {
    clearSession();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
