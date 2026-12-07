/**
 * The **board itself**, handed to the agent (`docs/agent/nudelblase-brief`).
 *
 * The endpoint injects a prompt as *text* (`app/nudelblase-endpoint.js`), and text is all the
 * agent ever got. A nudelblase is not text: it is an object with `assets` hanging off it, the
 * `requests` it has made, and its own `state`. None of that was reaching the model, so an
 * agent asked "what assets are in the nudelblase?" did the only thing it knew how to do — it
 * went and looked in the project folder:
 *
 *     user:  "what assets are in the nudelblase?"
 *     agent: run_bash  ls -la
 *            run_bash  find . -iname "*asset*"
 *
 * That is not the agent being confused about its role; it is the agent never having been told
 * what it is working on. This module tells it.
 *
 * It rides the **request prelude** (`app/context-window.js#ContextWindow.request`) beside the
 * session block, the project rules and the board block, for the reasons those do:
 *
 *  - it is *host data*, not conversation, so it never becomes a window chunk, never reaches
 *    `context.json`, and cannot be evicted by a compaction;
 *  - unlike the board block it is **not constant** — the assets change between turns — so it
 *    is re-registered on every request rather than cached. That costs the provider prompt
 *    cache a hit, and it is worth it: a stale asset list is worse than no cache.
 *  - with **nothing registered** it answers `null`, so an ordinary terminal session sends
 *    exactly what it sent before this module existed.
 */

/** The marker the brief starts with, so a reader can tell it from the board block. */
export const BRIEF_MARKER = '[nudelblase board]';

/** How much of the board one request may carry. An asset list is small; this is a backstop. */
export const MAX_BRIEF_CHARS = 8000;

/** The board registered for this process, or `null`. One process serves one bubble. */
let current = null;

/**
 * Register the board this process is serving.
 *
 * Called by the endpoint on every request (the assets move), and once at startup by a bubble
 * process, which is handed the object its parent received (`app/bubble-runner.js`).
 *
 * @param {object|null} object the nudelblase, or `null` to forget it
 * @returns {object|null} what was registered
 */
export function registerNudelblaseBrief(object) {
  current = object && typeof object === 'object' ? object : null;
  return current;
}

/** @returns {object|null} the registered board */
export function getNudelblaseBrief() {
  return current;
}

/** Forget the board, so a later turn does not describe a bubble this process has left. */
export function clearNudelblaseBrief() {
  current = null;
}

/** One line per asset: what it is, where it lives, and who serves it. */
function assetLine(asset = {}) {
  const parts = [
    String(asset.id ?? '?'),
    String(asset.kind ?? 'binary'),
    asset.label ? `"${asset.label}"` : null,
    asset.source ? `source: ${asset.source}` : null,
    String(asset.uri ?? ''),
  ].filter(Boolean);
  return `- ${parts.join(' · ')}`;
}

/** One line per request: what was asked for and where it stands. */
function requestLine(request = {}) {
  const parts = [
    String(request.id ?? '?'),
    String(request.kind ?? 'fetch'),
    String(request.state ?? 'requested'),
    request.uri ? `uri: ${request.uri}` : null,
    request.uploadUri ? `upload: ${request.uploadUri}` : null,
    request.detail ? `(${request.detail})` : null,
  ].filter(Boolean);
  return `- ${parts.join(' · ')}`;
}

/**
 * Render the board, or the empty string when there is nothing to describe.
 *
 * Pure: object in, text out, so the wording is unit-testable without a registry.
 *
 * The absence of assets is stated **explicitly**. "No assets" is the answer to the question
 * that started this, and a section simply left out reads as "not told" rather than "none" —
 * which is how an agent ends up going to look for itself.
 *
 * @param {object} object the nudelblase
 * @param {{maxChars?: number}} [options]
 * @returns {string} the message content, or `''`
 */
export function formatNudelblaseBrief(object, { maxChars = MAX_BRIEF_CHARS } = {}) {
  if (!object || typeof object !== 'object') return '';
  const id = String(object.id ?? '').trim();
  if (!id) return '';

  const assets = Array.isArray(object.assets) ? object.assets : [];
  const requests = Array.isArray(object.requests) ? object.requests : [];
  const phase = object.state?.phase ? String(object.state.phase) : 'unknown';

  const lines = [
    `${BRIEF_MARKER} you are serving the bubble \`${id}\`, and this is its content. The board`
      + ' is **not** the project folder: its assets are the files that hang off it, and they'
      + ' are not on disk here. Never go looking for them in the working tree.',
    '',
    assets.length
      ? `Its assets (${assets.length}) — read these; never create what is already here:`
      : 'Its assets: **none**. The board has no assets yet, so do not go looking for any.',
    ...assets.map(assetLine),
    '',
    requests.length
      ? `Its requests (${requests.length}) — what the board owes you:`
      : 'Its requests: none.',
    ...requests.map(requestLine),
    '',
    `Its state: ${phase}${object.state?.detail ? ` — ${object.state.detail}` : ''}`,
  ];

  const text = lines.join('\n');
  if (text.length <= maxChars) return text;
  // A brief that silently lost its tail would be a board the agent believes it was shown.
  return `${text.slice(0, maxChars)}\n(...) this board is larger than the ${maxChars} characters`
    + ' a request may carry; the rest is not included.';
}

/**
 * The board as one `system` message, or `null` when this process is not serving one.
 *
 * @param {{object?: object, maxChars?: number}} [options] an override for a test
 * @returns {{role: 'system', content: string}|null}
 */
export function nudelblaseBriefMessage({ object = undefined, maxChars = MAX_BRIEF_CHARS } = {}) {
  const board = object === undefined ? current : object;
  const content = formatNudelblaseBrief(board, { maxChars });
  return content ? { role: 'system', content } : null;
}
