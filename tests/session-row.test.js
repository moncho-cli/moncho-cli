import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { paintSessionRow, paintSessionRows } from '../app/session-row.js';
import {
  describeSession, writeSession, listSessions, BOARD_BADGE,
} from '../utils/session-store.js';
import { writeBoard, hasBoard } from '../utils/nudelblase-store.js';
import { stripTags } from '../app/paint-tags.js';
import { choiceLines } from '../app/cli.js';
import { withTui } from './support/tui-harness.js';

/**
 * The session picker row (`docs/interface/commands`, `docs/interface/skins`).
 *
 * A stored conversation is listed under its date and, when a board drove it, among a person's
 * own conversations — where it reads exactly like one. Two things are proved here: a row a
 * board drove is **marked**, and the three parts a person reads a list *for* (the title, the
 * date, the badge) are painted, so the row is legible at a glance rather than a wall of
 * timestamps.
 *
 * The mark is a **badge, never a filter**: a conversation that silently disappeared from the
 * list would be indistinguishable from one that was lost, which is the rule the version lock
 * already follows (`docs/runtime/session-version`).
 */

const DIR = `agent/sessions-test-row-${process.pid}`;
const PLAIN = '2026-02-14T10-30-00-000Z';
const BOARDED = '2026-02-15T10-30-00-000Z';

const cleanup = () => fs.rmSync(DIR, { recursive: true, force: true });

const seed = () => {
  cleanup();
  writeSession({
    id: PLAIN,
    createdAt: new Date('2026-02-14T10:30:00.000Z'),
    chunks: [{ role: 'user', content: 'read the fixture' }],
    title: 'fix the paste bug',
  }, { dir: DIR });
  writeSession({
    id: BOARDED,
    createdAt: new Date('2026-02-15T10:30:00.000Z'),
    chunks: [{ role: 'user', content: 'chart the revenue' }],
    title: 'chart the revenue',
  }, { dir: DIR });
  // A board file is what says a conversation was driven by a nudelblase: the endpoint rewrites
  // it on every poll (`utils/nudelblase-store.js#hasBoard`).
  writeBoard(BOARDED, { id: BOARDED, assets: [], query: [] }, { dir: DIR });
};

test.before(seed);
test.after(cleanup);

test('hasBoard() tells a board-driven conversation apart from a plain one', () => {
  assert.equal(hasBoard(BOARDED, { dir: DIR }), true);
  assert.equal(hasBoard(PLAIN, { dir: DIR }), false);
  // An id that could not become a path names no board, and never throws at the picker.
  assert.equal(hasBoard('../escape', { dir: DIR }), false);
});

test('a board-driven row is marked with a badge, and the plain row is not', () => {
  const rows = listSessions({ dir: DIR });
  const boarded = rows.find((entry) => entry.id === BOARDED);
  const plain = rows.find((entry) => entry.id === PLAIN);

  // The plain row is unchanged apart from the board decision, so a person's own conversation
  // reads exactly as it always did.
  assert.doesNotMatch(describeSession(plain), /\[board\]/);
  assert.match(
    describeSession(boarded, undefined, { board: true }),
    new RegExp(`^\\${BOARD_BADGE[0]}?\\[board\\] chart the revenue — ${BOARDED} — `),
  );

  // The line CLI prints these rows through console.log, so the badge is plain text and
  // carries no blessed tag that would be printed literally there.
  assert.doesNotMatch(describeSession(boarded, undefined, { board: true }), /-fg\}/);
});

test('the painted row marks the badge and colours the title and the date', () => {
  const rows = listSessions({ dir: DIR });
  const boarded = rows.find((entry) => entry.id === BOARDED);
  const plain = rows.find((entry) => entry.id === PLAIN);

  const painted = paintSessionRow(boarded, { board: true });
  assert.match(painted, /\{bright-magenta-fg\}\{bold\}\[board\]\{\/bold\}\{\/bright-magenta-fg\}/, 'the badge is its own colour');
  assert.match(painted, /\{bright-white-fg\}\{bold\}chart the revenue\{\/bold\}\{\/bright-white-fg\}/, 'the title is bold and its own colour');
  assert.match(painted, /\{bright-cyan-fg\}\{bold\}2026-02-15 10:30\{\/bold\}\{\/bright-cyan-fg\}/, 'the date is bold and its own colour');

  // A row no board drove carries no badge, and the two forms agree on every visible glyph.
  const plainPainted = paintSessionRow(plain, { board: false });
  assert.doesNotMatch(plainPainted, /\[board\]/);
  assert.equal(stripTags(plainPainted), describeSession(plain));
  assert.equal(stripTags(painted), describeSession(boarded, undefined, { board: true }));
});

test('a title carrying braces cannot inject a blessed tag into the row', () => {
  // A title is model-written prose, so it may hold a brace. Unescaped, blessed would read it
  // as a tag and print nothing where the user's own text should be.
  const summary = {
    id: '2026-02-16T10-30-00-000Z',
    title: '{bold}not a tag{/bold}',
    createdAt: '2026-02-16T10:30:00.000Z',
    counts: { chunks: 1, roles: { user: 1 } },
  };
  const painted = paintSessionRow(summary);
  assert.match(painted, /\{open\}bold\{close\}/, 'the brace is escaped, not left as a tag');
  assert.equal(stripTags(painted).includes('{bold}not a tag{/bold}'), true, 'the title reads as the user wrote it');
});

test('paintSessionRows() reads each folder for the board mark', () => {
  const rows = paintSessionRows(listSessions({ dir: DIR }), { dir: DIR });
  assert.equal(rows.length, 2);
  // The listing is newest first, so the boarded row leads.
  assert.match(rows[0], /\[board\]/);
  assert.doesNotMatch(rows[1], /\[board\]/);
  // With no store to read, nothing is claimed to be a board — the honest answer.
  const blind = paintSessionRows(listSessions({ dir: DIR }));
  assert.equal(blind.some((row) => row.includes('[board]')), false);
});

test('an unreadable row is reported, never painted as a conversation', () => {
  fs.writeFileSync(`${DIR}/broken.json`, '{not json');
  const broken = listSessions({ dir: DIR }).find((entry) => entry.error);
  assert.ok(broken, 'the listing reports the broken record');
  assert.match(paintSessionRow(broken), /unreadable \(INVALID_JSON\)/);
  assert.doesNotMatch(paintSessionRow(broken), /-fg\}/, 'a broken row carries no colour');
  assert.equal(paintSessionRow(null), '');
  fs.rmSync(`${DIR}/broken.json`, { force: true });
});

test('the painted rows reach a picker modal with no tag leaking as text', async () => {
  await withTui(async (tui) => {
    const labels = paintSessionRows(listSessions({ dir: DIR }), { dir: DIR });
    const modal = tui.choose(labels, { title: 'Sessions' });
    await new Promise((resolve) => setImmediate(resolve));

    // The modal paints its own box, so its content is where a row really lands.
    const box = tui.screen.children.find((child) => child.picker);
    assert.ok(box, 'the picker modal opened');
    // Blessed writes a colour escape between two spans, so the row is read through them.
    const content = box.getContent().replace(/\x1b\[[\d;]*m/g, '');
    assert.match(content, /\[board\] chart the revenue/);
    assert.match(content, /fix the paste bug/);
    assert.match(content, /2026-02-15 10:30/);
    assert.doesNotMatch(content, /-fg\}/, 'no blessed tag leaked as text');
    assert.doesNotMatch(content, /bright-magenta/, 'the tag resolved instead of being printed');

    box.cancel();
    assert.equal(await modal, null);
  });
});

test('the line CLI prints a painted row as plain text, so no tag shows up as a word', () => {
  const rows = listSessions({ dir: DIR });
  const boarded = rows.find((entry) => entry.id === BOARDED);
  const painted = paintSessionRow(boarded, { board: true });

  // The CLI draws nothing, so the row it prints is the plain one: the same glyphs the
  // unpainted form carries, and not one blessed tag left to be read as a word.
  const lines = choiceLines([painted], { title: 'Sessions' });
  assert.equal(lines[1], `  1) ${describeSession(boarded, undefined, { board: true })}`);
  assert.doesNotMatch(lines.join('\n'), /-fg\}|\{bold\}|\{\/bold\}/, 'the CLI is handed no markup to print');
});
