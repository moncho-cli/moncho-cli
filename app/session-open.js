import {
  loadSession,
  sessionChunks,
  sessionStamps,
  sessionItems,
  sessionUsage,
  sessionModeState,
  sessionSkin,
  sessionTitle,
} from '../utils/session-store.js';
import { readConversationLog, readConversationLogMeta } from '../utils/conversation-log-store.js';

/**
 * Opening a **named** session at startup (`--session`, `docs/runtime/run-flags`).
 *
 * A session id is normally a timestamp the recorder mints, which makes a run's conversation
 * an accident of when it started. `--session <id>` names it instead, and that is what lets a
 * caller that already knows which conversation it means — a board driving one bubble, a
 * harness continuing one thread — send a turn into *that* conversation.
 *
 * **Naming an id is not the same as resuming it.** `createSessionRecorder({ id })` points the
 * recorder at the id and nothing else, so a run that only named the id would save its window
 * over the stored conversation on the first turn: the file would keep the name and lose the
 * history. Loading the record is therefore part of opening it, and this module is that half —
 * everything a resumed window needs, read in one place, so the wiring stays wiring.
 *
 * A session that is not on disk yet is the ordinary first turn of a new bubble, not a
 * failure: the answer is `null` and the caller opens an empty conversation under that id.
 *
 * Pure reading: nothing here writes, and a record it cannot read answers `null` rather than
 * throwing, because a broken history must never stop a run from starting.
 *
 * @param {string} id the session to open
 * @param {object} [options]
 * @param {string} [options.dir] the sessions directory
 * @returns {object|null} the stored conversation, or `null` when there is none yet
 */
export function openStoredSession(id, { dir = undefined } = {}) {
  const name = String(id ?? '').trim();
  if (!name) return null;

  let session;
  try {
    session = loadSession(name, { dir });
  } catch (error) {
    // `NOT_FOUND` is the first turn of a new conversation. Anything else is a record that
    // exists and cannot be read, and the honest answer to that is also "start empty" —
    // refusing to start would turn a damaged file into a run that cannot happen at all.
    if (error?.code === 'NOT_FOUND') return null;
    return null;
  }
  if (!session) return null;

  // The uncompacted history, when the record kept one: `null` for a session written before
  // the log existed, in which case the live window is the best record there is
  // (`docs/runtime/conversation-log`). Loading it is what keeps a resumed conversation's
  // whole history instead of restarting from the compacted window.
  const journal = readConversationLog(name, { dir });

  return {
    id: session.id,
    createdAt: session.createdAt ?? null,
    model: session.model ?? null,
    title: sessionTitle(session),
    // The window that is sent, and the four lists that are index-aligned with it: the
    // append times, the `task.md` item each chunk belongs to, and the provenance of each
    // journal chunk. Read together because a chunk list without them loses the marks a
    // resumed transcript paints (`docs/interface/session-stamps`, `docs/context/item-collapse`).
    chunks: sessionChunks(session),
    stamps: sessionStamps(session),
    items: sessionItems(session),
    journal,
    journalMeta: readConversationLogMeta(name, { dir }),
    // The accounting record of the conversation, so resuming continues the counts instead
    // of starting them again at zero.
    usage: sessionUsage(session),
    // The state and the look the conversation was left in (`docs/interface/modes`,
    // `docs/interface/skins`). A record written before either existed carries `null` and
    // leaves the run in the state it opened with.
    mode: sessionModeState(session),
    skin: sessionSkin(session),
  };
}

/**
 * Put a stored conversation into a live window.
 *
 * The window is replaced rather than appended to, and the usage table with it, so the run
 * continues the conversation it opened instead of starting a parallel one beside it. The
 * recorder is the caller's business (`adopt()`), because only the host knows which recorder
 * it built.
 *
 * @param {object} manager the ConversationManager to fill
 * @param {object} stored the result of `openStoredSession()`
 * @returns {boolean} whether anything was restored
 */
export function restoreIntoWindow(manager, stored) {
  if (!stored || !manager) return false;
  if (typeof manager.contextWindow?.replace !== 'function') return false;

  manager.contextWindow.replace(stored.chunks, {
    journal: stored.journal,
    stamps: stored.stamps,
    items: stored.items,
    meta: stored.journalMeta,
  });
  if (typeof manager.usage?.replace === 'function') manager.usage.replace(stored.usage);
  return true;
}
