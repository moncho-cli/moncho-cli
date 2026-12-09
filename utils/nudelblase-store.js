import fs from 'fs';

import { writeFileVerified } from './file-io.js';
import { resolveProjectPath } from './path-safety.js';
import { SESSION_DIR } from './session-store.js';
import { normalizeAsset, normalizeQuery } from './nudelblase/model.js';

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

/**
 * Where each published asset's bytes actually live.
 *
 * The protocol carries a **route** (`/asset/<session>/<id>`, `noodles.md` §5.1), never a
 * filesystem path: a path is meaningless to the holder and leaks the agent's tree. So the route
 * is in the document and the path is here, in a sidecar the endpoint reads when a `GET` arrives.
 *
 * It is deliberately **not** cleared with the outbox. The outbox is delivery bookkeeping —
 * emptied once the holder has the asset — while the bytes must stay reachable for as long as a
 * reader may still fetch them (§5.3).
 */
export const FILES_FILE = 'nudelblase-files.json';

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
    query: Array.isArray(object?.query) ? object.query : [],
    state: object?.state && typeof object.state === 'object' ? object.state : { phase: 'unknown' },
    at: new Date().toISOString(),
  };
  writeFileVerified(boardPath(id, { dir }), `${JSON.stringify(board, null, 2)}\n`);
  return board;
}

/**
 * The board the holder last sent, or `null` when there is none.
 *
 * @returns {{id: string, assets: object[], query: object[], state: object, at: string}|null}
 */
export function readBoard(id, { dir = SESSION_DIR } = {}) {
  return readJson(boardPath(id, { dir }));
}

/**
 * What the agent has produced for the board, as `{assets: [...], query: [...]}`.
 *
 * Two lists, one file, and they are cleared differently on purpose. Assets are **delivery**:
 * once the holder has them they are forgotten. Queries are **state**: a query stays until the
 * holder answers it, so clearing the outbox must not forget one the agent is still waiting on.
 *
 * @returns {{assets: object[], query: object[]}}
 */
export function readOutbox(id, { dir = SESSION_DIR } = {}) {
  const stored = readJson(outboxPath(id, { dir }));
  return {
    assets: Array.isArray(stored?.assets) ? stored.assets : [],
    query: Array.isArray(stored?.query) ? stored.query : [],
  };
}

/** Write the outbox. */
function writeOutbox(id, outbox, { dir = SESSION_DIR } = {}) {
  const body = {
    assets: Array.isArray(outbox?.assets) ? outbox.assets : [],
    query: Array.isArray(outbox?.query) ? outbox.query : [],
  };
  writeFileVerified(outboxPath(id, { dir }), `${JSON.stringify(body, null, 2)}\n`);
  return body;
}

/**
 * Record one query the agent is asking the holder (`noodles.md` §6).
 *
 * Keyed by `id`, so re-asking the same query replaces rather than duplicates — which is what
 * lets an agent recover a `content` payload it missed (§6.3) by re-issuing the same id.
 *
 * @param {string} id the session
 * @param {object} query `{id?, kind, uri?, pattern?, deliver?, why?}`
 * @returns {object} the stored query
 */
export function appendQuery(id, query, { dir = SESSION_DIR } = {}) {
  const normalized = normalizeQuery({ state: 'requested', ...(query ?? {}) });
  const current = readOutbox(id, { dir });
  const query_ = current.query.filter((existing) => existing.id !== normalized.id);
  query_.push(normalized);
  writeOutbox(id, { assets: current.assets, query: query_ }, { dir });
  return normalized;
}

/** Forget the queries the holder has answered, keeping the ones still outstanding. */
export function clearAnsweredQueries(id, ids, { dir = SESSION_DIR } = {}) {
  const current = readOutbox(id, { dir });
  const answered = new Set((Array.isArray(ids) ? ids : []).map(String));
  const query = current.query.filter((entry) => !answered.has(String(entry.id)));
  writeOutbox(id, { assets: current.assets, query }, { dir });
  return query;
}/**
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
  writeOutbox(id, { assets, query: current.query }, { dir });
  return normalized;
}

/** Forget the delivered assets, so a later turn does not re-deliver what the holder has. */
export function clearOutbox(id, { dir = SESSION_DIR } = {}) {
  const current = readOutbox(id, { dir });
  writeOutbox(id, { assets: [], query: current.query }, { dir });
}

/** Project-relative path of the asset-file map. */
export function filesPath(id, { dir = SESSION_DIR } = {}) {
  return `${String(dir).replace(/\/+$/, '')}/${safeName(id)}/${FILES_FILE}`;
}

/** The `id -> {path, kind}` map, or `{}` when nothing has been published. */
export function readAssetFiles(id, { dir = SESSION_DIR } = {}) {
  const stored = readJson(filesPath(id, { dir }));
  const files = stored?.files;
  return files && typeof files === 'object' && !Array.isArray(files) ? files : {};
}

/**
 * Record where one published asset's bytes live.
 *
 * @param {string} id the session
 * @param {string} assetId the asset the route names
 * @param {{path: string, kind?: string}} entry the project-relative path and its kind
 * @returns {object} the whole map
 */
export function recordAssetFile(id, assetId, entry, { dir = SESSION_DIR } = {}) {
  const files = { ...readAssetFiles(id, { dir }) };
  const path = String(entry?.path ?? '').trim();
  if (!path) throw new Error('An asset file needs a path.');
  files[String(assetId)] = { path, ...(entry?.kind ? { kind: String(entry.kind) } : {}) };
  writeFileVerified(filesPath(id, { dir }), `${JSON.stringify({ files }, null, 2)}\n`);
  return files;
}

/**
 * Where one published asset's bytes are, or `null` when the route names nothing.
 *
 * @returns {{path: string, kind?: string}|null}
 */
export function assetFile(id, assetId, { dir = SESSION_DIR } = {}) {
  const entry = readAssetFiles(id, { dir })[String(assetId)];
  return entry && typeof entry.path === 'string' ? entry : null;
}

/**
 * The bytes one published asset's route promises, or `null` when there are none.
 *
 * This is the other half of `attach_asset`: the tool records where the file it wrote lives,
 * and the endpoint reads it back here when a `GET /asset/<session>/<id>` arrives
 * (`noodles.md` §5.1). The path is resolved through the project sandbox, so a recorded path
 * that tried to escape the tree is refused rather than served.
 *
 * @returns {{bytes: Buffer, kind?: string}|null}
 */
export function readAssetBytes(id, assetId, { dir = SESSION_DIR } = {}) {
  const entry = assetFile(id, assetId, { dir });
  if (!entry) return null;
  try {
    const absolute = resolveProjectPath(entry.path);
    if (!fs.existsSync(absolute)) return null;
    return { bytes: fs.readFileSync(absolute), ...(entry.kind ? { kind: entry.kind } : {}) };
    } catch {
      // An unreadable or unsafe path is a missing asset, never a served one.
      return null;
    }
  }

  /**
   * Does this conversation have a **board**?
   *
   * The board file is rewritten on every poll the endpoint answers, so its presence in the
   * session folder is what says a conversation was driven by a nudelblase rather than by a
   * person at a terminal (`docs/protocol/nudelblase-host`). It is a fact about the
   * conversation, not a flag anyone has to remember to set — which is why the session picker
   * can mark a board-driven row without the record having carried a field for it.
   *
   * Deliberately one `existsSync` and no parse: the picker asks it once per row while it draws.
   *
   * @param {string} id the session
   * @returns {boolean}
   */
  export function hasBoard(id, { dir = SESSION_DIR } = {}) {
    try {
      return fs.existsSync(resolveProjectPath(boardPath(id, { dir })));
    } catch {
      // An id that could not become a path names no board, and must never throw at the picker.
      return false;
    }
  }
