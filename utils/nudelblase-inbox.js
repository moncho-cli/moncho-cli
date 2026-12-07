import fs from 'fs';
import path from 'node:path';

import { resolveProjectPath } from './path-safety.js';
import { SESSION_DIR } from './session-store.js';
import { clearAnsweredQueries, readOutbox } from './nudelblase-store.js';

/**
 * The **inbox**: what the holder answered, turned into something the agent can read
 * (`noodles.md` §6.1, §6.3).
 *
 * The agent asks; the holder answers on the next poll. The answer arrives as a `content`
 * member on the query, and this is the half that consumes it. It is deliberately
 * **deterministic** — no model call, no judgement — because the holder has already decided
 * what to send and the agent's job is only to store it and say where.
 *
 * The bytes are written into the session folder, and what enters the conversation is a
 * **short reference**, never the payload. That is the same rule the brief keeps (§5.3): a
 * large file injected whole would be re-sent on every later model call of the session, which
 * is the cost masking exists to avoid. The model reads the file when it wants it.
 *
 * Kept apart from `utils/nudelblase-store.js`, which is about *storage*; this module is about
 * the one transition from "the holder answered" to "the agent has it on disk".
 */

/** Where a received file lands, inside the session folder. */
export const INBOX_DIR = 'inbox';

/** The largest `content` this will write, so one answer cannot fill the disk. */
export const MAX_INBOX_BYTES = 8 * 1024 * 1024;

/** The one rule every path here obeys: a name is a name, never a path. */
function safeName(name) {
  const value = String(name ?? '').trim();
  if (!value || value.includes('/') || value.includes('\\') || value.includes('..')) {
    throw new Error(`Unsafe name: ${name}`);
  }
  return value;
}

/** Project-relative path of one received file. */
export function inboxPath(id, name, { dir = SESSION_DIR } = {}) {
  return `${String(dir).replace(/\/+$/, '')}/${safeName(id)}/${INBOX_DIR}/${safeName(name)}`;
}

/**
 * A filename for one answer, derived from the query id and the media type.
 *
 * Derived rather than chosen, for the reason message ids are derived
 * (`app/nudelblase-bridge.js#messageIdFor`): the same answer written twice must land on the
 * same file rather than accumulating copies.
 */
export function fileNameFor(queryId, contentType) {
  const type = String(contentType ?? '').toLowerCase();
  const extension = {
    'application/json': 'json',
    'application/pdf': 'pdf',
    'image/svg+xml': 'svg',
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'text/csv': 'csv',
    'text/markdown': 'md',
    'text/plain': 'txt',
  }[type] ?? (type.startsWith('text/') ? 'txt' : 'bin');
  return `${safeName(queryId)}.${extension}`;
}

/**
 * Write one answered query's bytes into the session folder.
 *
 * @param {string} id the session
 * @param {string} queryId the query the answer belongs to
 * @param {{base64?: string, text?: string, matches?: object[], contentType?: string, bytes?: number}} content
 * @returns {{path: string, bytes: number, contentType: string}|null} where it landed, or
 *   `null` when the answer carried nothing this could write
 */
export function writeInboxFile(id, queryId, content, { dir = SESSION_DIR } = {}) {
  if (!content || typeof content !== 'object') return null;

  // `text` is the friendlier form for text answers (§6.3); `base64` is the general one; and a
  // `match` answer carries `matches` — a list, not bytes, which is still worth writing down
  // because discovery is the whole point of that kind (§6.2).
  let buffer;
  if (typeof content.base64 === 'string' && content.base64.trim()) {
    buffer = Buffer.from(content.base64, 'base64');
  } else if (typeof content.text === 'string') {
    buffer = Buffer.from(content.text, 'utf-8');
  } else if (Array.isArray(content.matches)) {
    buffer = Buffer.from(`${JSON.stringify(content.matches, null, 2)}\n`, 'utf-8');
  } else {
    return null;
  }
  if (buffer.length > MAX_INBOX_BYTES) {
    throw new Error(`The answer is ${buffer.length} bytes, over the ${MAX_INBOX_BYTES} this will store.`);
  }

  const contentType = typeof content.contentType === 'string' && content.contentType.trim()
    ? content.contentType.trim()
    : (Array.isArray(content.matches) ? 'application/json' : 'application/octet-stream');
  const relative = inboxPath(id, fileNameFor(queryId, contentType), { dir });

  // Written with the bytes API rather than `writeFileVerified`, which takes a string: a
  // binary answer must not be round-tripped through UTF-8 on the way to disk.
  const absolute = resolveProjectPath(relative);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, buffer);
  return { path: relative, bytes: buffer.length, contentType };
}

/**
 * The note an answered query becomes, or `null` when there is nothing to say.
 *
 * A **reference**, not the payload: the path, the size and the type, so the model can decide
 * whether to read it. Injecting the bytes would spend the window on every later call.
 */
export function inboxMessage(query, saved) {
  const id = String(query?.id ?? '').trim();
  if (!id) return null;
  if (!saved) {
    return `The holder answered your query ${id}: ${query.state}`
      + `${query.detail ? ` — ${query.detail}` : ''}.`;
  }
  const what = query.kind === 'match' ? 'the matches' : 'the file';
  return `The holder answered your query ${id}: ${what} is at \`${saved.path}\``
    + ` (${saved.bytes} bytes, ${saved.contentType}). Read it with read_file when you need it.`;
}

/**
 * Consume every answered query, writing what arrived.
 *
 * **The answered list must be the merged one**, not the outbox: the outbox is the agent's own
 * record and it says `requested` forever, because nothing writes the holder's answer back
 * into it. The holder's answer lives on the board it sends, and
 * `app/nudelblase-endpoint.js#mergeQueryAnswers` is what folds the two together. Reading the
 * outbox here instead is the bug this parameter exists to prevent: every answer was skipped as
 * "still outstanding", the file was never written, and the agent spent a whole turn hunting
 * for bytes that had already arrived.
 *
 * A query still `requested` is left alone: the holder has not answered it yet, and it must
 * keep riding the reply until it does (§6). A query whose answer carried no bytes — a
 * `refused` — still yields a note, because the model must learn the outcome.
 *
 * @param {string} id the session
 * @param {{dir?: string, queries?: object[]}} [options] `queries` is the merged list
 * @returns {{saved: object[], messages: {queryId: string, text: string}[]}}
 */
export function collectAnswers(id, { dir = SESSION_DIR, queries = null } = {}) {
  const saved = [];
  const messages = [];
  const consumed = [];

  let list = [];
  try {
    list = Array.isArray(queries) ? queries : (readOutbox(id, { dir }).query ?? []);
  } catch {
    return { saved, messages };
  }

  for (const query of list) {
    if (!query || query.state === 'requested') continue;
    let file = null;
    try {
      file = writeInboxFile(id, query.id, query.content, { dir });
    } catch {
      // A file that cannot be written is reported by its absence, never by a throw: the note
      // below still tells the model the query was answered.
      file = null;
    }
    if (file) saved.push({ queryId: query.id, ...file });
    const text = inboxMessage(query, file);
    if (text) messages.push({ queryId: String(query.id), text });
    consumed.push(String(query.id));
  }

  // Retire what was just consumed. Without this an answered query would ride every reply
  // forever, the reply could never be empty again, and `204` — "nothing to add" — would be
  // unreachable (`noodles.md` §3.2). Only the answered ones go: an outstanding ask must keep
  // riding the poll until the holder answers it.
  if (consumed.length) clearAnsweredQueries(id, consumed, { dir });
  return { saved, messages };
}
