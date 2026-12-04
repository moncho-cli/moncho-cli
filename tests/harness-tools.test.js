import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadTools } from '../utils/tool-loader.js';
import { registerSession, clearSession } from '../utils/host.js';
import { ensureTrackingFiles } from '../utils/tracking-store.js';
import { hasIntentParameter, parseToolArgs, getIntent, withIntentParameter } from '../utils/tool-schema.js';
import { execute as readFileExecute, wrapFileContent } from '../tools/read_file.js';
import { READ_MAX_LINES } from '../config/constants.js';
import { definition as writeDefinition, execute as writeFileExecute } from '../tools/write_file.js';
import { execute as updateTaskExecute, parseTaskItems, markItemDone, renderPlan } from '../tools/update_task.js';
import { execute as editFileExecute } from '../tools/edit_file.js';

/**
 * The tool contract and the file tools: the shared `intent` parameter, the read_file
 * delimiters, the verified atomic writes of write_file/edit_file and the task.md
 * protocol.
 *
 * The sandbox rules, the command-output document and the context machinery have their
 * own suites (tests/command-sandbox.test.js, tests/command-output-window.test.js,
 * tests/context-window.test.js); this file stays named after the contract it proves.
 */

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-harness-test-'));
process.chdir(root);

const TRACKING_ID = 'harness-tools';
const TRACKING_FOLDER = `agent/sessions/${TRACKING_ID}`;

/** Where a fixture really lives: a tracking name belongs to the session's own folder. */
function place(name) {
  const base = String(name).split('/').pop();
  const nested = String(name).includes('/');
  if (nested || !['task.md', 'implementation_plan.md'].includes(base)) return name;
  return `${TRACKING_FOLDER}/${base}`;
}

function writeFile(name, content) {
  const target = place(name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf-8');
}

function readFile(name) {
  return fs.readFileSync(place(name), 'utf-8');
}

/** The tracking pair lives in a session folder, so the task cases own one. */
function startSession() {
  registerSession({ id: TRACKING_ID });
  ensureTrackingFiles();
}

test.afterEach(() => {
  clearSession();
  fs.rmSync(path.join(root, 'agent'), { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Task.md item 6: the shared "intent" tool-call contract
// ---------------------------------------------------------------------------

test('every auto-loaded tool declares the required intent parameter', async () => {
  const { tools, toolFunctions } = await loadTools(() => {});
  assert.ok(tools.length >= 9, `expected the harness toolset, got ${tools.length}`);

  for (const tool of tools) {
    assert.ok(hasIntentParameter(tool), `${tool.function.name} is missing "intent"`);
    assert.equal(typeof toolFunctions[tool.function.name], 'function');
  }

  const names = tools.map((t) => t.function.name);
  for (const expected of ['read_file', 'hint_file', 'read_image', 'write_file', 'edit_file', 'write_plan_md', 'edit_plan_md', 'run_bash', 'run_npm', 'compact_context', 'update_task', 'grep', 'blob']) {
    assert.ok(names.includes(expected), `missing tool ${expected}`);
  }
});

test('write schema exposes path and stale-read acceptance criteria', () => {
  const description = writeDefinition.function.parameters.properties.path.description;
  assert.match(description, /relative path inside the project/);
  assert.match(description, /STALE_READ/);
  assert.match(description, /except tool-owned tracking files/);
  assert.match(description, /host-executable paths are refused/);
});

test('withIntentParameter keeps the original parameters and required list', () => {
  const params = withIntentParameter({
    properties: { path: { type: 'string' } },
    required: ['path']
  });
  assert.deepEqual(Object.keys(params.properties).sort(), ['intent', 'path']);
  assert.deepEqual(params.required, ['intent', 'path']);
});

test('the loader passes the intent to the result hook', async () => {
  writeFile('intent.txt', 'hello');
  const seen = [];
  const { toolFunctions } = await loadTools((name, result, intent) => seen.push({ name, result, intent }));

  const result = await toolFunctions.read_file(JSON.stringify({ path: 'intent.txt', intent: 'check the file exists' }));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].name, 'read_file');
  assert.equal(seen[0].intent, 'check the file exists');
  assert.ok(result.includes('hello'));
});

test('the hook is told whether the call failed, so the row can be marked', async () => {
  // A tool that answers a JSON failure keeps its own convention (`status: "error"`),
  // so the hook's flag is what lets the row end with a cross instead of a check.
  const seen = [];
  const { toolFunctions } = await loadTools((name, result, intent, info) => seen.push({ name, info }));

  // A handler that throws never returns a result, so the hook is told the failure
  // before the error travels on to the batch.
  await assert.rejects(() => toolFunctions.read_file(JSON.stringify({ path: 'missing.txt', intent: 'read a missing file' })));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].info.failed, true, 'a throwing call is a failed call');
  assert.match(seen[0].name, /read_file/);

  writeFile('present.txt', 'hello');
  await toolFunctions.read_file(JSON.stringify({ path: 'present.txt', intent: 'read a present file' }));
  assert.equal(seen[1].info.failed, false, 'a file that exists is a successful call');
});

test('missing intents are surfaced instead of silently dropped', () => {
  assert.equal(getIntent(parseToolArgs('{}')), '(no intent provided)');
  assert.equal(getIntent({ intent: '  spaced   out  ' }), 'spaced out');
  assert.equal(getIntent(parseToolArgs('')), '(no intent provided)');
});

// ---------------------------------------------------------------------------
// Task.md item 7: read_file delimiters
// ---------------------------------------------------------------------------

test('read_file wraps output in <file relative_path=...> tags', async () => {
  writeFile('tagged.txt', 'one\ntwo\nthree\n');

  const result = await readFileExecute({ path: './tagged.txt', lineNumbers: false });
  assert.match(result, /^<file relative_path="tagged\.txt" from=1 to=4 lines=4>\n/);
  assert.match(result, /\n<\/file>$/);
  assert.ok(result.includes('one\ntwo\nthree\n'));
});

test('read_file reports the paged line range and total', async () => {
  writeFile('paged.txt', Array.from({ length: 10 }, (_, i) => `l${i + 1}`).join('\n') + '\n');

  // offset 4 is line 4 and limit 3 returns lines 4..6 — the page and the tag are in the
  // same metric, so `from=4 to=6` really names the bytes below.
  const result = await readFileExecute({ path: 'paged.txt', offset: 4, limit: 3, lineNumbers: false });
  assert.match(result, /^<file relative_path="paged\.txt" from=4 to=6 lines=3\/11>\n/);
  assert.ok(result.includes('\nl4\nl5\nl6\n'));
});

test('read_file pages in lines, so the range it reports is the range it returned', async () => {
  // The item-63 bug: offset/limit were character counts while from/to were line numbers,
  // so a page of a long file was labelled with a line range it did not cover. Every line
  // here is the same length, so a character page and a line page cannot coincide.
  const lines = Array.from({ length: 40 }, (_, i) => `line ${String(i + 1).padStart(2, '0')} ${'x'.repeat(60)}`);
  writeFile('long.txt', `${lines.join('\n')}\n`);

  const page = await readFileExecute({ path: 'long.txt', offset: 9, limit: 2, lineNumbers: false });
  assert.match(page, /^<file relative_path="long\.txt" from=9 to=10 lines=2\/41>\n/);
  assert.ok(page.includes(lines[8]), 'line 9 is the first line of the page');
  assert.ok(page.includes(lines[9]), 'line 10 is the last line of the page');
  assert.ok(!page.includes(lines[7]), 'line 8 is not in it');
  assert.ok(!page.includes(lines[10]), 'line 11 is not in it');

  // A page of a whole line is a whole line: nothing is cut mid-line any more.
  const whole = await readFileExecute({ path: 'long.txt', offset: 40, limit: 1, lineNumbers: false });
  assert.ok(whole.includes(`${lines[39]}\n`), 'line 40 arrives complete, not truncated');
});

test('read_file keeps line numbers on by default', async () => {
  writeFile('numbered.txt', 'a\nb\n');
  const result = await readFileExecute({ path: 'numbered.txt' });
  assert.ok(result.includes('     1  a'));
  assert.ok(result.includes('     2  b'));
});

test('read_file supports a negative offset (lines from the end)', async () => {
  writeFile('tail.txt', 'abcdefghij');
  const result = await readFileExecute({ path: 'tail.txt', offset: -4, lineNumbers: false });
  assert.match(result, /^<file relative_path="tail\.txt" from=1 to=1 lines=1>\nabcdefghij\n<\/file>$/);

  // The metric is lines, so -2 names the last two lines — the first line of a one-line
  // file is never a character slice of it.
  writeFile('many.txt', 'l1\nl2\nl3\nl4\nl5');
  const fromBack = await readFileExecute({ path: 'many.txt', offset: -2, lineNumbers: false });
  assert.match(fromBack, /^<file relative_path="many\.txt" from=4 to=5 lines=2\/5>\nl4\nl5\n<\/file>$/);

  // Past the end is an empty page, never a clamp onto some other region.
  const past = await readFileExecute({ path: 'many.txt', offset: 99, lineNumbers: false });
  assert.match(past, /^<file relative_path="many\.txt" lines=0\/5>\n\n<\/file>$/);
});

test('wrapFileContent is a pure, testable formatter', () => {
  assert.equal(
    wrapFileContent({ relativePath: 'x.js', content: 'hi', from: 1, to: 1, lines: '1' }),
    '<file relative_path="x.js" from=1 to=1 lines=1>\nhi\n</file>'
  );
});

test('a bare read_file is capped and says so, and an explicit limit is never honoured past it', async () => {
  // The cap is the tool's own default, not a fixture: a file under it returns everything
  // and carries no `truncated`.
  writeFile('small.txt', 'only line');
  const small = await readFileExecute({ path: 'small.txt', lineNumbers: false });
  assert.match(small, /^<file relative_path="small\.txt" from=1 to=1 lines=1>\n/);
  assert.ok(!small.includes('truncated=true'), 'a file under the cap is not marked');

  // A file past the cap comes back as one page, marked, with the total still reported so
  // the model can page with offset instead of guessing at the size.
  const total = READ_MAX_LINES + 25;
  writeFile('huge.txt', Array.from({ length: total }, (_, i) => `line ${i + 1}`).join('\n'));

  const capped = await readFileExecute({ path: 'huge.txt', lineNumbers: false });
  assert.match(
    capped,
    new RegExp(`^<file relative_path="huge\\.txt" from=1 to=${READ_MAX_LINES} lines=${READ_MAX_LINES}/${total} truncated=true>`),
    'a bare read is one capped page, marked, with the total in the tag'
  );
  assert.ok(capped.includes('line 1\n'), 'the page starts at line 1');
  assert.ok(!capped.includes(`line ${READ_MAX_LINES + 1}\n`), 'the page stops at the cap');

  // An explicit limit past the cap is clamped to it — the cap is a ceiling, not a default.
  const greedy = await readFileExecute({ path: 'huge.txt', limit: READ_MAX_LINES + 500, lineNumbers: false });
  assert.match(greedy, new RegExp(`lines=${READ_MAX_LINES}/${total} truncated=true`));

  // A limit under the cap is honoured exactly, and it is the caller's page, not the cap's.
  const modest = await readFileExecute({ path: 'huge.txt', limit: 5, lineNumbers: false });
  assert.match(modest, new RegExp(`^<file relative_path="huge\\.txt" from=1 to=5 lines=5/${total}>`));
  assert.ok(!modest.includes('truncated=true'), 'an explicit limit is not the cap stopping the page');

  // The page continues where the cap stopped, so the model can read the rest.
  const rest = await readFileExecute({ path: 'huge.txt', offset: READ_MAX_LINES + 1, lineNumbers: false });
  assert.match(rest, new RegExp(`^<file relative_path="huge\\.txt" from=${READ_MAX_LINES + 1} to=${total} lines=25/${total}>`));
});

// ---------------------------------------------------------------------------
// write_file + edit_file: verified atomic writes
// ---------------------------------------------------------------------------

test('write_file reports verified success and rejects unsafe paths', async () => {
  const ok = JSON.parse(await writeFileExecute({ path: 'nested/out.txt', content: 'hello', intent: 'write fixture' }));
  assert.equal(ok.status, 'success');
  assert.equal(ok.verified, true);
  assert.equal(readFile('nested/out.txt'), 'hello');

  const bad = JSON.parse(await writeFileExecute({ path: '../escape.txt', content: 'nope' }));
  assert.equal(bad.status, 'error');
  assert.equal(bad.code, 'INVALID_PATH');
  assert.equal(fs.existsSync(path.join(path.dirname(root), 'escape.txt')), false);
});

test('edit_file applies a pasted diff and reports the structured success/error contract', async () => {
  writeFile('patch-tool.txt', 'a\nb\n');
  const good = [
    '--- a/patch-tool.txt',
    '+++ b/patch-tool.txt',
    '@@ -1,2 +1,2 @@',
    ' a',
    '-b',
    '+B'
  ].join('\n');

  const ok = JSON.parse(await editFileExecute({ path: 'patch-tool.txt', patchStr: good, intent: 'update fixture' }));
  assert.equal(ok.status, 'success');
  assert.equal(readFile('patch-tool.txt'), 'a\nB\n');

  // A diff that does not fit the file is refused, and the file is left alone.
  const bad = JSON.parse(await editFileExecute({
    path: 'patch-tool.txt',
    patchStr: good.replace('-b', '-Z'),
    intent: 'apply a diff that no longer fits',
  }));
  assert.equal(bad.status, 'error');
  assert.equal(bad.code, 'HUNK_MISMATCH');
  assert.equal(readFile('patch-tool.txt'), 'a\nB\n', 'the refused diff changed nothing');
});

// ---------------------------------------------------------------------------
// update_task: the task.md protocol
// ---------------------------------------------------------------------------

test('parseTaskItems/markItemDone handle the task.md checkbox syntax', () => {
  const content = ['create a TUI', 'status: not started', '', 'MVP', '- [ ] first item', '- [x] done item'].join('\n');
  const items = parseTaskItems(content);

  assert.equal(items.length, 2);
  assert.deepEqual(items.map((i) => i.done), [false, true]);
  assert.equal(items[0].text, 'first item');

  const updated = markItemDone(content, items[0], true);
  assert.ok(updated.includes('- [x] first item'));
  assert.ok(updated.includes('- [x] done item'), 'the other entry keeps its state');
  // The tick re-renders the canonical document (utils/tracking-format.js).
  assert.ok(updated.startsWith('# Task list\n'), 'the result is a canonical checklist');
});

test('renderPlan produces a resetable implementation_plan.md body', () => {
  const plan = renderPlan({ item: { text: 'conversation section' }, status: 'in progress', steps: ['wire renderer', 'verify'] });
  assert.ok(plan.startsWith('# conversation section'));
  assert.ok(plan.includes('status: in progress'));
  assert.ok(plan.includes('- [ ] wire renderer'));
});

test('update_task marks an item done, advances, and resets the plan', async () => {
  startSession();
  const taskContent = ['create a terminal UI', 'status: not started', '', 'MVP', '- [ ] item one', '- [ ] item two', '- [ ] item three'].join('\n');
  writeFile('task.md', taskContent);
  writeFile('implementation_plan.md', 'stale plan\n');

  const listed = JSON.parse(await updateTaskExecute({ action: 'list', intent: 'see progress' }));
  assert.equal(listed.progress.total, 3);
  assert.equal(listed.next, 'item one');

  const result = JSON.parse(await updateTaskExecute({
    action: 'complete',
    item: 'item one',
    steps: ['do the thing', 'run tests'],
    intent: 'mark item one done'
  }));

  assert.equal(result.status, 'success');
  assert.equal(result.completed, 'item one');
  assert.equal(result.next, 'item two');
  assert.equal(result.progress.done, 1);
  assert.equal(result.progress.pending, 2);

  assert.ok(readFile('task.md').includes('- [x] item one'));
  assert.ok(readFile('task.md').includes('status: in progress: item two'));

  const plan = readFile('implementation_plan.md');
  assert.ok(plan.startsWith('# item two'), 'the plan is reset for the next item');
  assert.ok(plan.includes('- [ ] do the thing'));
  assert.ok(!plan.includes('stale plan'));
});

test('update_task refuses ambiguous or unknown items without touching the files', async () => {
  startSession();
  writeFile('task.md', ['- [ ] alpha', '- [ ] alpha beta'].join('\n'));
  const before = readFile('task.md');

  const ambiguous = JSON.parse(await updateTaskExecute({ action: 'complete', item: 'alpha', intent: 'x' }));
  assert.equal(ambiguous.code, 'ITEM_NOT_FOUND');

  const unknown = JSON.parse(await updateTaskExecute({ action: 'complete', item: 'zzz', intent: 'x' }));
  assert.equal(unknown.code, 'ITEM_NOT_FOUND');

  assert.equal(readFile('task.md'), before);

  const byIndex = JSON.parse(await updateTaskExecute({ action: 'start', index: 2, steps: ['plan'], intent: 'start second' }));
  assert.equal(byIndex.status, 'success');
  assert.ok(readFile('implementation_plan.md').startsWith('# alpha beta'));
});

test('update_task reports a done task when nothing is pending', async () => {
  startSession();
  writeFile('task.md', ['- [ ] sole item'].join('\n'));
  const result = JSON.parse(await updateTaskExecute({ action: 'complete', item: 'sole item', intent: 'finish the list' }));
  assert.equal(result.next, null);
  assert.equal(result.taskStatus, 'done');
});

test('update_task add appends items, in order, and leaves the plan and the item in flight alone', async () => {
  startSession();
  writeFile('task.md', ['# Task list', '', 'status: in progress: current item', '', '## Items', '', '- [ ] current item', '- [x] finished item', '', '## Notes', '', '- a human note'].join('\n'));
  writeFile('implementation_plan.md', ['# current item', '', 'status: in progress', '', '## Steps', '', '- [ ] a step still in flight'].join('\n'));
  const planBefore = readFile('implementation_plan.md');

  const result = JSON.parse(await updateTaskExecute({
    action: 'add',
    items: ['a new item', 'another new item'],
    intent: 'record two agreed items',
  }));

  assert.equal(result.status, 'success');
  assert.deepEqual(result.added, ['a new item', 'another new item']);
  assert.equal(result.progress.total, 4);
  assert.equal(result.progress.done, 1, 'the finished item keeps its state');
  assert.equal(result.progress.pending, 3);

  const task = readFile('task.md');
  assert.ok(task.indexOf('- [ ] a new item') > task.indexOf('- [ ] current item'), 'the new items go to the end');
  assert.ok(task.indexOf('- [ ] another new item') > task.indexOf('- [ ] a new item'), 'in the order they were named');
  assert.ok(task.includes('- [x] finished item'), 'an existing entry is not disturbed');
  assert.ok(task.includes('status: in progress: current item'), 'the status line is carried through');
  assert.ok(task.includes('- a human note'), 'the notes survive the rewrite');

  // An append is not a new item taking over: `start` opens one, `add` only grows the list.
  assert.equal(result.planWritten, false);
  assert.equal(readFile('implementation_plan.md'), planBefore, 'the plan is untouched');
});

test('update_task add takes a single item, and refuses a call that names none', async () => {
  startSession();
  writeFile('task.md', ['- [ ] only item'].join('\n'));

  // One thing to add needs no array.
  const one = JSON.parse(await updateTaskExecute({ action: 'add', item: 'a lone item', intent: 'add one' }));
  assert.equal(one.status, 'success');
  assert.deepEqual(one.added, ['a lone item']);

  // Adding nothing is a refusal, never a no-op that reports success.
  const before = readFile('task.md');
  for (const args of [{}, { items: [] }, { items: ['   '] }, { item: '' }]) {
    const refused = JSON.parse(await updateTaskExecute({ action: 'add', ...args, intent: 'add nothing' }));
    assert.equal(refused.status, 'error', `add with ${JSON.stringify(args)} is refused`);
    assert.equal(refused.code, 'NOTHING_TO_ADD');
  }
  assert.equal(readFile('task.md'), before, 'a refused add changed nothing');
});
