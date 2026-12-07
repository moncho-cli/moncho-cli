import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  INBOX_DIR,
  MAX_INBOX_BYTES,
  collectAnswers,
  fileNameFor,
  inboxMessage,
  inboxPath,
  writeInboxFile,
} from '../utils/nudelblase-inbox.js';
import {
  appendQuery,
  clearAnsweredQueries,
  clearOutbox,
  readOutbox,
  writeBoard,
} from '../utils/nudelblase-store.js';
import { registerSession } from '../utils/host.js';
import { createNudelblaseEndpoint } from '../app/nudelblase-endpoint.js';
import { validateQueries } from '../utils/nudelblase/validate.js';
import { createNudelblase } from '../utils/nudelblase/model.js';

/**
 * The query channel's agent half (`docs/protocol/nudelblase-query`).
 *
 * The failure this exists for: the agent could ask the holder for a file and had no way to
 * receive it. The reply carried no `query` member at all, and nothing consumed an answer.
 *
 * A second failure, found in a live session and proved at the bottom of this file: the inbox
 * read the **outbox** to find answered queries, but the outbox is the agent's own record and
 * says `requested` forever — nothing writes the holder's answer back into it. The answer lives
 * on the board the holder sends. So every answer was skipped as "still outstanding", no file
 * was ever written, and the agent spent a whole turn hunting for bytes that had already
 * arrived.
 */

const DIR = `agent/sessions-test-query-${process.pid}`;
const ID = 'nud_query';

test.before(() => {
  fs.rmSync(DIR, { recursive: true, force: true });
});

test.after(() => {
  fs.rmSync(DIR, { recursive: true, force: true });
});

test('a query is recorded as requested and rides the outbox until it is answered', () => {
  appendQuery(ID, { id: 'q1', kind: 'fetch', uri: 'sha256:abc', deliver: 'content' }, { dir: DIR });

  const outbox = readOutbox(ID, { dir: DIR });
  assert.equal(outbox.query.length, 1);
  assert.equal(outbox.query[0].state, 'requested');
  assert.equal(outbox.query[0].deliver, 'content');
});

test('a query is keyed by id, so re-asking replaces rather than duplicating', () => {
  appendQuery(ID, { id: 'q2', kind: 'fetch', uri: 'a' }, { dir: DIR });
  appendQuery(ID, { id: 'q2', kind: 'fetch', uri: 'b' }, { dir: DIR });

  const query = readOutbox(ID, { dir: DIR }).query.filter((entry) => entry.id === 'q2');
  assert.equal(query.length, 1, 'the same id is one query');
  assert.equal(query[0].uri, 'b', 'and the later one wins');
});

test('clearing the outbox keeps an unanswered query, because a query is state not delivery', () => {
  // The distinction is the whole reason the two are cleared differently: an asset is handed
  // over once, a query rides every poll until the holder answers it.
  appendQuery(ID, { id: 'q3', kind: 'fetch', uri: 'x' }, { dir: DIR });
  clearAnsweredQueries(ID, [], { dir: DIR });

  assert.ok(readOutbox(ID, { dir: DIR }).query.some((entry) => entry.id === 'q3'),
    'an unanswered query survives');
});

test('an answered query is retired by id, so the reply can be empty again', () => {
  // Retired by **id**, not by state: the outbox never learns the state, because the holder's
  // answer arrives on the board and is never written back here.
  appendQuery(ID, { id: 'q4', kind: 'fetch', uri: 'x' }, { dir: DIR });
  appendQuery(ID, { id: 'q5', kind: 'fetch', uri: 'y' }, { dir: DIR });
  clearAnsweredQueries(ID, ['q5'], { dir: DIR });

  const ids = readOutbox(ID, { dir: DIR }).query.map((entry) => entry.id);
  assert.ok(ids.includes('q4'), 'the outstanding one stays');
  assert.ok(!ids.includes('q5'), 'the answered one is gone');
});

test('a base64 answer is written to the session folder and the bytes survive', () => {
  const written = writeInboxFile(ID, 'q6', {
    base64: Buffer.from('hello inbox').toString('base64'),
    contentType: 'text/plain',
  }, { dir: DIR });

  assert.equal(written.bytes, 11);
  assert.equal(written.contentType, 'text/plain');
  assert.match(written.path, new RegExp(`${INBOX_DIR}/q6\\.txt$`));
  assert.equal(fs.readFileSync(written.path, 'utf-8'), 'hello inbox');
});

test('a text answer is accepted too, because base64 is noise for text', () => {
  const written = writeInboxFile(ID, 'q7', { text: 'plain', contentType: 'text/plain' }, { dir: DIR });
  assert.equal(fs.readFileSync(written.path, 'utf-8'), 'plain');
});

test('a match answer is written too, because discovery is the point of that kind', () => {
  // A `match` carries a list rather than bytes, and dropping it meant the model learned *that*
  // it was answered and never *what* was found.
  const written = writeInboxFile(ID, 'q10', {
    matches: [{ uri: 'a.csv', line: 3 }, { uri: 'b.csv' }],
  }, { dir: DIR });

  assert.equal(written.contentType, 'application/json');
  assert.match(written.path, /q10\.json$/);
  assert.deepEqual(JSON.parse(fs.readFileSync(written.path, 'utf-8')), [
    { uri: 'a.csv', line: 3 },
    { uri: 'b.csv' },
  ]);
});

test('an answer with no bytes writes nothing rather than an empty file', () => {
  assert.equal(writeInboxFile(ID, 'q8', { contentType: 'text/plain' }, { dir: DIR }), null);
  assert.equal(writeInboxFile(ID, 'q8', null, { dir: DIR }), null);
});

test('an answer over the cap is refused rather than written', () => {
  const huge = Buffer.alloc(MAX_INBOX_BYTES + 1).toString('base64');
  assert.throws(
    () => writeInboxFile(ID, 'q9', { base64: huge }, { dir: DIR }),
    /over the/,
    'one answer cannot fill the disk',
  );
});

test('the filename is derived from the query and the type, so the same answer lands once', () => {
  assert.equal(fileNameFor('q1', 'application/json'), 'q1.json');
  assert.equal(fileNameFor('q1', 'text/csv'), 'q1.csv');
  assert.equal(fileNameFor('q1', 'application/octet-stream'), 'q1.bin');
  assert.equal(fileNameFor('q1', 'text/whatever'), 'q1.txt');
  // A name that tried to escape is refused, not sanitised.
  assert.throws(() => fileNameFor('../escape', 'text/plain'), /Unsafe name/);
});

test('the inbox path stays inside the session folder', () => {
  assert.equal(inboxPath('abc', 'f.txt', { dir: 'agent/sessions' }), 'agent/sessions/abc/inbox/f.txt');
  assert.throws(() => inboxPath('../escape', 'f.txt', { dir: 'agent/sessions' }), /Unsafe name/);
});

test('the note is a reference, never the payload', () => {
  const note = inboxMessage(
    { id: 'q1', kind: 'fetch', state: 'fulfilled' },
    { path: 'agent/sessions/x/inbox/q1.txt', bytes: 11, contentType: 'text/plain' },
  );
  assert.match(note, /agent\/sessions\/x\/inbox\/q1\.txt/, 'it names where the file is');
  assert.match(note, /read_file/, 'and says how to read it');
  assert.doesNotMatch(note, /hello inbox/, 'the bytes are not in the conversation');
});

test('an answer that carried no file still yields a note, because the outcome matters', () => {
  const note = inboxMessage({ id: 'q1', kind: 'fetch', state: 'refused', detail: 'too large' }, null);
  assert.match(note, /refused/);
  assert.match(note, /too large/);
});

test('collectAnswers writes what arrived and says so, skipping what is still outstanding', () => {
  const dir = `${DIR}-collect`;
  fs.rmSync(dir, { recursive: true, force: true });
  appendQuery(ID, { id: 'c1', kind: 'fetch', uri: 'x' }, { dir });
  appendQuery(ID, { id: 'c2', kind: 'fetch', uri: 'y' }, { dir });

  // The **merged** list, which is what the endpoint passes: the holder answered c2, so c2
  // carries the answer and c1 is still outstanding.
  const merged = [
    { id: 'c1', kind: 'fetch', uri: 'x', state: 'requested' },
    {
      id: 'c2',
      kind: 'fetch',
      uri: 'y',
      state: 'fulfilled',
      content: { base64: Buffer.from('bytes').toString('base64'), contentType: 'text/plain' },
    },
  ];

  const { saved, messages } = collectAnswers(ID, { dir, queries: merged });
  assert.equal(saved.length, 1, 'only the answered one produced a file');
  assert.equal(saved[0].queryId, 'c2');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].queryId, 'c2');
  assert.match(messages[0].text, /c2\.txt/);
  // And it is retired, so the next reply is not the same answer again: without this the reply
  // could never be empty and `204` would be unreachable (`noodles.md` §3.2).
  assert.deepEqual(readOutbox(ID, { dir }).query.map((q) => q.id), ['c1'], 'the answered one is gone');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the inbox reads the answer from the board, not the outbox, which never learns it', () => {
  // The regression. The outbox says `requested` forever — nothing writes the holder's answer
  // back into it — so an inbox that read the outbox skipped every answer as "still
  // outstanding", wrote no file, and left the agent to hunt for bytes that had already
  // arrived. The answer is on the board, and the merged list is what carries it.
  const dir = `${DIR}-regression`;
  fs.rmSync(dir, { recursive: true, force: true });
  appendQuery(ID, { id: 'r1', kind: 'fetch', uri: 'sha256:x' }, { dir });

  // The outbox still says requested...
  assert.equal(readOutbox(ID, { dir }).query[0].state, 'requested');

  // ...while the holder has answered on the board.
  const merged = [{
    id: 'r1',
    kind: 'fetch',
    uri: 'sha256:x',
    state: 'fulfilled',
    content: { text: 'the answer', contentType: 'text/plain' },
  }];

  const { saved, messages } = collectAnswers(ID, { dir, queries: merged });
  assert.equal(saved.length, 1, 'the answer is consumed, not skipped');
  assert.equal(messages.length, 1);
  assert.equal(fs.readFileSync(saved[0].path, 'utf-8'), 'the answer');
  assert.deepEqual(readOutbox(ID, { dir }).query, [], 'and the ask is retired');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('query_holder records a fetch ask in the outbox, and it rides the reply until answered', async () => {
  const dir = `${DIR}-tool`;
  fs.rmSync(dir, { recursive: true, force: true });
  registerSession({ id: ID, dir });
  clearOutbox(ID, { dir });
  const { execute } = await import('../tools/query_holder.js');

  const asked = JSON.parse(await execute({ kind: 'fetch', uri: 'sha256:abc123', why: 'the chart' }));
  assert.equal(asked.status, 'success');
  assert.equal(asked.query.kind, 'fetch');
  assert.equal(asked.query.state, 'requested');
  assert.equal(asked.query.uri, 'sha256:abc123');

  // The ask is in the outbox, which is what puts it on the next reply.
  const stored = readOutbox(ID, { dir }).query;
  assert.equal(stored.length, 1);
  assert.equal(stored[0].id, asked.query.id);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('asking the same thing twice is one query, so a re-ask recovers a missed answer', async () => {
  const dir = `${DIR}-again`;
  fs.rmSync(dir, { recursive: true, force: true });
  registerSession({ id: ID, dir });
  clearOutbox(ID, { dir });
  const { execute } = await import('../tools/query_holder.js');

  const first = JSON.parse(await execute({ kind: 'fetch', uri: 'sha256:same' }));
  const second = JSON.parse(await execute({ kind: 'fetch', uri: 'sha256:same' }));
  assert.equal(first.query.id, second.query.id, 'the id is derived from what is asked');
  assert.equal(readOutbox(ID, { dir }).query.length, 1, 'so the board holds one ask');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a match ask needs a pattern, and a fetch ask needs a uri', async () => {
  const dir = `${DIR}-needs`;
  fs.rmSync(dir, { recursive: true, force: true });
  registerSession({ id: ID, dir });
  const { execute } = await import('../tools/query_holder.js');

  // An ask the holder cannot act on is a turn spent for nothing, so it is refused here.
  const noPattern = JSON.parse(await execute({ kind: 'match' }));
  assert.equal(noPattern.status, 'error');
  assert.equal(noPattern.code, 'MISSING_PATTERN');

  const noUri = JSON.parse(await execute({ kind: 'fetch' }));
  assert.equal(noUri.status, 'error');
  assert.equal(noUri.code, 'MISSING_URI');

  const badKind = JSON.parse(await execute({ kind: 'sing' }));
  assert.equal(badKind.status, 'error');
  assert.equal(badKind.code, 'UNKNOWN_KIND');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a match ask carries the pattern, because discovery is what it is for', async () => {
  const dir = `${DIR}-match`;
  fs.rmSync(dir, { recursive: true, force: true });
  registerSession({ id: ID, dir });
  clearOutbox(ID, { dir });
  const { execute } = await import('../tools/query_holder.js');

  const asked = JSON.parse(await execute({ kind: 'match', pattern: 'revenue', why: 'find the numbers' }));
  assert.equal(asked.status, 'success');
  assert.equal(asked.query.kind, 'match');
  assert.equal(asked.query.pattern, 'revenue');
  assert.equal(asked.query.uri, undefined, 'a match names a pattern, not a uri');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the endpoint carries the outstanding query, and folds the holder answer onto it', () => {
  // The wire half: an ask the agent recorded has to reach the holder, and the holder's answer
  // has to come back onto the same query. Without the first the holder never learns what is
  // wanted; without the second the answer arrives and is dropped.
  const dir = `${DIR}-wire`;
  fs.rmSync(dir, { recursive: true, force: true });
  const endpoint = createNudelblaseEndpoint({
    loadSession: () => ({ chunks: [] }),
    inject: () => true,
    writeBoard: (id, object) => writeBoard(id, object, { dir }),
    readOutbox: (id) => readOutbox(id, { dir }),
    clearOutbox: (id) => clearOutbox(id, { dir }),
  });

  appendQuery(ID, { id: 'w1', kind: 'fetch', uri: 'sha256:wire' }, { dir });
  const board = createNudelblase({ id: ID, conversation: { messages: [] } });

  // The ask rides the reply, so the holder can see what is wanted.
  const asked = endpoint.answerOne(board, null);
  assert.equal(asked.status, 200);
  assert.equal(asked.body.query.length, 1);
  assert.equal(asked.body.query[0].id, 'w1');
  assert.equal(asked.body.query[0].state, 'requested');

  // The holder answers, and the answer is folded onto the ask it belongs to.
  const answered = endpoint.answerOne(
    createNudelblase({ id: ID, conversation: { messages: [] }, query: [{ id: 'w1', state: 'fulfilled' }] }),
    null,
  );
  assert.equal(answered.body.query[0].state, 'fulfilled', 'the answer wins');
  assert.equal(answered.body.query[0].uri, 'sha256:wire', 'and the ask itself is not rewritten');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the subject is required of the ask, not of the answer, so a holder can answer a fetch', () => {
  // A holder answering a fetch sends `{id, state}` — it has no reason to repeat the uri it was
  // asked about. Requiring the uri of the answer refused every answer, which meant no holder
  // could ever fulfil a fetch. The requirement belongs to the ask.
  const asking = validateQueries([{ id: 'a1', kind: 'fetch', state: 'requested' }]);
  assert.equal(asking.ok, false, 'an ask with no uri is still incomplete');
  assert.ok(asking.issues.some((i) => i.code === 'MISSING_URI'));

  const answering = validateQueries([{ id: 'a1', kind: 'fetch', state: 'fulfilled' }]);
  assert.equal(answering.ok, true, 'the answer needs no subject of its own');
});
