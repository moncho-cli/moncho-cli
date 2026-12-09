import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  TITLE_MARKER,
  TITLE_MAX_CHARS,
  buildTitleMessages,
  parseTitleAnswer,
  pathTail,
  formatPathLabel,
  formatTerminalTitle,
  formatTitleNotice,
  firstUserMessage,
} from '../utils/session-title.js';
import { createTitleMaker } from '../app/title-maker.js';
import { createTitleHost } from '../app/title-host.js';
import { createSessionRecorder } from '../app/session-recorder.js';
import { writeSession, loadSession, listSessions, describeSession, sessionTitle } from '../utils/session-store.js';
import { withTui } from './support/tui-harness.js';

/**
 * A conversation's shorthand title (`docs/interface/session-title`).
 *
 * The id a session is stored under is precise and unreadable; the title is the other half —
 * a few words derived from the first user message, shown in the picker and painted as the
 * terminal window title. The three properties proven here are the three a person can feel:
 * the title is *about the first message*, it *survives a resume*, and it *never costs the
 * session anything* when the provider fails.
 */

const flush = () => new Promise((resolve) => setImmediate(resolve));

function tempDir(name) {
  const dir = `agent/sessions-title-${process.pid}-${name}`;
  fs.rmSync(dir, { recursive: true, force: true });
  return dir;
}

const cleanup = (dir) => fs.rmSync(dir, { recursive: true, force: true });

test('parseTitleAnswer() cleans a model answer into a label, and refuses an empty one', () => {
  assert.equal(parseTitleAnswer('Fix the paste bug'), 'Fix the paste bug');
  assert.equal(parseTitleAnswer('  "Fix the paste bug."  '), 'Fix the paste bug', 'quotes and a full stop go');
  assert.equal(parseTitleAnswer('Title: Fix the paste bug'), 'Fix the paste bug', 'a leading label goes');
  assert.equal(parseTitleAnswer('`Fix the paste bug`'), 'Fix the paste bug', 'backticks go');
  // The **first non-blank line** is the answer, which is the documented rule: a model that
  // writes a preamble and the title under it gives the preamble, so the prompt asks for the
  // title alone and the label strip above covers the `Title: …` shape.
  assert.equal(parseTitleAnswer('Fix the paste bug\nand some more'), 'Fix the paste bug', 'the first line wins');

  // Nothing usable is null, never an empty string: the two are different facts.
  assert.equal(parseTitleAnswer(''), null);
  assert.equal(parseTitleAnswer('   \n  '), null);
  assert.equal(parseTitleAnswer('...'), null, 'punctuation alone names nothing');
  assert.equal(parseTitleAnswer(null), null);

  // A label that does not fit is cut, and never past the cap.
  const long = parseTitleAnswer('a'.repeat(200));
  assert.ok(long.length <= TITLE_MAX_CHARS, `kept ${long.length} chars`);
  assert.ok(long.endsWith('…'));
});

test('buildTitleMessages() hands the model the first message verbatim and asks for a title only', () => {
  const messages = buildTitleMessages('  fix the paste bug please  ');
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, 'system');
  assert.match(messages[0].content, /short title only/i);
  assert.equal(messages[1].role, 'user');
  assert.match(messages[1].content, /fix the paste bug please/, 'the first message is quoted, not paraphrased');
});

test('pathTail() takes the last segment, and never a bare separator', () => {
  assert.equal(pathTail('/home/me/moncho-cli'), 'moncho-cli');
  assert.equal(pathTail('/home/me/moncho-cli/'), 'moncho-cli', 'a trailing slash is ignored');
  assert.equal(pathTail('C:\\work\\repo'), 'repo');
  assert.equal(pathTail('/'), '');
  assert.equal(pathTail(''), '');
});

test('formatTerminalTitle() composes MNCH - path[:branch] | title, and degrades honestly', () => {
  assert.equal(
    formatTerminalTitle({ title: 'fix the paste bug', pathTail: 'moncho-cli' }),
    `${TITLE_MARKER} - moncho-cli | fix the paste bug`,
  );
  assert.equal(
    formatTerminalTitle({ title: 'fix the paste bug', pathTail: 'moncho-cli', branch: 'main' }),
    `${TITLE_MARKER} - moncho-cli:main | fix the paste bug`,
    'the branch rides the path half, not the title half',
  );
  assert.equal(formatTerminalTitle({ title: 'fix it', pathTail: '' }), `${TITLE_MARKER} | fix it`);
  assert.equal(
    formatTerminalTitle({ title: 'fix it', pathTail: '', branch: 'main' }),
    `${TITLE_MARKER} - main | fix it`,
    'a branch with no tail is still a label',
  );
  assert.equal(formatTerminalTitle({ title: null, pathTail: 'moncho-cli' }), `${TITLE_MARKER} - moncho-cli`);
  assert.equal(formatTerminalTitle({ title: null, pathTail: '' }), null, 'nothing to paint is null, not a bare MNCH');
  assert.equal(formatTitleNotice({ title: 'fix it', pathTail: 'repo' }), `[Session] Title: ${TITLE_MARKER} - repo | fix it`);
  assert.equal(
    formatTitleNotice({ title: 'fix it', pathTail: 'repo', branch: 'main' }),
    `[Session] Title: ${TITLE_MARKER} - repo:main | fix it`,
  );
});

test('formatPathLabel() composes the tail and the branch, and names either one alone', () => {
  assert.equal(formatPathLabel({ pathTail: 'moncho-cli', branch: 'main' }), 'moncho-cli:main');
  assert.equal(formatPathLabel({ pathTail: 'moncho-cli' }), 'moncho-cli', 'no branch, no separator');
  assert.equal(formatPathLabel({ branch: 'moncho/s1' }), 'moncho/s1', 'a branch with no tail is still a label');
  // A detached or unborn HEAD names no branch, so a blank one must not leave a dangling `:`.
  assert.equal(formatPathLabel({ pathTail: 'repo', branch: '  ' }), 'repo');
  assert.equal(formatPathLabel({ pathTail: '', branch: '' }), '');
  assert.equal(formatPathLabel(), '', 'no facts at all names nothing');
});

test('firstUserMessage() takes the first user chunk with real text', () => {
  assert.equal(firstUserMessage([
    { role: 'system', content: 'you are moncho' },
    { role: 'user', content: 'the first thing' },
    { role: 'user', content: 'the second thing' },
  ]), 'the first thing');
  assert.equal(firstUserMessage([{ role: 'user', content: '   ' }]), null, 'a blank message names nothing');
  assert.equal(firstUserMessage([]), null);
  assert.equal(firstUserMessage(null), null);
});

test('createTitleMaker() asks the provider once and never throws on a bad answer', async () => {
  const seen = [];
  const maker = createTitleMaker({
    callModel: async (messages, options) => {
      seen.push({ messages, options });
      return { message: { content: '"Fix the paste bug."' } };
    },
  });
  assert.equal(await maker('paste a slash block'), 'Fix the paste bug');
  assert.equal(seen[0].options.systemPrompt, false, 'the agent prompt is opted out of');
  assert.match(seen[0].messages[1].content, /paste a slash block/);

  // A blank first message spends no call at all.
  let called = 0;
  const quiet = createTitleMaker({ callModel: async () => { called += 1; return { message: { content: 'x' } }; } });
  assert.equal(await quiet('   '), null);
  assert.equal(called, 0, 'nothing to name, nothing asked');

  // A throwing provider is reported, never thrown: the turn it rides on is not the title's.
  const lines = [];
  const failing = createTitleMaker({ callModel: async () => { throw new Error('provider down'); }, log: (l) => lines.push(l) });
  assert.equal(await failing('something'), null);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /provider down/);
});

test('the session record carries the title, and a record without one reads as before', () => {
  const dir = tempDir('record');
  try {
    writeSession({ id: 'with-title', chunks: [{ role: 'user', content: 'hi' }], title: 'fix the paste bug' }, { dir });
    writeSession({ id: 'no-title', chunks: [{ role: 'user', content: 'hi' }] }, { dir });

    assert.equal(sessionTitle(loadSession('with-title', { dir })), 'fix the paste bug');
    assert.equal(sessionTitle(loadSession('no-title', { dir })), null, 'a record with no title is null, never empty');

    // The listing carries it, so the picker shows it without loading the chunks.
    const list = listSessions({ dir });
    assert.equal(list.find((entry) => entry.id === 'with-title').title, 'fix the paste bug');
    assert.equal(list.find((entry) => entry.id === 'no-title').title, null);

    // The row leads with the title when there is one, and is unchanged when there is not.
    assert.match(describeSession(list.find((entry) => entry.id === 'with-title')), /^fix the paste bug — with-title — /);
    assert.match(describeSession(list.find((entry) => entry.id === 'no-title')), /^no-title — /);
  } finally {
    cleanup(dir);
  }
});

test('the recorder holds the title, writes it on every save, and clears it on rotate', () => {
  const dir = tempDir('recorder');
  try {
    const sessions = createSessionRecorder({ dir, id: 'rec-1' });
    assert.equal(sessions.title, null, 'a fresh conversation has no title yet');

    sessions.setTitle('fix the paste bug');
    assert.equal(sessions.title, 'fix the paste bug');
    sessions.save([{ role: 'user', content: 'hi' }]);
    assert.equal(sessionTitle(loadSession('rec-1', { dir })), 'fix the paste bug', 'the next save writes it');

    // A blank value clears rather than storing an empty label.
    sessions.setTitle('   ');
    assert.equal(sessions.title, null);

    // Adopting a conversation brings its title; rotating drops it.
    sessions.adopt('rec-2', { title: 'another conversation' });
    assert.equal(sessions.title, 'another conversation');
    sessions.rotate();
    assert.equal(sessions.title, null, 'a new conversation is not named after the old one');
  } finally {
    cleanup(dir);
  }
});

test('the title host names the host path and branch the runner reports, not the container cwd', async () => {
  const applied = [];
  const host = createTitleHost({
    makeTitle: async () => 'fix the paste bug',
    sessions: { id: 'h1', title: null, setTitle: () => {} },
    setTerminalTitle: (line) => applied.push(line),
    // Inside the container the cwd is the mount point, which names nothing.
    cwd: '/app',
    originPath: '/home/me/moncho-cli',
    branch: 'main',
  });

  host.maybeTitle([{ role: 'user', content: 'the paste bug' }]);
  await flush();
  await flush();
  assert.ok(
    applied.includes('MNCH - moncho-cli:main | fix the paste bug'),
    `the window names the checkout and branch, got ${JSON.stringify(applied)}`,
  );

  // With no runner facts the cwd is the truth, and no branch means no separator.
  const bare = [];
  const plain = createTitleHost({
    makeTitle: async () => 'a title',
    sessions: { id: 'h2', title: null, setTitle: () => {} },
    setTerminalTitle: (line) => bare.push(line),
    cwd: '/work/repo',
    originPath: null,
    branch: null,
  });
  plain.maybeTitle([{ role: 'user', content: 'anything' }]);
  await flush();
  await flush();
  assert.ok(bare.includes('MNCH - repo | a title'), `got ${JSON.stringify(bare)}`);
});

test('the title host names the conversation once, from the first message, and never blocks', async () => {
  const applied = [];
  const logged = [];
  let calls = 0;
  const host = createTitleHost({
    makeTitle: async (first) => { calls += 1; return `about ${first}`; },
    sessions: { id: 's1', title: null, setTitle: (t) => { applied.push(t); } },
    setTerminalTitle: (line) => applied.push(line),
    log: (line) => logged.push(line),
    cwd: '/work/moncho-cli',
    originPath: null,
    branch: null,
  });

  // The call is started and forgotten: the host returns before the title lands.
  host.maybeTitle([{ role: 'user', content: 'the paste bug' }]);
  assert.equal(host.pending, true);
  await flush();
  await flush();
  assert.equal(calls, 1);
  assert.ok(applied.includes('about the paste bug'), 'the record got the title');
  assert.ok(applied.includes('MNCH - moncho-cli | about the paste bug'), 'the window got the line');
  assert.match(logged[0], /\[Session\] Title: MNCH - moncho-cli \| about the paste bug/);

  // A later turn does not rename the conversation.
  host.maybeTitle([{ role: 'user', content: 'the paste bug' }, { role: 'user', content: 'something else' }]);
  await flush();
  assert.equal(calls, 1, 'the title is derived once');
});

test('the title host adopts a resumed title without spending a call, and survives a failure', async () => {
  const applied = [];
  let calls = 0;
  const resumed = createTitleHost({
    makeTitle: async () => { calls += 1; return 'should not be asked'; },
    sessions: { id: 's2', title: 'the title it was written with', setTitle: (t) => applied.push(t) },
    setTerminalTitle: (line) => applied.push(line),
    cwd: '/work/repo',
    originPath: null,
    branch: null,
  });
  resumed.maybeTitle([{ role: 'user', content: 'anything' }]);
  assert.equal(calls, 0, 'a resumed conversation already has a title');
  assert.ok(applied.includes('MNCH - repo | the title it was written with'));

  // A failing call leaves every sink alone, and is not retried on the next turn.
  const failing = createTitleHost({
    makeTitle: async () => { calls += 1; throw new Error('down'); },
    sessions: { id: 's3', title: null, setTitle: () => {} },
    setTerminalTitle: () => {},
    cwd: '/work/repo',
    originPath: null,
    branch: null,
  });
  failing.maybeTitle([{ role: 'user', content: 'first' }]);
  await flush();
  await flush();
  assert.equal(failing.title, null);
  failing.maybeTitle([{ role: 'user', content: 'first' }]);
  await flush();
  assert.equal(calls, 1, 'a failed attempt is not retried');
});

test('the TUI surface re-sets the terminal window title at runtime', async () => {
  await withTui(async (tui) => {
    assert.equal(tui.setTitle('MNCH - repo | fix the paste bug'), 'MNCH - repo | fix the paste bug');
    assert.equal(tui.screen.title, 'MNCH - repo | fix the paste bug', 'blessed holds the line');
    // A blank line is ignored rather than painted, so nothing is wiped by accident.
    assert.equal(tui.setTitle('   '), null);
    assert.equal(tui.screen.title, 'MNCH - repo | fix the paste bug');
  });
});
