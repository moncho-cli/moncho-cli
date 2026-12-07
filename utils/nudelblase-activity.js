import fs from 'fs';

import { writeFileVerified } from './file-io.js';
import { resolveProjectPath } from './path-safety.js';
import { SESSION_DIR } from './session-store.js';

/**
 * What the agent is **doing right now**, on disk (`docs/protocol/nudelblase-activity`).
 *
 * A board of a hundred bubbles needs to know which ones are working — that is what
 * `state.phase` is for (`noodles.md` §2). But `working` is one bit, and it is the same bit
 * whether the agent is thinking, reading a file or running the test suite. A UI showing
 * "working" for four minutes cannot tell a busy agent from a wedged one, and the person
 * watching has no reason to keep waiting.
 *
 * The protocol already has somewhere to put this: `state.detail` is OPTIONAL prose "a person
 * can read" (§2), and nothing ever wrote it. This module is what fills it in.
 *
 * The file is a **third sidecar** beside the board and the outbox, and for the same reason:
 * the endpoint runs in the parent and the bubble in a child it spawns
 * (`app/bubble-runner.js`), so the only thing they can share is the filesystem.
 *
 *     agent/sessions/<id>/nudelblase-activity.json   what the agent is doing now
 *
 * It is not conversation: it never enters `context.json`, and it is **transient** — the
 * record is removed when the turn ends, so a bubble that stopped working does not keep
 * claiming it is.
 */

/** The activity record inside a session folder. */
export const ACTIVITY_FILE = 'nudelblase-activity.json';

/** The activities a bubble reports. A closed vocabulary, so a UI can map each one. */
export const ACTIVITY_KINDS = ['thinking', 'tool'];

/** How much of a detail line is kept. It is a status, not a log. */
export const MAX_ACTIVITY_CHARS = 200;

/** The one rule the path obeys: an id is a name, never a path. */
function safeName(id) {
  const name = String(id ?? '').trim();
  if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) {
    throw new Error(`Unsafe session id: ${id}`);
  }
  return name;
}

/** Project-relative path of the activity record. */
export function activityPath(id, { dir = SESSION_DIR } = {}) {
  return `${String(dir).replace(/\/+$/, '')}/${safeName(id)}/${ACTIVITY_FILE}`;
}

/**
 * The activity as one line a person can read, or `''` when there is nothing to say.
 *
 * Pure: activity in, prose out, so the wording is unit-testable without a filesystem. The
 * line is what lands in `state.detail`, so it is written for the person watching the board
 * rather than for a log.
 *
 * @param {{kind?: string, tools?: string[]}} [activity]
 * @returns {string}
 */
export function formatActivity(activity = {}) {
  const kind = String(activity?.kind ?? '').trim();
  if (kind === 'thinking') return 'thinking';
  if (kind === 'tool') {
    const tools = (Array.isArray(activity.tools) ? activity.tools : [])
      .map((name) => String(name ?? '').trim())
      .filter(Boolean);
    if (tools.length === 0) return 'running a tool';
    // A batch of five reads reads better as a list than as five separate states, and a long
    // one is cut: the row is a status, and a status that wraps is not one.
    if (tools.length === 1) return `running ${tools[0]}`;
    const shown = tools.slice(0, 3).join(', ');
    return tools.length > 3 ? `running ${shown} (+${tools.length - 3})` : `running ${shown}`;
  }
  return '';
}

/**
 * Record what the agent is doing.
 *
 * @param {string} id the session
 * @param {{kind?: string, tools?: string[]}} activity
 * @returns {{detail: string, at: string}|null} what was written, or `null` when cleared
 */
export function writeActivity(id, activity, { dir = SESSION_DIR } = {}) {
  const detail = formatActivity(activity).slice(0, MAX_ACTIVITY_CHARS);
  // An activity with nothing to say is not a state to report: clearing is the honest answer,
  // and it keeps a stale line from outliving the work it described.
  if (!detail) return clearActivity(id, { dir });

  const record = { detail, at: new Date().toISOString() };
  writeFileVerified(activityPath(id, { dir }), `${JSON.stringify(record)}\n`);
  return record;
}

/**
 * What the agent is doing, or `null` when it is not doing anything.
 *
 * @returns {{detail: string, at: string}|null}
 */
export function readActivity(id, { dir = SESSION_DIR } = {}) {
  try {
    const absolute = resolveProjectPath(activityPath(id, { dir }));
    if (!fs.existsSync(absolute)) return null;
    const parsed = JSON.parse(fs.readFileSync(absolute, 'utf-8'));
    const detail = typeof parsed?.detail === 'string' ? parsed.detail.trim() : '';
    if (!detail) return null;
    return { detail, at: typeof parsed.at === 'string' ? parsed.at : null };
  } catch {
    // An unreadable status is not a failure the caller must handle: a board is told nothing
    // rather than something half-parsed.
    return null;
  }
}

/** Forget the activity, so a bubble that stopped working stops claiming it is. */
export function clearActivity(id, { dir = SESSION_DIR } = {}) {
  try {
    const absolute = resolveProjectPath(activityPath(id, { dir }));
    if (fs.existsSync(absolute)) fs.unlinkSync(absolute);
  } catch {
    // Removing a status file is housekeeping: it must never fail the turn that ended.
  }
  return null;
}
