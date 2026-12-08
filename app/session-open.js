import {
  loadSession,
  sessionChunks,
  sessionStamps,
  sessionItems,
  sessionUsage,
  sessionModeState,
  sessionSkin,
  sessionTitle,
  sessionDir,
} from '../utils/session-store.js';
import { readConversationLog, readConversationLogMeta } from '../utils/conversation-log-store.js';
import { listSubAgentChildren } from '../utils/subagent-capture-store.js';
import { planSubAgentRecovery } from './subagent-recovery.js';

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
    // The folder the conversation lives in, so a caller that must look beside it — the
    // fan-out recovery below reads the children under `<folder>/subagents/` — does not have
    // to re-derive it from the id and a directory it may not have been handed.
    folder: sessionDir(session.id, dir ? { dir } : {}),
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

/**
 * Close a fan-out the previous run never finished (`app/subagent-recovery.js`).
 *
 * A crash in the middle of a fan-out leaves the stored history holding an assistant chunk whose
 * `investigate` calls have no results — and a provider refuses such a history with a 400,
 * permanently, because the history is carried from call to call. That would make the session
 * unusable *and* the captures the children wrote unreachable through it, which is exactly
 * backwards: the crash is when they matter most. This is the repair.
 *
 * It runs on the **restored window** rather than on the stored chunks, because the window is what
 * the next call sends — closing the gap there is what makes the resume work, and it is also what
 * keeps the record on disk untouched until the next save writes the repaired history.
 *
 * The recovered chunks are **appended**, never spliced in, and that is not a shortcut: a dangling
 * `tool_calls` chunk is by construction the last chunk of the history (the batch stores it before
 * it dispatches, and the results are what never arrived), so appending is where its results
 * belong. The three index-aligned arrays follow through `add()`, which is why the repair goes
 * through the window rather than through `replace()`.
 *
 * @param {object} manager the ConversationManager whose window was just restored
 * @param {object} stored the result of `openStoredSession()`
 * @param {object} [options]
 * @param {string} [options.dir] the sessions directory (a test's non-default one)
 * @param {Function} [options.readdir] the directory reader (injected for tests)
 * @param {Function} [options.readCapture] the capture reader (injected for tests)
 * @returns {{repaired: boolean, calls: object[], recovered: number}} the repair report
 */
export function recoverInterruptedFanOut(manager, stored, { dir = null, readdir = null, readCapture = null } = {}) {
  const window = manager?.contextWindow;
  if (!window || typeof window.add !== 'function') return { repaired: false, calls: [], recovered: 0 };
  const id = stored?.id;
  if (typeof id !== 'string' || id.trim() === '') return { repaired: false, calls: [], recovered: 0 };

  const parentFolder = typeof stored.folder === 'string' && stored.folder
    ? stored.folder
    : sessionDir(id, dir ? { dir } : {});
  const children = typeof readdir === 'function'
    ? listSubAgentChildren(parentFolder, readdir)
    : listSubAgentChildren(parentFolder);

  const plan = planSubAgentRecovery({
    chunks: window.chunks,
    parentFolder,
    children,
    ...(typeof readCapture === 'function' ? { readCapture } : {}),
  });
  for (const chunk of plan.chunks) window.add(chunk);
  return { repaired: plan.repaired, calls: plan.calls, recovered: plan.recovered };
}
