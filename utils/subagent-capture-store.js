import fs from 'fs';
import { readFileIfExists, writeFileVerified } from './file-io.js';
import { logEvent } from './logger.js';
import {
  SUBAGENT_CAPTURE_FILE,
  appendSubAgentStep,
  emptySubAgentCapture,
  formatSubAgentCapture,
  parseSubAgentCapture,
  settleSubAgentCapture,
} from './subagent-capture.js';

/**
 * The **filesystem** half of the sub-agent captures (`docs/context/subagents`).
 *
 * `utils/subagent-capture.js` owns the shape of `capture.json`; this module owns *where* it
 * lives and how it is read and written — the same split `utils/chunkpaction.js` and
 * `utils/chunkpaction-store.js` keep for `chunkpaction.json`. One child, one file, under the
 * child's own nested folder:
 *
 *     agent/sessions/<parent>/subagents/<child>/capture.json
 *
 * That location is not a new convention: it is the folder `subAgentOwner()` already resolves
 * for a child's tracking pair (`utils/tracking-owner.js`), so a child's whole record — its
 * checklist, its plan and now its capture — sits in one place, nested under the conversation
 * it belongs to and never loose among the user's own sessions.
 *
 * Two rules carry the value, and they are the capture store's rules:
 *
 *  - **the file is rewritten whole, from a record that only grows.** Every step appends to
 *    the record in memory and writes the whole file back verified, so what is on disk is
 *    always a complete document — never a half-appended line a crash could leave behind.
 *    A partial *step* is what a crash costs; the steps already flushed are intact.
 *  - **reading is forgiving.** A missing file (a child that never started) and an unreadable
 *    one (a half-written file, an unknown version) both answer `null`, never a throw. A
 *    broken capture must not be able to block a resume, exactly as a broken chunkpaction
 *    file must not.
 *
 * Writing is **best effort and never fatal**: a capture is insurance, not the channel a
 * child's answer travels on, so a write that fails is logged and the child carries on. The
 * alternative — failing the run because a bookkeeping file could not be written — would
 * trade a certain answer for a possible record of it.
 */

/** The project-relative path of one child's capture, or `null` when there is no folder. */
export function subAgentCapturePath(folder) {
  const base = String(folder ?? '').replace(/\/+$/, '');
  if (base === '') return null;
  return `${base}/${SUBAGENT_CAPTURE_FILE}`;
}

/**
 * The child ids that have a folder under one parent, in directory order.
 *
 * This is what a resumed session needs to find the captures a crash left behind: the children
 * of a fan-out are folders under `<parent>/subagents/`, and nothing else records that they
 * existed once the process is gone. A missing directory answers `[]` rather than throwing — a
 * session that never spawned a child is the ordinary case, not a failure.
 *
 * @param {string} parentFolder the parent session's folder
 * @param {Function} [readdir] the directory reader (injected for tests)
 * @returns {string[]} the child ids
 */
export function listSubAgentChildren(parentFolder, readdir = fs.readdirSync) {
  const base = String(parentFolder ?? '').replace(/\/+$/, '');
  if (base === '') return [];
  let entries;
  try {
    entries = readdir(`${base}/subagents`, { withFileTypes: true });
  } catch {
    return [];
  }
  if (!Array.isArray(entries)) return [];
  return entries
    .filter((entry) => entry?.isDirectory?.())
    .map((entry) => String(entry.name ?? '').trim())
    .filter((name) => name !== '');
}

/** The capture of one child, or `null` when there is nothing readable. */
export function readSubAgentCapture(folder) {
  const path = subAgentCapturePath(folder);
  if (path === null) return null;
  let text = null;
  try {
    text = readFileIfExists(path);
  } catch {
    return null;
  }
  if (typeof text !== 'string' || text.trim() === '') return null;
  try {
    return parseSubAgentCapture(text);
  } catch {
    return null;
  }
}

/** Write a capture record back, verified byte-for-byte. Throws when there is no folder. */
export function writeSubAgentCapture(folder, record) {
  const path = subAgentCapturePath(folder);
  if (path === null) {
    throw new Error('A sub-agent capture needs the child folder it belongs to.');
  }
  return writeFileVerified(path, formatSubAgentCapture(record));
}

/**
 * A writer for one child's capture, or `null` when the child has no folder of its own.
 *
 * The handle is what the runtime holds: it starts the file the moment the child starts
 * (so a child that crashes on its very first call still leaves a record of the question it
 * was asked), appends a step per thing the child does, and settles it when the child ends.
 * Every write is flushed immediately, which is the whole point — a capture that were only
 * written at the end would be no more durable than the summary it exists to protect.
 *
 * `folder` is the child's own nested folder, and an empty one answers `null` rather than
 * writing anywhere: a child with no session has no record to keep, which is the same
 * fail-closed direction the tracking store takes (`utils/tracking-store.js`).
 *
 * @param {object} options
 * @param {string} options.folder the child's own folder (from its owner)
 * @param {string} options.id the child's id
 * @param {string} [options.parentId] the orchestrator's session id
 * @param {string} [options.profile] the profile name the child runs under
 * @param {string} [options.question] the question the child was asked
 * @param {string} [options.callId] the parent's `tool_call_id` this child answers
 * @param {() => Date} [options.now] the clock (injected for tests)
 * @param {Function} [options.onError] called when a write fails; defaults to the log
 * @returns {{path: string, step: Function, settle: Function, read: Function}|null}
 */
export function createSubAgentCaptureWriter({
  folder,
  id,
  parentId = null,
  profile = '',
  question = '',
  callId = null,
  now = () => new Date(),
  onError = null,
} = {}) {
  const path = subAgentCapturePath(folder);
  if (path === null) return null;
  if (typeof id !== 'string' || id.trim() === '') return null;

  const report = typeof onError === 'function'
    ? onError
    : (error) => logEvent('warn', 'subagent', `could not write the capture at ${path}`, error);

  let record = emptySubAgentCapture({ id, parentId, profile, question, callId, at: now() });

  const flush = () => {
    try {
      writeSubAgentCapture(folder, record);
      return true;
    } catch (error) {
      // Insurance, not the answer: a capture that cannot be written must never cost the
      // child the finding it is about to hand back.
      try {
        report(error);
      } catch {
        // a broken reporter is not worth a second failure
      }
      return false;
    }
  };

  // The file exists from the first moment, so a child killed on its first call is still
  // findable — and a resumed session can tell "asked and never answered" from "never asked".
  flush();

  return {
    path,
    /** Append one step and flush it. */
    step(kind, text, { name = null } = {}) {
      record = appendSubAgentStep(record, { kind, text, name, at: now() });
      flush();
      return record;
    },
    /** Record the ending and flush it. */
    settle({ status, summary = null, calls = 0 } = {}) {
      record = settleSubAgentCapture(record, { status, summary, calls, at: now() });
      flush();
      return record;
    },
    /** The record as it stands in memory (the last thing flushed). */
    read: () => record,
  };
}
