import fs from 'fs';

import { writeFileVerified } from './file-io.js';
import { resolveProjectPath } from './path-safety.js';
import { SESSION_DIR } from './session-store.js';
import { normalizeAsset } from './nudelblase/model.js';

/**
 * The board, on disk, between the endpoint and the bubble (`docs/protocol/nudelblase-assets`).
 *
 * The endpoint runs in the **parent** process and the bubble runs in a **child** it spawns
 * (`app/bubble-runner.js`), so the two cannot share a registry: whatever the agent must know
 * about the board has to travel through the filesystem.
 *
 * Two files, one per direction, both inside the session folder so a conversation carries its
 * own board:
 *
 *     agent/sessions/<id>/nudelblase.json      the board as the holder sent it
 *     agent/sessions/<id>/nudelblase-out.json  what the agent produced
 *
 * The inbound file is what stops an agent asked "what assets are in the nudelblase?" from
 * going to look in the project folder: the answer is in the file, and the tool that reads it
 * says so (`tools/read_nudelblase.js`).
 *
 * Neither file is conversation: they are the *board*, and they never enter `context.json`.
 * An asset the agent produced is delivered by the endpoint on the next poll and merged by the
 * holder, which is idempotent because assets key on `id` (`noodles.md` §3.3).
 */

/** The board as the holder sent it. */
export const BOARD_FILE = 'nudelblase.json';

/** What the agent produced for the board. */
export const OUTBOX_FILE = 'nudelblase-out.json';

/** Project-relative path of the inbound board. */
export function boardPath(id, { dir = SESSION_DIR } = {}) {
  return `${String(dir).replace(/\/+$/, '')}/${safeName(id)}/${BOARD_FILE}`;
}

/** Project-relative path of the outbound board. */
export function outboxPath(id, { dir = SESSION_DIR } = {}) {
  return `${String(dir).replace(/\/+$/, '')}/${safeName(id)}/${OUTBOX_FILE}`;
}

/** The one rule both paths obey: an id is a name, never a path. */
function safeName(id) {
  const name = String(id ?? '').trim();
  if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) {
    throw new Error(`Unsafe session id: ${id}`);
  }
  return name;
}

/** Read one JSON file, or `null` when it is absent or unreadable. */
function readJson(relative) {
  try {
    const absolute = resolveProjectPath(relative);
    if (!fs.existsSync(absolute)) return null;
    const parsed = JSON.parse(fs.readFileSync(absolute, 'utf-8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    // A board that cannot be read is not a failure the caller must handle: the agent is told
    // there is nothing rather than being handed a half-parsed object.
    return null;
  }
}

/**
 * Record the board the holder just sent.
 *
 * Called by the endpoint on every POST, so the child reads the board as it was on the turn
 * that started — not as it was when the process booted.
 *
 * @param {string} id the session
 * @param {object} object the nudelblase as received
 * @returns {object} what was written
 */
export function writeBoard(id, object, { dir = SESSION_DIR } = {}) {
  const board = {
    id: String(object?.id ?? id),
    assets: Array.isArray(object?.assets) ? object.assets : [],
    requests: Array.isArray(object?.requests) ? object.requests : [],
    state: object?.state && typeof object.state === 'object' ? object.state : { phase: 'unknown' },
    at: new Date().toISOString(),
  };
  writeFileVerified(boardPath(id, { dir }), `${JSON.stringify(board, null, 2)}\n`);
  return board;
}

/**
 * The board the holder last sent, or `null` when there is none.
 *
 * @returns {{id: string, assets: object[], requests: object[], state: object, at: string}|null}
 */
export function readBoard(id, { dir = SESSION_DIR } = {}) {
  return readJson(boardPath(id, { dir }));
}

/**
 * What the agent has produced for the board, as `{assets: [...]}`.
 *
 * @returns {{assets: object[]}}
 */
export function readOutbox(id, { dir = SESSION_DIR } = {}) {
  const stored = readJson(outboxPath(id, { dir }));
  return { assets: Array.isArray(stored?.assets) ? stored.assets : [] };
}

/** Write the outbox. */
function writeOutbox(id, outbox, { dir = SESSION_DIR } = {}) {
  const body = { assets: Array.isArray(outbox?.assets) ? outbox.assets : [] };
  writeFileVerified(outboxPath(id, { dir }), `${JSON.stringify(body, null, 2)}\n`);
  return body;
}

/**
 * Attach one asset to the board.
 *
 * Keyed by `id`, so producing the same asset twice replaces rather than duplicates — which is
 * what keeps the holder's merge idempotent when the endpoint re-sends what it already
 * delivered (`noodles.md` §3.3).
 *
 * @param {string} id the session
 * @param {object} asset `{id?, kind?, uri, label?, source?}` — `source` defaults to `agent`
 * @returns {object} the stored asset
 */
export function appendAsset(id, asset, { dir = SESSION_DIR } = {}) {
  const normalized = normalizeAsset({ source: 'agent', ...(asset ?? {}) });
  const current = readOutbox(id, { dir });
  const assets = current.assets.filter((existing) => existing.id !== normalized.id);
  assets.push(normalized);
  writeOutbox(id, { assets }, { dir });
  return normalized;
}

/** Forget the outbox, so a later turn does not re-deliver assets the holder already has. */
export function clearOutbox(id, { dir = SESSION_DIR } = {}) {
  writeOutbox(id, { assets: [] }, { dir });
}
