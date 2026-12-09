import { sessionRowFields, BOARD_BADGE } from '../utils/session-store.js';
import { hasBoard } from '../utils/nudelblase-store.js';
import { colorizeSessionTitle, colorizeSessionDate, colorizeBoardBadge } from './theme-colors.js';
import { escapeTags } from './tui-render.js';

/**
 * One **session picker row**, painted (`docs/interface/commands`, `docs/interface/skins`).
 *
 * The plain row (`utils/session-store.js#describeSession`) is what the line CLI prints and what
 * a test asserts on: text, no colour. This module is the TUI's half — the same fields, joined
 * for a box that draws blessed tags — and it exists as its own module for two reasons:
 *
 *  - **the row is a presentation, not a fact about the conversation.** Nothing here decides
 *    what a session *is*; it decides how a reader sees one. Keeping it out of the store keeps
 *    the store free of the palette, and keeps the row paintable only where a screen exists.
 *  - **the two forms must not drift.** Both are built from `sessionRowFields()`, so a row can
 *    never describe a conversation differently in the modal than it does in the log.
 *
 * Three parts are painted, because they are the three things a person reads a session list
 * *for*: the **title** (what the conversation was about), the **date** (when it was written)
 * and, for a conversation a board drove, a **badge** — a nudelblase's conversation sitting
 * among a person's own is otherwise indistinguishable from one (`utils/nudelblase-store.js`).
 */

/** Escape the braces a title or an id may carry, so blessed never reads one as a tag. */
const safe = (text) => escapeTags(String(text ?? ''));

/**
 * Paint one row.
 *
 * @param {object} summary a listing entry from `listSessions()`
 * @param {object} [options]
 * @param {string} [options.version] the running version, when the caller wants the lock mark
 * @param {boolean} [options.board] whether a board drove this conversation; when it is not
 *   given, `options.dir` decides it — a caller that holds the sessions directory (the picker)
 *   names one thing, not two
 * @param {string} [options.dir] the sessions directory to look for the board file in
 * @param {object} [options.options] the break list under test (`sessionVerdict`)
 * @returns {string} the painted row, ready for a `tags: true` box
 */
export function paintSessionRow(summary, { version = undefined, board = undefined, dir = undefined, options = {} } = {}) {
  if (!summary) return '';
  if (summary.error) return `${safe(summary.id)} — unreadable (${safe(summary.error)})`;
  const boarded = board === undefined ? hasBoard(summary.id, dir === undefined ? {} : { dir }) : board;
  const row = sessionRowFields(summary, version, { ...options, board: boarded });
  const badge = row.board ? `${colorizeBoardBadge(BOARD_BADGE)} ` : '';
  const title = row.title ? `${colorizeSessionTitle(safe(row.title))} — ` : '';
  const model = row.model ? ` · ${safe(row.model)}` : '';
  const mark = row.mark ? ` · ${safe(row.mark)}` : '';
  return `${badge}${title}${safe(row.id)} — ${row.turns} turn(s), ${row.chunks} chunk(s)`
    + `${model} · ${colorizeSessionDate(safe(row.when))}${mark}`;
}

/**
 * Paint a whole listing, deciding the board mark from each conversation's own folder.
 *
 * The badge is read here rather than carried in the summary because it is a fact about the
 * session *folder*, not about the record: `hasBoard()` looks for the board file the endpoint
 * rewrites on every poll. A caller with no `dir` (a test, a front end without a store) gets the
 * unmarked rows, which is the honest answer — it cannot see a board it has no store to read.
 *
 * @param {object[]} summaries the listing from `listSessions()`
 * @param {object} [options]
 * @param {string} [options.version] the running version
 * @param {string} [options.dir] the sessions directory the board file is looked for in
 * @param {object} [options.options] the break list under test
 * @returns {string[]} one painted row per summary, in order
 */
export function paintSessionRows(summaries = [], { version = undefined, dir = undefined, options = {} } = {}) {
  return [...summaries].map((summary) => paintSessionRow(summary, { version, dir, options }));
}
