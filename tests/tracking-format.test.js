import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  TASK_TITLE, PLAN_TITLE, ITEMS_HEADING, STEPS_HEADING, NOTES_HEADING,
  STATUS_STATES, isCanonicalStatus, normalizeStatus, readTitle, extractNotes,
  entriesOf, renderTaskFile, renderPlanFile, validateTrackingFile,
  canonicalizeTrackingFile, trackingTemplate,
} from '../utils/tracking-format.js';
import { parseCheckboxItems } from '../utils/plan-file.js';
import { definition as updateTaskDefinition } from '../tools/update_task.js';
import { definition as writeFileDefinition } from '../tools/write_file.js';

/**
 * The canonical shape of the two tracking files.
 *
 * The files are authored by one tool, so their shape is a contract: title, a `status:`
 * line from a closed set, and one section of column-0 `- [ ]` entries. These cases fix
 * that contract, and the *upgrade* rule that makes it realistic — an inherited legacy
 * file is re-rendered instead of being rejected, so an operator's existing `task.md`
 * keeps working.
 */

test('the canonical status is one of four states, with the item in flight and the abandoned one named', () => {
  assert.deepEqual([...STATUS_STATES], ['pending', 'in progress', 'done', 'failed']);

  for (const good of ['pending', 'done', 'in progress', 'in progress: item two', 'Done', 'failed', 'FAILED']) {
    assert.equal(isCanonicalStatus(good), true, good);
  }
  for (const bad of ['', '   ', 'wip', 'started', null, undefined]) {
    assert.equal(isCanonicalStatus(bad), false, JSON.stringify(bad));
  }

  // A status is normalised into a canonical form, never left in a dialect.
  assert.equal(normalizeStatus(''), 'pending');
  assert.equal(normalizeStatus('DONE — every step verified'), 'done');
  assert.equal(normalizeStatus('FAILED — the drift gate abandoned the item'), 'failed');
  assert.equal(normalizeStatus('in progress: item one'), 'in progress: item one');
  assert.equal(normalizeStatus('in  progress:item one'), 'in progress: item one');
  assert.equal(normalizeStatus('in progress'), 'in progress');
  // An unrecognised status is kept verbatim: the tool reports it rather than
  // silently rewriting what a human typed.
  assert.equal(normalizeStatus('blocked on review'), 'blocked on review');
});

test('renderTaskFile writes the whole document, from whatever parts it is given', () => {
  const text = renderTaskFile({
    title: TASK_TITLE,
    status: 'in progress: item two',
    items: [{ text: 'item one', done: true }, 'item two'],
    notes: ['left off here'],
  });

  assert.ok(text.startsWith(`${TASK_TITLE}\n\nstatus: in progress: item two\n\n${ITEMS_HEADING}\n\n`));
  assert.ok(text.includes('- [x] item one'));
  assert.ok(text.includes('- [ ] item two'));
  assert.ok(text.includes(`\n${NOTES_HEADING}\n\n- left off here\n`));
  assert.ok(text.endsWith('\n'), 'a text file ends with a newline');

  // An empty list is still a valid document, never a bare heading.
  const empty = renderTaskFile({});
  assert.ok(empty.includes('status: pending'));
  assert.ok(empty.includes('- [ ] (no items recorded)'));
  // A placeholder is a placeholder: it is never re-rendered as a real entry.
  assert.equal(entriesOf(empty).length, 0);
});

test('renderPlanFile titles the plan with the item it is the plan for', () => {
  const fromItem = renderPlanFile({ item: { text: 'wire the store' }, steps: ['one', 'two'] });
  assert.ok(fromItem.startsWith('# wire the store\n'));
  assert.ok(fromItem.includes(`${STEPS_HEADING}\n\n- [ ] one\n- [ ] two\n`));
  assert.ok(!fromItem.includes(ITEMS_HEADING), 'a plan has steps, never items');

  // A plan with no item is still titled, so a file is never anonymous.
  assert.ok(renderPlanFile({}).startsWith(`${PLAN_TITLE}\n`));
});

test('validateTrackingFile reports each broken rule instead of throwing', () => {
  const canonical = renderTaskFile({ items: ['one'] });
  const ok = validateTrackingFile(canonical, { kind: 'task' });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.status, 'pending');
  assert.equal(ok.items.length, 1);

  const bare = validateTrackingFile('- [ ] one\n', { kind: 'task' });
  assert.equal(bare.ok, false);
  assert.equal(bare.problems.length, 3, 'no title, no status line, no section heading');
  assert.match(bare.problems[0], /# <title>/);
  assert.match(bare.problems[1], /status:/);
  assert.match(bare.problems[2], /## Items/);

  const dialect = validateTrackingFile(
    '# t\n\nstatus: started\n\n## Items\n\n  - [ ] indented\n* [ ] star\n- no checkbox here\n',
    { kind: 'task' },
  );
  assert.equal(dialect.ok, false);
  assert.ok(dialect.problems.some((p) => p.includes('"status: started"')), 'the status is named');
  assert.ok(dialect.problems.some((p) => p.includes('is indented')), 'indentation is named');
  assert.ok(dialect.problems.some((p) => p.includes('not "* [ ]"')), 'the marker is named');
});

test('a legacy file is upgraded, not rejected, so an operator keeps working', () => {
  const legacy = [
    '- [x] make sure the intent string is not repeated',
    '- [ ] deprecate the main task.md file',
    '',
    'status: in progress: deprecate the main task.md file',
  ].join('\n');

  const upgraded = canonicalizeTrackingFile('task', legacy);
  const checked = validateTrackingFile(upgraded, { kind: 'task' });

  assert.equal(checked.ok, true, `upgraded document must be canonical: ${checked.problems.join('; ')}`);
  assert.equal(checked.items.length, 2, 'no entry is lost in the upgrade');
  assert.deepEqual(checked.items.map((item) => item.done), [true, false]);
  assert.equal(checked.status, 'in progress: deprecate the main task.md file');
  assert.ok(upgraded.startsWith(`${TASK_TITLE}\n`), 'a bare list gains the title it was missing');

  // Upgrading is idempotent: a canonical document comes back byte-identical.
  assert.equal(canonicalizeTrackingFile('task', upgraded), upgraded);

  // An empty or missing file becomes the skeleton, not an error.
  assert.ok(validateTrackingFile(canonicalizeTrackingFile('task', null), { kind: 'task' })
    .problems.some((p) => p.includes('no items recorded')) === false);
  assert.equal(validateTrackingFile(canonicalizeTrackingFile('task', null), { kind: 'task' }).ok, true);
});

test('the human parts of a file survive the upgrade', () => {
  const withNotes = [
    '# My checklist',
    '',
    'status: pending',
    '',
    '## Items',
    '',
    '- [ ] one',
    '',
    '## Notes',
    '',
    '- a human remark',
    '- another one',
  ].join('\n');

  const checked = validateTrackingFile(withNotes, { kind: 'task' });
  assert.equal(checked.ok, true);
  assert.deepEqual(checked.notes, ['a human remark', 'another one']);
  assert.equal(readTitle(withNotes), '# My checklist');
  assert.deepEqual(extractNotes(withNotes), checked.notes);

  // And the notes and the title are rendered back out.
  const kept = canonicalizeTrackingFile('task', withNotes);
  assert.ok(kept.startsWith('# My checklist\n'));
  assert.ok(kept.includes('- a human remark'));
});

test('a wrapped entry keeps its whole text through a re-render', () => {
  // The bug this proves: an entry written across three lines came back as one line
  // ending mid-sentence, with no marker saying anything had been dropped.
  const wrapped = [
    '# Task list',
    '',
    'status: pending',
    '',
    '## Items',
    '',
    '- [ ] the first item is long and wraps onto',
    '      a second line and then a third one',
    '- [ ] the second item',
    '',
    '## Notes',
    '',
    '- a note that also wraps onto',
    '  its own continuation line',
  ].join('\n');

  const kept = canonicalizeTrackingFile('task', wrapped);
  assert.ok(
    kept.includes('- [ ] the first item is long and wraps onto a second line and then a third one'),
    'the whole entry text survives on one line'
  );
  assert.ok(kept.includes('- a note that also wraps onto its own continuation line'), 'and so does a wrapped note');
  assert.equal(kept.split('\n').filter((line) => /^- \[/.test(line)).length, 2, 'still exactly two items');

  // Re-rendering an already canonical document changes nothing: the fold is idempotent.
  assert.equal(canonicalizeTrackingFile('task', kept), kept);
});

test('a note is never folded into the item above it', () => {
  // The bug this proves: writing a checklist whose notes wrap glued the note text onto
  // the *last item*, so the item grew a sentence nobody wrote into it. The fold had no
  // boundary, so it ran past the blank line and the `## Notes` heading to the end of the
  // document. A continuation belongs to the entry above only while it is contiguous with
  // it; a blank line, a heading or any other line ends the entry.
  const polluted = [
    '# Task list',
    '',
    'status: in progress: the second item',
    '',
    '## Items',
    '',
    '- [x] the first item',
    '- [ ] the second item',
    '',
    '## Notes',
    '',
    '- a note that wraps onto',
    '  its own continuation line',
    '- another note',
  ].join('\n');

  const items = parseCheckboxItems(polluted);
  assert.deepEqual(
    items.map((item) => item.text),
    ['the first item', 'the second item'],
    'the items are the two items and nothing else',
  );
  assert.deepEqual(extractNotes(polluted), [
    'a note that wraps onto its own continuation line',
    'another note',
  ], 'the wrapped note stays a note, and the next note stays its own');

  // Through the canonicalizer the document round-trips unchanged: the note did not move.
  const kept = canonicalizeTrackingFile('task', polluted);
  assert.ok(kept.includes('- [ ] the second item\n'), 'the item ends where it ended');
  assert.ok(kept.includes('- a note that wraps onto its own continuation line'), 'the note survives as a note');
  assert.equal(kept.split('\n').filter((line) => /^- \[/.test(line)).length, 2, 'still exactly two items');
  assert.equal(canonicalizeTrackingFile('task', kept), kept, 'and the fix is idempotent');

  // A continuation directly under its own entry still folds, which is the behaviour the
  // guard must not cost: contiguity is the whole rule.
  const wrapped = [
    '# Task list',
    '',
    'status: pending',
    '',
    '## Items',
    '',
    '- [ ] an item that wraps onto',
    '      a second line',
    '- [ ] the next item',
  ].join('\n');
  assert.deepEqual(
    parseCheckboxItems(wrapped).map((item) => item.text),
    ['an item that wraps onto a second line', 'the next item'],
    'a contiguous continuation is still one entry',
  );
});

test('the template the model is shown is the shape the renderer really writes', () => {
  // One template, and one place it is taught: the `update_task` description — the schema the
  // provider is offered on every call. The system prompt deliberately does **not** quote it:
  // the shape is a rule the writer enforces and the renderer normalises, so a session cannot
  // author its way into a different document, and a third copy would only be a third text to
  // keep in step (docs/agent/task-tracking).
  const task = trackingTemplate('task');
  const plan = trackingTemplate('plan');

  assert.ok(task.startsWith(`${TASK_TITLE}\n\nstatus: <pending | in progress: <item> | done | failed>\n\n${ITEMS_HEADING}\n`));
  assert.ok(task.includes('- [ ] <one item>\n- [x] <a finished item>'));
  assert.ok(task.includes(`\n${NOTES_HEADING}\n\n- <an optional human note>`));

  // The plan is the same skeleton with the plan vocabulary and the item as its title.
  assert.ok(plan.startsWith('# <the item this plan is for>\n'));
  assert.ok(plan.includes(`${STEPS_HEADING}\n`));
  assert.ok(plan.includes('- [ ] <one step>'));
  assert.ok(!plan.includes(ITEMS_HEADING));

  // A file filled in from the template is canonical, so following the template is
  // enough to satisfy the contract the validator enforces.
  const filled = task
    .replace('status: <pending | in progress: <item> | done | failed>', 'status: in progress: item two')
    .replace('- [ ] <one item>', '- [ ] item one')
    .replace('- [x] <a finished item>', '- [x] item two')
    .replace('- <an optional human note>', '- a real note');
  const checked = validateTrackingFile(filled, { kind: 'task' });
  assert.equal(checked.ok, true, checked.problems.join('; '));
  assert.equal(checked.status, 'in progress: item two');
  assert.deepEqual(checked.items.map((item) => item.done), [false, true]);

  // The one text the model really reads quotes this template verbatim, so the two copies
  // cannot drift apart without failing here. The prompt is checked the other way round: it
  // must state the protocol and how to honour the pair, and must not restate the shape.
  const description = updateTaskDefinition.function.description;
  assert.ok(description.includes(task), 'the update_task description must carry the task template');
  assert.ok(description.includes(plan), 'the update_task description must carry the plan template');

  const prompt = fs.readFileSync(new URL('../config/prompt.md', import.meta.url), 'utf-8');
  assert.ok(!prompt.includes(task), 'the shipped prompt does not duplicate the task template');
  assert.ok(!prompt.includes(plan), 'the shipped prompt does not duplicate the plan template');
  assert.match(prompt, /do not compose them yourself/i, 'it says who owns the pair instead');
  assert.match(prompt, /re-rendered into the canonical document/i, 'and that a draft is normalised');
  assert.match(prompt, /`## Notes` is not the harness's/i, 'and that the notes are the human part');
});

test('the prompt tells the agent to record a decision as it is agreed', () => {
  // The protocol is only as good as the moment it is used: an agreement reached in
  // conversation has to become an item there and then, not after the code is written.
  const prompt = fs.readFileSync(new URL('../config/prompt.md', import.meta.url), 'utf-8');
  assert.ok(/record as you go/i.test(prompt), 'the prompt must state the record-as-you-agree rule');
  assert.ok(/the\s+moment it is agreed/.test(prompt), 'and it must say when: the moment it is agreed');
});

test('the prompt states the tracking rule without teaching a session path', () => {
  // The model cannot act on where the pair lives — the folder is named after a session
  // id it never sees, and a resumed conversation may sit in a different one — so the
  // prompt states the *rule* (the pair is not part of the project; `update_task` owns
  // it) and leaves the location to the tool, whose every reply reports the resolved
  // `taskFile`/`planFile` paths. A path here would be text the model can neither check
  // nor use, which is exactly the kind of instruction this file keeps out.
  const prompt = fs.readFileSync(new URL('../config/prompt.md', import.meta.url), 'utf-8');
  assert.doesNotMatch(prompt, /agent\/sessions/, 'the shipped prompt never names the sessions directory');
  assert.doesNotMatch(prompt, /session folder/i, 'nor describes the folder the pair sits in');
  assert.match(prompt, /(belong|belongs) to\s+the conversation/i, 'the rule it states instead: the pair is the conversation\'s');

  for (const description of [
    updateTaskDefinition.function.description,
    writeFileDefinition.function.description,
  ]) {
    assert.doesNotMatch(description, /agent\/sessions/, 'neither tool teaches the sessions directory');
    assert.doesNotMatch(description, /session folder/i);
  }
});