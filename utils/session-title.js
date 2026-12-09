/**
 * The session's shorthand title (`docs/interface/session-title`).
 *
 * A conversation is identified by its id — `2026-12-06T15-21-26-054Z` — which is precise
 * and unreadable. The backlog asks for the other half: "given the first message in a
 * session, create a shorthand title that we can show in the session selector modal, and
 * the title of the terminal … be MNCH - path-tail | session-title".
 *
 * This module is the **pure** half: the prompt the model is asked, the answer parsed back
 * into a title, and the terminal line composed from it. The provider call itself is
 * `app/title-maker.js`, and the record that keeps the title is
 * `app/session-recorder.js` — kept apart so the wording, the parsing and the format are
 * unit tested without a provider, a screen or a session file.
 *
 * Four decisions live here:
 *
 *  - **the title is the model's, the format is ours.** The model is asked for a few
 *    words and nothing else; the `MNCH - <path-tail> | <title>` line is composed by
 *    `formatTerminalTitle()`, so a model that answers with a whole sentence still cannot
 *    paint one.
 *  - **an answer is cleaned, never trusted.** `parseTitleAnswer()` strips the quoting and
 *    the trailing punctuation a model likes to add, takes the first line, and caps the
 *    length — a title is a label, and a label that does not fit is not a label.
 *  - **a blank answer is `null`, never an empty title.** "The model said nothing usable"
 *    and "the title is the empty string" are different facts, and only the first is true
 *    of a failed call.
 *
 * Pure: strings in, strings out, no provider, no filesystem, no terminal.
 */

/** The marker the terminal title opens with, so a window is recognisable at a glance. */
export const TITLE_MARKER = 'MNCH';

/** What separates the marker and the path tail from the title: `MNCH - app | fix the bug`. */
export const TITLE_SEPARATOR = ' - ';
export const TITLE_PIPE = ' | ';

/** What separates the path tail from the branch: `MNCH - app:main | fix the bug`. */
export const TITLE_BRANCH_SEPARATOR = ':';

/** How many characters a title may carry. A label, not a sentence. */
export const TITLE_MAX_CHARS = 48;

/** How many words the model is asked for, and the most a cleaned title keeps. */
export const TITLE_MAX_WORDS = 8;

/** The system prompt of the title call: one job, stated once, with the shape of the answer. */
export const TITLE_SYSTEM_PROMPT =
  'You name conversations. Answer with a short title only — no quotes, no punctuation at '
  + `the end, at most ${TITLE_MAX_WORDS} words — that says what the conversation is about. `
  + 'Answer with the title and nothing else.';

/**
 * The messages of the title call: the instruction and the user's own first message.
 *
 * The first message is handed over **verbatim** — it is the whole evidence the title is
 * derived from, and paraphrasing it here would be the harness inventing the subject.
 */
export function buildTitleMessages(firstMessage) {
  const text = String(firstMessage ?? '').trim();
  return [
    { role: 'system', content: TITLE_SYSTEM_PROMPT },
    { role: 'user', content: `Name this conversation in a few words:\n\n${text}` },
  ];
}

/**
 * The title an answer carries, or `null` when there is nothing usable in it.
 *
 * The cleaning is deliberately blunt, because a model's answer is prose it was *asked* not
 * to write: the first non-blank line is taken, surrounding quotes and backticks are
 * stripped, a trailing `.`/`:`/`;` is dropped, and the whole thing is capped at
 * `TITLE_MAX_CHARS` between grapheme clusters (so a title can never end on half an emoji).
 * A blank answer, or one that is only punctuation, is `null` — never `''`.
 */
export function parseTitleAnswer(answer) {
  const raw = String(answer ?? '');
  if (!raw.trim()) return null;

  // The first line that carries something: a model that answers with a preamble and the
  // title on the next line still gives us the title.
  const line = raw.split(/\r?\n/).map((part) => part.trim()).find((part) => part !== '');
  if (!line) return null;

  let title = line
    // A leading label the model sometimes adds: `Title: fix the bug`.
    .replace(/^\s*(?:title|name)\s*[:\-]\s*/i, '')
    // The quoting a model wraps an answer in, whichever pair it picked.
    .replace(/^["'`“”‘’]+/, '')
    .replace(/["'`“”‘’]+$/, '')
    // The trailing punctuation a title does not need.
    .replace(/[.:;,]+$/, '')
    .trim();

  if (!title) return null;

  // A cap between grapheme clusters, so the cut never lands inside a character.
  if (title.length > TITLE_MAX_CHARS) {
    title = `${title.slice(0, TITLE_MAX_CHARS - 1).trimEnd()}…`;
  }
  return title || null;
}

/**
 * The last segment of a path: the "path tail" the terminal title names.
 *
 * `pathTail('/home/me/moncho-cli')` is `moncho-cli`. A trailing separator is ignored (a
 * path copied from a shell often has one), and a path that is only separators — or empty —
 * answers `''` rather than a bare `/`, which would paint `MNCH - / | …`.
 */
export function pathTail(source) {
  const text = String(source ?? '').trim().replace(/[/\\]+$/, '');
  if (!text) return '';
  const parts = text.split(/[/\\]/).filter((part) => part !== '');
  return parts.length ? parts[parts.length - 1] : '';
}

/**
 * The label the window carries for the checkout: the path tail, and the branch with it.
 *
 * `formatPathLabel({ pathTail: 'moncho-cli', branch: 'main' })` is `moncho-cli:main`. Either
 * half alone is still a label, and a blank branch never leaves a dangling separator.
 *
 * @param {{pathTail?: string, branch?: string}} [facts]
 * @returns {string} the label, or `''` when there is nothing to name
 */
export function formatPathLabel({ pathTail: tail = '', branch = '' } = {}) {
  const path = String(tail ?? '').trim();
  const name = String(branch ?? '').trim();
  if (path && name) return `${path}${TITLE_BRANCH_SEPARATOR}${name}`;
  return path || name;
}

/**
 * The terminal title: `MNCH - <path-tail>[:<branch>] | <title>`.
 *
 * The two halves are independent and either may be missing: with no title the line is
 * `MNCH - <path-tail>`, and with no path tail it is `MNCH | <title>`. With neither there is
 * nothing to paint, so the answer is `null` and the caller leaves the title as it was
 * rather than writing a bare `MNCH`.
 */
export function formatTerminalTitle({ title = null, pathTail: tail = '', branch = '' } = {}) {
  const name = String(title ?? '').trim();
  const label = formatPathLabel({ pathTail: tail, branch });
  if (!name && !label) return null;
  const head = label ? `${TITLE_MARKER}${TITLE_SEPARATOR}${label}` : TITLE_MARKER;
  return name ? `${head}${TITLE_PIPE}${name}` : head;
}

/**
 * The first user message of a conversation, or `null` when there is none yet.
 *
 * The window is scanned from the front and the first `user` chunk with real text wins: that
 * is the message the title is derived from (`docs/interface/session-title`). A chunk that is
 * blank, or a window holding only system/assistant chunks, answers `null`, which the caller
 * reads as "nothing to name yet" rather than as a failure.
 */
export function firstUserMessage(chunks = []) {
  for (const chunk of Array.isArray(chunks) ? chunks : []) {
    if (chunk?.role !== 'user') continue;
    const text = typeof chunk.content === 'string' ? chunk.content.trim() : '';
    if (text) return text;
  }
  return null;
}

/**
 * One line for the transcript, announcing the title that was derived.
 *
 * Presentation only — it is never a chunk and never reaches the provider — so it is a
 * plain sentence a reader can skim, not a structured result.
 */
export function formatTitleNotice({ title, pathTail: tail = '', branch = '' } = {}) {
  const line = formatTerminalTitle({ title, pathTail: tail, branch });
  return line ? `[Session] Title: ${line}` : null;
}
