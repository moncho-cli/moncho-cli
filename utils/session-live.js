import fs from 'fs';
import path from 'path';

import { LIVE_DIR } from '../config/constants.js';
import { resolveProjectPath } from './path-safety.js';

/**
 * Which sessions are **running right now** (`docs/runtime/session-live`).
 *
 * A session folder says a conversation exists; nothing said whether a process is holding
 * it. That gap is what makes `--continue` unsafe once two monchos can run at once: two
 * processes would both find the same "newest" session and both open it, each saving over
 * the other's turns. This module is the missing fact — a marker per running session, in
 * one registry shared by every session of a workspace.
 *
 * The registry lives at the **workspace root** (`.moncho/live/`), not inside a session's
 * own state: a session's `agent/` sits inside its own worktree when it runs in one, so a
 * per-worktree registry could never answer "is *any* session live?" — the question
 * `--continue` has to ask. The runner passes the absolute path for a worktree session
 * (`MONCHO_LIVE_DIR`), because the relative default resolves against a different cwd there.
 *
 * **Liveness is the pid, not the file.** A marker whose process is gone is a crash, not a
 * live session: reading the file alone would let a `kill -9` leave a session permanently
 * unclaimable, and the user with no way to clear it. `liveSessions()` therefore checks the
 * pid, and a dead one is reported as stale and swept. The check is `process.kill(pid, 0)`,
 * which asks the kernel whether the process exists without signalling it.
 *
 * The module is pure bookkeeping: no clock beyond the injected one, no terminal, no
 * logger. Every failure is swallowed into a status rather than thrown — a registry that
 * cannot be written must not stop a session from opening, because the worst case is the
 * one this module already handles (a marker that is not there).
 */

/** The marker file's extension, so the registry can hold nothing else. */
export const LIVE_FILE_EXT = '.json';

/** A session id that could be a filename, or `null`. Mirrors the session store's rule. */
export function safeLiveId(id) {
  const name = String(id ?? '').trim();
  if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) return null;
  return name;
}

/** Project-relative (or absolute, under a runner-supplied dir) path of the registry. */
export function liveDir({ dir = LIVE_DIR } = {}) {
  return dir;
}

/** The marker path of one session. */
export function livePath(id, { dir = LIVE_DIR } = {}) {
  const name = safeLiveId(id);
  if (!name) return null;
  return `${String(dir).replace(/\/+$/, '')}/${name}${LIVE_FILE_EXT}`;
}

/** Is this pid alive? `0` and negatives are not pids a session could have. */
export function pidAlive(pid, { kill = process.kill } = {}) {
  const number = Number(pid);
  if (!Number.isInteger(number) || number <= 0) return false;
  try {
    kill(number, 0);
    return true;
  } catch (error) {
    // EPERM means it exists and belongs to somebody else — alive for our purposes.
    return error?.code === 'EPERM';
  }
}

/**
 * Mark a session live, returning whether the marker landed.
 *
 * Written with `wx` on the first attempt so a session cannot silently take over a marker
 * another process already holds: the answer to "who owns this session" is the one that
 * got there first. An **existing marker whose pid is dead** is the crash case and is
 * replaced, because refusing would leave the session unclaimable for ever.
 *
 * @param {string} id the session id
 * @param {object} [options]
 * @param {string} [options.dir] the registry directory
 * @param {number} [options.pid] the owning process (injected for tests)
 * @param {Function} [options.now] the clock
 * @param {Function} [options.kill] the liveness probe (injected for tests)
 * @returns {{ok: boolean, code?: string, heldBy?: number}}
 */
export function markLive(id, { dir = LIVE_DIR, pid = process.pid, now = () => new Date(), kill = process.kill } = {}) {
  const target = livePath(id, { dir });
  if (!target) return { ok: false, code: 'INVALID_ID' };

  let absolute;
  try {
    absolute = resolveProjectPath(target);
  } catch {
    return { ok: false, code: 'UNSAFE_PATH' };
  }

  const record = JSON.stringify({ id: safeLiveId(id), pid: Number(pid), at: now().toISOString() });

  const attempt = () => {
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, record, { encoding: 'utf-8', flag: 'wx' });
  };

  try {
    attempt();
    return { ok: true };
  } catch (error) {
    if (error?.code !== 'EEXIST') return { ok: false, code: 'WRITE_FAILED' };
  }

  // The marker is there. It is either another live session — refused — or the leftover of
  // one that died, which is exactly the case this must not turn into a permanent lock.
  const holder = readLive(id, { dir });
  if (holder && pidAlive(holder.pid, { kill }) && Number(holder.pid) !== Number(pid)) {
    return { ok: false, code: 'ALREADY_LIVE', heldBy: holder.pid };
  }
  try {
    fs.writeFileSync(absolute, record, { encoding: 'utf-8' });
    return { ok: true, code: holder ? 'STALE_REPLACED' : undefined };
  } catch {
    return { ok: false, code: 'WRITE_FAILED' };
  }
}

/** One session's marker as stored, or `null` when there is none or it is unreadable. */
export function readLive(id, { dir = LIVE_DIR } = {}) {
  const target = livePath(id, { dir });
  if (!target) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(resolveProjectPath(target), 'utf-8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** Remove one session's marker. Idempotent, and never throws. */
export function clearLive(id, { dir = LIVE_DIR } = {}) {
  const target = livePath(id, { dir });
  if (!target) return false;
  try {
    fs.unlinkSync(resolveProjectPath(target));
    return true;
  } catch {
    return false;
  }
}

/**
 * Every session the registry currently holds, newest first.
 *
 * Each entry carries `live` — whether its pid is still running. A dead marker is
 * **reported**, not hidden: the caller decides whether to sweep it, and a caller that
 * only wants the live ones filters on `live`.
 *
 * @returns {Array<{id: string, pid: number, at: string|null, live: boolean}>}
 */
export function liveSessions({ dir = LIVE_DIR, kill = process.kill } = {}) {
  let absolute;
  try {
    absolute = resolveProjectPath(dir);
  } catch {
    return [];
  }
  if (!fs.existsSync(absolute)) return [];

  const out = [];
  for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(LIVE_FILE_EXT)) continue;
    const id = entry.name.slice(0, -LIVE_FILE_EXT.length);
    const record = readLive(id, { dir });
    out.push({
      id,
      pid: Number(record?.pid ?? 0),
      at: typeof record?.at === 'string' ? record.at : null,
      live: pidAlive(record?.pid, { kill }),
    });
  }
  return out.sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')));
}

/**
 * The live sessions only — the answer to "is anybody running, and who?".
 *
 * @returns {Array<{id: string, pid: number, at: string|null, live: true}>}
 */
export function activeSessions({ dir = LIVE_DIR, kill = process.kill } = {}) {
  return liveSessions({ dir, kill }).filter((entry) => entry.live);
}

/** Remove every marker whose process is gone. Returns the ids swept. */
export function sweepStale({ dir = LIVE_DIR, kill = process.kill } = {}) {
  const swept = [];
  for (const entry of liveSessions({ dir, kill })) {
    if (entry.live) continue;
    if (clearLive(entry.id, { dir })) swept.push(entry.id);
  }
  return swept;
}

/** Is this one session live right now? */
export function isLive(id, { dir = LIVE_DIR, kill = process.kill } = {}) {
  const record = readLive(id, { dir });
  if (!record) return false;
  return pidAlive(record.pid, { kill });
}

/**
 * Move the live marker when the process changes which session it is holding.
 *
 * Three commands change the identity mid-run — `/new` (a fresh id), `/sessions` (an adopted
 * one) and `/upgrade` (the id the migration moved the session to) — and in each the process
 * keeps running while the conversation it holds changes. Without this the old id would stay
 * marked live (blocking a session nobody is in) and the new one unmarked (claimable by
 * another process that would then save over this one).
 *
 * The clear is unconditional and the mark is best-effort: a failed mark leaves the session
 * unclaimed rather than throwing into the command that changed it, which is the same
 * trade the module makes everywhere — the registry can lose a fact, but it must never cost
 * a turn.
 *
 * @param {string|null} fromId the id the process is leaving
 * @param {string} toId the id it now holds
 * @returns {object} the `markLive()` result for `toId`
 */
export function moveLive(fromId, toId, { dir = LIVE_DIR, pid = process.pid, now = () => new Date(), kill = process.kill } = {}) {
  if (fromId != null && String(fromId) !== String(toId)) clearLive(fromId, { dir });
  return markLive(toId, { dir, pid, now, kill });
}
