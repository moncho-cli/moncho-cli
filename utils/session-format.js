import { createHash } from 'node:crypto';
import { normalizeModelUsage } from './usage-stats.js';
import { isStamp, normalizeStamps } from './chunk-stamps.js';
import { normalizeItems } from './item-collapse.js';
import { runningVersion } from './session-version.js';

/**
 * The **shape** of a stored conversation.
 *
 * A session record is a dated, versioned JSON document holding the full context of a
 * conversation plus the metadata needed to list and resume it. This module owns that
 * shape and nothing else: `serializeSession()` builds it, `parseSession()` validates
 * it, and the small accessors read one field back. It touches no filesystem, so every
 * rule here is provable on a string.
 *
 * *Where* a record lives — the session folder, the migration from the older flat
 * layout, the directory scan — belongs to `utils/session-store.js`. The split keeps
 * both halves small enough to read at once.
 */

/** Bumped when the on-disk shape changes; older files are refused, not guessed. */
export const SESSION_FORMAT_VERSION = 1;

export class SessionStoreError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'SessionStoreError';
    this.code = code;
    this.details = details;
  }
}

/** A filesystem-safe, lexicographically sortable session id: `2026-02-14T10-30-00-000Z`. */
export function sessionId(date = new Date()) {
  const at = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(at.getTime())) {
    throw new SessionStoreError('INVALID_DATE', 'A valid Date is required to name a session.');
  }
  return at.toISOString().replace(/[:.]/g, '-');
}

/** How much of the session digest a provider is given: 32 hex characters (128 bits). */
export const SESSION_AFFINITY_KEY_LENGTH = 32;

/**
 * The **affinity key** of a conversation: a short, opaque digest of where it lives.
 *
 * A provider that caches a prompt prefix decides its cache by *conversation*, not by
 * request, so it needs one stable value per session. This is it, and it is deliberately a
 * **digest** rather than the folder itself: the provider receives a fixed-length opaque token
 * that reveals neither the timestamp nor the disk layout, while the same conversation hashes
 * to the same key on every run — including after a resume.
 *
 * Truncated to `SESSION_AFFINITY_KEY_LENGTH` hex characters: 128 bits, far past what a
 * collision between one install's sessions could reach, and well under the 256-character
 * bound OpenRouter puts on the value.
 *
 * Pure, so the rule is provable on a string: no clock, no filesystem, no environment.
 *
 * @param {string} source the conversation's folder, or any stable string naming it
 * @returns {string|null} the key, or `null` for an empty source
 */
export function sessionAffinityKey(source) {
  const text = typeof source === 'string' ? source.trim() : '';
  if (!text) return null;
  return createHash('sha256').update(text).digest('hex').slice(0, SESSION_AFFINITY_KEY_LENGTH);
}

/** Normalise the caller's data into the on-disk shape. */
export function serializeSession({
  id,
  createdAt = new Date(),
  updatedAt = null,
  model = null,
  mode = null,
  work = false,
  skin = null,
  cwd = null,
  chunks = [],
  stamps = null,
  items = null,
  stats = {},
  usage = {},
  taskContent = null,
  planContent = null,
  title = null,
  monchoVersion = undefined,
  upgradedFrom = undefined,
  upgradedAt = undefined,
} = {}) {
  const created = createdAt instanceof Date ? createdAt.toISOString() : String(createdAt);
  const updated = updatedAt instanceof Date
    ? updatedAt.toISOString()
    : (updatedAt == null ? created : String(updatedAt));

  if (!Array.isArray(chunks)) {
    throw new SessionStoreError('INVALID_CHUNKS', 'chunks must be an array.');
  }

  const record = {
    version: SESSION_FORMAT_VERSION,
    id: id ?? sessionId(new Date(created)),
    createdAt: created,
    updatedAt: updated,
    model,
    // The mode and the `work:on` lock sail with the conversation, so a resumed session
    // opens in the state it was left in (docs/interface/modes).
    mode: mode == null ? null : String(mode),
    work: Boolean(work),
    // The look the conversation was held in (`docs/interface/skins`). Presentation only:
    // it never reaches the model, but it does belong to the record — reopening a session
    // should reopen it in the colours it was written in. `null` means "not recorded",
    // which a resume leaves alone, while a name asks for that skin.
    skin: typeof skin === 'string' && skin.trim() ? skin.trim() : null,
    cwd,
    counts: {
      chunks: chunks.length,
      roles: countRoles(chunks),
    },
    stats: { ...stats },
    usage: normalizeModelUsage(usage),
    chunks: chunks.map((chunk) => ({ ...chunk })),
  };

  // The append time of each chunk, beside the chunks and never on them
  // (utils/chunk-stamps.js, docs/interface/session-stamps). Written only when a caller
  // supplies them, so a record without them is byte-for-byte what it always was — and a
  // file written before the field existed still parses, because the marks are optional.
  if (Array.isArray(stamps) && stamps.some(isStamp)) {
    record.stamps = normalizeStamps(stamps, record.chunks.length);
  }

  // The `task.md` item each chunk belongs to, beside the chunks and never on them
  // (utils/item-collapse.js, docs/context/item-collapse). Written only when the conversation
  // carries at least one attribution, so a record with nothing to say is byte-for-byte what it
  // always was — and a file written before the field existed still parses, because it is
  // optional. Without it a resumed conversation would come back with every chunk attributed to
  // nothing, and would therefore never collapse again.
  if (Array.isArray(items) && items.some((item) => typeof item === 'string' && item.trim() !== '')) {
    record.items = normalizeItems(items, record.chunks.length);
  }

  if (taskContent !== null) record.taskContent = taskContent;
  if (planContent !== null) record.planContent = planContent;

  // The conversation's shorthand title (`docs/interface/session-title`), derived from the
  // first user message. Written only when there is one, so a record with no title is
  // byte-for-byte what it always was and a file written before the field existed still
  // parses — the selector then falls back to the id, as it always did. Presentation and
  // identity only: it is never a chunk and never reaches the provider.
  if (typeof title === 'string' && title.trim()) record.title = title.trim();

  // The version that wrote this record (`docs/runtime/session-version`). Stamped on every
  // save, so the pin is always the build that produced the bytes on disk — never one that
  // passed through. `undefined` means "this is the running build", which is the normal
  // path; `/upgrade` passes the new pin explicitly, together with the audit line.
  const pin = typeof monchoVersion === 'string' && monchoVersion.trim()
    ? monchoVersion.trim()
    : runningVersion();
  record.monchoVersion = pin;
  if (typeof upgradedFrom === 'string' && upgradedFrom.trim()) {
    record.upgradedFrom = upgradedFrom.trim();
    record.upgradedAt = upgradedAt instanceof Date
      ? upgradedAt.toISOString()
      : String(upgradedAt ?? new Date().toISOString());
  }

  return record;
}

/** Chunk count per role, so a listing can describe a session without loading it. */
export function countRoles(chunks = []) {
  const roles = {};
  for (const chunk of chunks) {
    const role = chunk?.role || 'unknown';
    roles[role] = (roles[role] || 0) + 1;
  }
  return roles;
}

/** The pretty-printed JSON actually written to disk (trailing newline included). */
export function formatSession(session) {
  return `${JSON.stringify(session, null, 2)}\n`;
}

/** Parse and validate session file contents. Throws SessionStoreError on junk. */
export function parseSession(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new SessionStoreError('INVALID_JSON', `Session file is not valid JSON: ${error.message}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SessionStoreError('INVALID_SESSION', 'Session file must hold a JSON object.');
  }
  if (parsed.version !== SESSION_FORMAT_VERSION) {
    throw new SessionStoreError(
      'UNSUPPORTED_VERSION',
      `Session format ${parsed.version} is not supported (expected ${SESSION_FORMAT_VERSION}).`,
      { version: parsed.version },
    );
  }
  if (typeof parsed.id !== 'string' || !parsed.id) {
    throw new SessionStoreError('INVALID_SESSION', 'Session file is missing its id.');
  }
  if (!Array.isArray(parsed.chunks)) {
    throw new SessionStoreError('INVALID_SESSION', 'Session file is missing its chunks array.');
  }

  // The per-model usage table is optional: a session written before it existed
  // loads with an empty one instead of being refused, so an old conversation
  // stays resumable.
  parsed.usage = normalizeModelUsage(parsed.usage);
  return parsed;
}

/** The task.md content of a session, or null when not present. */
export function sessionTaskContent(session) {
  const parsed = parseSession(formatSession(session));
  return parsed.taskContent || null;
}

/** The implementation_plan.md content of a session, or null when not present. */
export function sessionPlanContent(session) {
  const parsed = parseSession(formatSession(session));
  return parsed.planContent || null;
}

/** The chunks to restore into a ContextWindow, validated. */
export function sessionChunks(session) {
  const parsed = parseSession(formatSession(session));
  return parsed.chunks.map((chunk) => ({ ...chunk }));
}

/**
 * The append times stored beside the session's chunks, index-aligned with them.
 *
 * A record written before the field existed answers one `null` per chunk, so every
 * later reader can index the list without a length check and the resumed conversation
 * shows no marks rather than a wrong time.
 */
export function sessionStamps(session) {
  const parsed = parseSession(formatSession(session));
  return normalizeStamps(Array.isArray(parsed.stamps) ? parsed.stamps : [], parsed.chunks.length);
}

/**
 * The `task.md` item each chunk of the session belongs to, index-aligned with the chunks
 * (`utils/item-collapse.js`, `docs/context/item-collapse`).
 *
 * A record written before the field existed answers one `NO_ITEM` (`null`) per chunk, so every
 * later reader can index the list without a length check, and re-attributing nothing is the safe
 * direction — a collapse needs an attribution to exist. What it must not do is answer "nothing"
 * for a record that *did* store attributions: that is what makes a resumed conversation
 * collapsible again.
 */
export function sessionItems(session) {
  const parsed = parseSession(formatSession(session));
  return normalizeItems(Array.isArray(parsed.items) ? parsed.items : [], parsed.chunks.length);
}

/** The per-model token table of a session, ready to seed a usage meter. */
export function sessionUsage(session) {
  return normalizeModelUsage(parseSession(formatSession(session)).usage);
}

/**
 * The stored intent mode of a session, or `null` when the record carries none.
 *
 * `null` and a junk mode are deliberately different answers: an old file written before
 * the mode existed restores **nothing** (the session keeps the state it opened with),
 * while a record that *does* carry a mode hands it back verbatim for
 * `createSessionMode()` to normalise — a corrupt value lands in `chat`, the read-only
 * fallback, and never silently in `work` (`docs/interface/modes`).
 *
 * @returns {{mode: string, work: boolean}|null}
 */
export function sessionModeState(session) {
  const parsed = parseSession(formatSession(session));
  if (parsed.mode == null) return null;
  return { mode: String(parsed.mode), work: Boolean(parsed.work) };
}

/**
 * The skin a session was held in, or `null` when the record carries none.
 *
 * `null` and a name are deliberately different: a file written before the field existed
 * restores **nothing**, so a resumed conversation keeps the look the process already has,
 * while a recorded name asks the front end to put that skin back on
 * (`docs/interface/skins`). Colour is presentation only — the value never reaches a chunk.
 */
export function sessionSkin(session) {
  const parsed = parseSession(formatSession(session));
  return typeof parsed.skin === 'string' && parsed.skin.trim() ? parsed.skin.trim() : null;
}

/**
 * The conversation's shorthand title, or `null` when the record carries none
 * (`docs/interface/session-title`).
 *
 * `null` is the honest answer for a file written before the field existed and for a
 * session whose title call has not landed yet: the selector then falls back to the id,
 * exactly as it always did, rather than showing an empty label.
 */
export function sessionTitle(session) {
  const parsed = parseSession(formatSession(session));
  return typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : null;
}

/**
 * The version that last wrote this session, or `null` when the record predates the pin
 * (`docs/runtime/session-version`).
 *
 * `null` is not a wildcard here: it means "nobody has claimed this conversation", which
 * every runtime may open, and the next save stamps it with whichever build wrote it.
 */
export function sessionMonchoVersion(session) {
  const parsed = parseSession(formatSession(session));
  return typeof parsed.monchoVersion === 'string' && parsed.monchoVersion.trim()
    ? parsed.monchoVersion.trim()
    : null;
}