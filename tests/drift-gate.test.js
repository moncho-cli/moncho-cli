import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  FAILED_ITEM_SUFFIX,
  POST_MORTEM_PREFIX,
  failedItemText,
  formatPostMortem,
  nextPostMortemPath,
  runDriftGate,
} from '../app/drift-gate.js';
import { createTaskPulse } from '../utils/task-pulse.js';
import { registerSession, clearTaskPulse } from '../utils/host.js';
import { readTaskContent, readPlanContent } from '../utils/tracking-store.js';

/**
 * The drift gate: what the host does when the model-call pulse crosses its **failure** limit
 * (`docs/agent/drift-gate`).
 *
 * The pulse's two limits are proved in `tests/call-pulse.test.js`; this file proves the
 * *consequence* of the higher one: the item in flight is marked failed, the plan is closed as
 * failed with a pointer to a post-mortem, a post-mortem file is written, and the checklist
 * advances — none of which depends on the model choosing to comply, which is the whole reason
 * the limit exists.
 *
 * The environment is set before the dynamic import because `config/constants.js` reads it at
 * module load.
 */

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-drift-gate-'));
process.chdir(root);

process.env.OPENAI_BASE_URL = 'http://127.0.0.1:0/v1/chat/completions';
process.env.OPENAI_API_KEY = 'test-key';
process.env.OPENAI_MODEL = 'stub-model';

const FOLDER = 'agent/sessions/drift-test';
registerSession({ id: 'drift-test' });

/** Write the checklist and the plan for one case, in the session's own folder. */
function writeTracking(task, plan) {
  fs.mkdirSync(FOLDER, { recursive: true });
  fs.writeFileSync(`${FOLDER}/task.md`, task, 'utf-8');
  fs.writeFileSync(`${FOLDER}/implementation_plan.md`, plan, 'utf-8');
}

const TASK = [
  '# Task list',
  '',
  'status: in progress: first item',
  '',
  '## Items',
  '',
  '- [ ] first item',
  '- [ ] second item',
  '',
].join('\n');

const PLAN = [
  '# first item',
  '',
  'status: in progress',
  '',
  '## Steps',
  '',
  '- [x] a step that worked',
  '- [ ] a step that did not',
  '',
].join('\n');

test('failedItemText keeps the item and appends the marker with the call that spent it', () => {
  assert.equal(failedItemText('wire the gate'), `wire the gate — ${FAILED_ITEM_SUFFIX}`);
  assert.equal(
    failedItemText('wire the gate', { count: 46, failLimit: 45 }),
    `wire the gate — ${FAILED_ITEM_SUFFIX} at model call 46 of 45`,
  );
  assert.equal(failedItemText(''), ` — ${FAILED_ITEM_SUFFIX}`, 'an unnamed item still says what happened');
});

test('formatPostMortem is a deterministic document built only from its arguments', () => {
  const doc = formatPostMortem({
    item: 'first item',
    count: 46,
    failLimit: 45,
    openSteps: ['a step that did not'],
    doneSteps: ['a step that worked'],
    next: 'second item',
    at: '2026-12-01T00:00:00.000Z',
  });

  assert.match(doc, /^# Post-mortem — abandoned item/);
  assert.match(doc, /item: first item/);
  assert.match(doc, /model calls spent on this stretch: 46 of 45/);
  assert.match(doc, /- \[x\] a step that worked/);
  assert.match(doc, /- \[ \] a step that did not/);
  assert.match(doc, /continues with the next one: second item/);
  // Nothing is read from disk and no clock is consulted, so the same input is the same bytes.
  assert.equal(doc, formatPostMortem({
    item: 'first item',
    count: 46,
    failLimit: 45,
    openSteps: ['a step that did not'],
    doneSteps: ['a step that worked'],
    next: 'second item',
    at: '2026-12-01T00:00:00.000Z',
  }));
});

test('nextPostMortemPath numbers the file and answers null with no session folder', () => {
  assert.equal(nextPostMortemPath(null), null, 'no folder, no record to write');
  assert.equal(nextPostMortemPath(FOLDER, () => []), `${FOLDER}/${POST_MORTEM_PREFIX}-1.md`);
  assert.equal(
    nextPostMortemPath(FOLDER, () => [`${POST_MORTEM_PREFIX}-1.md`, `${POST_MORTEM_PREFIX}-4.md`, 'task.md']),
    `${FOLDER}/${POST_MORTEM_PREFIX}-5.md`,
    'the next number is one past the highest, and unrelated names are ignored',
  );
  assert.equal(
    nextPostMortemPath('does/not/exist'),
    `does/not/exist/${POST_MORTEM_PREFIX}-1.md`,
    'a missing folder is a first post-mortem, not a throw',
  );
});

test('runDriftGate marks the item failed, closes the plan and writes a post-mortem', () => {
  writeTracking(TASK, PLAN);

  const report = runDriftGate({ count: 46, failLimit: 45 });

  assert.equal(report.abandoned, true);
  assert.equal(report.reason, 'failure-limit');
  assert.equal(report.item, 'first item');
  assert.equal(report.next, 'second item');

  // The item is closed with the annotation, and the checklist advanced to the next one.
  const task = readTaskContent();
  assert.ok(task.includes(`- [x] first item — ${FAILED_ITEM_SUFFIX}`), 'the abandoned item is closed and annotated');
  assert.ok(!task.includes('post-mortem'), 'the annotation stays on the checklist, not the record');
  assert.match(task, /- \[ \] second item/, 'the next item is still pending');
  assert.match(task, /status: in progress: second item/, 'the checklist advances to the next item');

  // The plan is closed as failed, keeps its steps and its notes gain the pointer.
  const plan = readPlanContent();
  assert.match(plan, /status: failed/);
  assert.match(plan, /- \[x\] a step that worked/, 'a verified step survives the close');
  assert.match(plan, /- \[ \] a step that did not/);
  assert.match(plan, new RegExp(`post-mortem: ${report.postMortem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

  // The post-mortem is on disk, and it names what was tried.
  assert.ok(report.postMortem && fs.existsSync(report.postMortem), 'the post-mortem was written');
  const mortem = fs.readFileSync(report.postMortem, 'utf-8');
  assert.match(mortem, /item: first item/);
  assert.match(mortem, /second item/, 'it names what happens next');
});

test('a second abandonment writes the next post-mortem rather than overwriting the first', () => {
  writeTracking(TASK, PLAN);
  const first = runDriftGate({ count: 46, failLimit: 45 });
  writeTracking(TASK, PLAN);
  const second = runDriftGate({ count: 46, failLimit: 45 });

  assert.notEqual(first.postMortem, second.postMortem, 'the record of the first abandonment survives');
  assert.ok(fs.existsSync(first.postMortem), 'the first post-mortem is still there');
  assert.ok(fs.existsSync(second.postMortem));
});

test('the gate closes the checklist when nothing is left to continue with', () => {
  writeTracking([
    '# Task list',
    '',
    'status: in progress: only item',
    '',
    '## Items',
    '',
    '- [ ] only item',
    '',
  ].join('\n'), PLAN);

  const report = runDriftGate({ count: 46, failLimit: 45 });

  assert.equal(report.abandoned, true);
  assert.equal(report.next, null);
  assert.match(readTaskContent(), /status: failed/, 'a finished-but-failed checklist says so');
  assert.match(fs.readFileSync(report.postMortem, 'utf-8'), /nothing is left to continue with/);
});

test('the gate is a no-op, with a reason, when there is nothing to abandon', () => {
  // No checklist for the session: a session whose record holds none either, which is the one
  // state where there is genuinely nothing to read (a removed file falls back to the record).
  registerSession({ id: 'drift-empty' });
  const noChecklist = runDriftGate({ count: 46, failLimit: 45 });
  assert.equal(noChecklist.abandoned, false);
  assert.equal(noChecklist.reason, 'no-checklist');
  registerSession({ id: 'drift-test' });
  // A checklist with nothing open: there is no item in flight to take away.
  writeTracking([
    '# Task list',
    '',
    'status: done',
    '',
    '## Items',
    '',
    '- [x] already done',
    '',
  ].join('\n'), PLAN);
  const noItem = runDriftGate({ count: 46, failLimit: 45 });
  assert.equal(noItem.abandoned, false);
  assert.equal(noItem.reason, 'no-item');

  // No session at all: the gate never guesses a checklist into existence.
  registerSession(null);
  const noSession = runDriftGate({ count: 46, failLimit: 45 });
  assert.equal(noSession.abandoned, false);
  assert.equal(noSession.reason, 'no-session');
  registerSession({ id: 'drift-test' });
});

test('the failure crossing runs the gate through the manager and resets the pulse', async () => {
  const { ConversationManager } = await import('../app/conversation-manager.js');

  writeTracking(TASK, PLAN);
  const notices = [];
  const pulse = createTaskPulse({ limit: 1, failLimit: 2 });
  const manager = new ConversationManager({}, () => [], () => null, {
    log: () => {},
    pulse,
    onNotice: (kind, text, options) => notices.push({ kind, text, ...options }),
  });

  // Call 1: nothing crosses. Call 2: the wrap-up limit. Call 3: the failure limit.
  for (let i = 0; i < 2; i += 1) {
    manager.beginModelCall();
    assert.equal(manager.driftReport, null, `call ${i + 1} does not abandon anything`);
  }
  assert.deepEqual(notices.map((notice) => notice.code), ['pulse-limit'], 'only the wrap-up notice so far');

  manager.beginModelCall();

  assert.equal(manager.driftReport.abandoned, true, 'the third call crossed the failure limit');
  assert.equal(manager.driftReport.item, 'first item');
  assert.ok(notices.some((notice) => notice.code === 'pulse-failed'), 'the failure notice was raised');
  assert.ok(readTaskContent().includes(`- [x] first item — ${FAILED_ITEM_SUFFIX}`), 'the item was closed with the annotation');

  // Abandoning an item is finishing the stretch of work the budget paid for, so the count
  // starts again: the next item is not born already past its limits.
  assert.equal(manager.pulseStats().count, 0);
  assert.equal(manager.pulseStats().resetReason, 'drift-abandoned');
});

test('the turn ends when the gate fired, so the work lock moves to the next item', async () => {
  const { runTurn } = await import('../app/turn-runner.js');

  let called = 0;
  const session = {
    // The one field the runner reads to end the turn: the report the manager just wrote.
    driftReport: { abandoned: true, item: 'first item', next: 'second item' },
    contextWindow: { add: () => {}, request: () => [], estimatedTokensWith: () => 0 },
    getAbortSignal: () => null,
    maybeCompact: async () => ({ compacted: false }),
    notifyContextChange: () => {},
    notifyNotice: () => {},
    notifyRetry: () => {},
    notifyChunksChanged: () => {},
    log: () => {},
    beginModelCall: () => [],
    getTools: () => [],
    // A call that must never happen: the turn ends before the counted call is sent.
    callModel: async () => { called += 1; return { message: { content: 'unreachable' } }; },
    recordUsage: () => {},
    handleToolCalls: async () => false,
    handleFinalResponse: async () => {},
    resetPulse: () => {},
    formatFailure: (error) => String(error?.message ?? error),
  };

  const outcome = await runTurn(session, 'work the first item');

  assert.equal(outcome.ended, 'abandoned', 'the turn reports the abandonment as its ending');
  assert.equal(called, 0, 'no further call is spent on an item the checklist no longer holds');
});

test.after(() => {
  clearTaskPulse();
  fs.rmSync(root, { recursive: true, force: true });
});
