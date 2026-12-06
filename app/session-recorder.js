import {
  sessionId,
  sessionPath,
  serializeSession,
  writeSession,
  listSessions,
  loadSession,
  latestSession,
  describeSession,
  SESSION_DIR,
} from '../utils/session-store.js';
import { writeConversationLog } from '../utils/conversation-log-store.js';
import { getSessionTaskContent, getSessionPlanContent } from '../utils/host.js';
import { runningVersion } from '../utils/session-version.js';
import { maskChunks } from '../utils/secret-mask.js';

/**
 * Keeps the conversation being had on disk (task.md item 3).
 *
 * The recorder owns the *current* session: its id, when it started and the
 * model it is talking to. `save(chunks)` snapshots the live context window —
 * every chunk, verbatim — into `agent/sessions/<id>/context.json`, the record
 * inside the conversation's own folder, so a conversation can be listed,
 * inspected and picked up again later (`/sessions`).
 *
 * It is deliberately dumb about *when* to save: the host loop calls `save()` at
 * the moments that matter (after each turn, before exiting).
 */

/** The state a fresh conversation opens with: no stored mode, no lock. */
const NO_STATE = Object.freeze({ mode: null, work: false });

export function createSessionRecorder({
  dir = SESSION_DIR,
  model = null,
  stateOf = null,
  // The look in force, read live on every save like `stateOf`: a skin applied halfway
  // through a conversation is the one the record carries (`docs/interface/skins`).
  skinOf = null,
  cwd = process.cwd(),
  now = () => new Date(),
  id = null,
  createdAt = null,
} = {}) {
  const startedAt = now();
  let sessionId_ = id || sessionId(startedAt);
  // The session's original creation date: a resumed conversation keeps it, so the
  // file keeps saying when the conversation started (not when it was reopened).
  let created = createdAt ? new Date(createdAt) : startedAt;
  if (Number.isNaN(created.getTime())) created = startedAt;
  let savedAt = null;
  let saves = 0;
  // The conversation's shorthand title (`docs/interface/session-title`), derived from the
  // first user message. Host state, read on every save like the mode and the skin, so a
  // title that lands mid-session is written by the very next save. `null` until then, and
  // a record with no title is byte-for-byte what it always was.
  let title_ = null;
  // The version this recorder writes into every save (`docs/runtime/session-version`).
  // `undefined` means "stamp the running build", which is the normal path; `/upgrade`
  // hands over the new pin so the saves that follow it keep the new version instead of
  // silently re-stamping the old one.
  let version_;

  return {
    get id() {
      return sessionId_;
    },
    dir,
    model,
    /** The version this recorder writes into every save (`docs/runtime/session-version`). */
    get monchoVersion() {
      return version_ ?? runningVersion();
    },
    get startedAt() {
      return created.toISOString();
    },
    get path() {
      return sessionPath(sessionId_, { dir });
    },
    get saves() {
      return saves;
    },
    get savedAt() {
      return savedAt;
    },
    /** The shorthand title this recorder will write, or `null` before one is derived. */
    get title() {
      return title_;
    },
    /**
     * Set the conversation's shorthand title (`docs/interface/session-title`).
     *
     * The title is derived once, from the first user message, and then belongs to the
     * conversation: it is written by every later save and read back on resume. A blank or
     * missing value clears it rather than storing an empty string, so the selector falls
     * back to the id instead of showing a blank label.
     */
    setTitle(next) {
      title_ = typeof next === 'string' && next.trim() ? next.trim() : null;
      return title_;
    },
    /**
     * Continue an existing session instead of starting a new one.
     *
     * Resuming a conversation must keep saving into the file it came from —
     * otherwise every `/sessions` fork leaves a stray file behind and the one the
     * user picked stops being updated.
     *
     * @param {string} nextId the resumed session id
     * @param {object} [extra] `{ createdAt, model }` taken from the session file
     */
    adopt(nextId, { createdAt: created_ = null, model: adoptedModel = undefined, pin = undefined, title = undefined } = {}) {
      if (nextId == null || String(nextId).trim() === '') {
        throw new Error('adopt() requires a session id.');
      }
      sessionId_ = String(nextId).trim();
      if (created_) {
        const at = new Date(created_);
        if (!Number.isNaN(at.getTime())) created = at;
      }
      if (adoptedModel !== undefined && adoptedModel !== null) model = adoptedModel;
      // The pin travels with the identity, because `save()` writes it on every save
      // (`docs/runtime/session-version`). Without this an upgrade would be undone by the
      // very next save: the folder would be new and the pin old again.
      if (pin !== undefined) version_ = pin;
      // The title travels with the identity, like the pin: a resumed conversation already
      // has one, and adopting its id without its title would leave the window title and
      // the picker row naming the conversation the process just left
      // (`docs/interface/session-title`). `undefined` means "the caller did not say", so
      // an ordinary adopt leaves whatever title is in hand alone.
      if (title !== undefined) title_ = typeof title === 'string' && title.trim() ? title.trim() : null;
      savedAt = null;
      return sessionId_;
    },
    /**
     * Start a fresh conversation: a new id, a new start date, no saved state.
     *
     * This is the counterpart of `adopt()` and it is deliberately the *identity* half
     * alone — it does not touch the context window, the usage table or the view, because
     * those belong to the host that drives them (`/new` clears the window and the
     * accounting table itself, then rotates the recorder through here).
     *
     * The session already on disk is left exactly where it is: `/new` opens a *second*
     * conversation beside the first, and `/sessions` still lists the first.
     *
     * @returns {string} the new session id
     */
      rotate() {
        const at = now();
        created = at;
        savedAt = null;
        // A new conversation has no title yet: the one just left belonged to the old id,
        // and carrying it would name the fresh session after the previous one
        // (`docs/interface/session-title`).
        title_ = null;
        sessionId_ = sessionId(at);
        return sessionId_;
      },
    /**
     * Snapshot `chunks` into the session file.
     *
     * @param {any[]} chunks the live context window contents
     * @param {object} [extra] extra metadata (`stats`, `reason`, …)
     * @returns {object} the written record (see utils/session-store.js#writeSession)
     */
    save(chunks = [], extra = {}) {
      const at = now();
      const state = typeof stateOf === 'function' ? (stateOf() || NO_STATE) : NO_STATE;
      // The look is read *live*, exactly like the mode: the user may apply a skin halfway
      // through a conversation, and the file must record the one that was on when it was
      // last saved (`docs/interface/skins`). Presentation only — it never reaches a chunk.
      const skin = typeof skinOf === 'function' ? (skinOf() || null) : null;

      // The tracking files the session owns, read through the host registry.
      const taskContent = getSessionTaskContent();
      const planContent = getSessionPlanContent();

      // Nothing secret is persisted (utils/secret-mask.js#maskChunks). The tool boundary
      // already masked every tool result before it became a chunk, but the window also
      // holds the two sources that never pass it — the user's own message and the
      // assistant's reply — so the file would otherwise keep a pasted key in the clear
      // (docs/context/secret-masking). Masking here, once, covers the record and the
      // history alike; the *live* window is untouched, because `maskChunks()` copies
      // only the entries whose content really changed.
      const stored = maskChunks(chunks);
      // The journal is a *different* list (the uncompacted history), so it is masked on its
      // own: reusing `stored` here would silently swap the history for the window.
      const journal = maskChunks(Array.isArray(extra.journal) ? extra.journal : chunks);
      const record = writeSession(
        serializeSession({
          id: sessionId_,
          createdAt: created,
          updatedAt: at,
          model,
          mode: state.mode ?? null,
          work: Boolean(state.work),
          skin,
          cwd,
          monchoVersion: version_,
          chunks: stored,
          // The append time of each chunk, index-aligned with them and never on a
          // chunk: the chunks are sent to the provider verbatim (utils/chunk-stamps.js,
          // docs/interface/session-stamps). Absent for a caller that only knows the window.
          stamps: Array.isArray(extra.stamps) ? extra.stamps : null,
          // The `task.md` item each chunk belongs to, index-aligned with them and never on a
          // chunk (utils/item-collapse.js, docs/context/item-collapse). It is carried in the
          // record so a resumed conversation can still collapse a solved section; absent for a
          // caller that only knows the window.
          items: Array.isArray(extra.items) ? extra.items : null,
          stats: extra.stats || {},
          usage: extra.usage || {},
            taskContent,
            planContent,
            // The shorthand title, read *live* on every save like the mode and the skin
            // (`docs/interface/session-title`): the title call lands asynchronously, so the
            // save that follows it is what puts it on disk.
            title: title_,
          }),
        { dir },
      );
      savedAt = at.toISOString();
      saves += 1;
      // The uncompacted history, written *after* the record and never trimmed by a
      // compaction (utils/conversation-log-store.js, docs/runtime/conversation-log).
      // With no journal handed over (a caller that only knows the window) the window
      // itself is the best record available.
      const conversationLog = writeConversationLog({
        id: sessionId_,
        createdAt: created,
        updatedAt: at,
        model,
        cwd,
        chunks: journal,
        // The provenance of each journal chunk, index-aligned with it: the build that
        // wrote it and what it weighed (utils/chunk-meta.js, docs/runtime/chunk-provenance).
        // It travels with the journal because that is the list it describes, and the list
        // a compaction never rebuilds.
        meta: Array.isArray(extra.journalMeta) ? extra.journalMeta : null,
      }, { dir });
      return { ...record, conversationLog };
    },
    /** Save only when the window holds something worth keeping. */
    saveIfUsed(chunks = [], extra = {}) {
      if (!Array.isArray(chunks) || chunks.length === 0) return null;
      return this.save(chunks, extra);
    },
  };
}

/** Every stored session, newest first (see utils/session-store.js#listSessions). */
export function listStoredSessions({ dir = SESSION_DIR } = {}) {
  return listSessions({ dir });
}

/** Load a stored session by id, ready to be replayed into a ContextWindow. */
export function loadStoredSession(id, { dir = SESSION_DIR } = {}) {
  return loadSession(id, { dir });
}

/** The most recent stored session, or null. */
export function loadLatestSession({ dir = SESSION_DIR } = {}) {
  return latestSession({ dir });
}

export { describeSession, sessionPath, sessionId };