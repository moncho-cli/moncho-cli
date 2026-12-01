/**
 * The bound on a single tool result as the **model** receives it.
 *
 * A tool result becomes a `tool` chunk, and that chunk is re-sent on every following call
 * of the session — so one enormous result is not paid for once. It is paid for for the rest
 * of the conversation, and it can force a compaction that discards everything else.
 * `run_bash` and `blob` bound what they return; a result any other tool produces has no
 * bound at all, and the failure there is not a bad tool but a bulky answer.
 *
 * So the batch bounds the *model-facing* text and keeps the whole body in the capture
 * store (`utils/capture-store.js`), where `read_capture` already knows how to page it.
 * Four properties are deliberate:
 *
 *  - **only the model's copy is bounded.** `utils/tool-loader.js` hands the tool's own
 *    return value to the reader's echo (`app/tool-echo.js`) before the batch sees it, so
 *    the *display* shows the whole result — what the user asked to see. What is capped is
 *    the text the provider is billed for.
 *  - **the body stays reachable.** The capped text names the capture handle and the hint
 *    says how to page it, so a result that was capped can still be read whole — the same
 *    contract `run_bash` already offers (`docs/agent/command-capture`).
 *  - **the shape is preserved where it matters.** A result that *is* a JSON object — the
 *    convention across `tools/` (`docs/agent/tool-call-contract`) — comes back as a JSON
 *    object carrying `status` and `truncated`, so the model still reads the call's verdict;
 *    a document result comes back as a document. Nothing is cut mid-value into text that no
 *    longer parses.
 *  - **a body with nowhere to go is never destroyed.** With no capture store wired, the
 *    whole result is returned: a bound that would *lose* the bytes is worse than no bound.
 *
 * Pure: strings in, values out. The store is *injected* (`capture`), so the rule is unit
 * tested on plain strings without touching the real capture store.
 *
 * @see docs/context/tool-result-cap
 */

/** How much of the head of a capped result the model still sees verbatim. */
export const RESULT_PREVIEW_CHARS = 2000;

/** The field the capped body carries, so the model can address the capture. */
export const RESULT_CAPTURE_FIELD = 'result_capture';

/** The identity fields the capped JSON envelope keeps from the original. */
const VERDICT_FIELDS = ['status', 'code', 'path', 'action'];

/**
 * A usable ceiling: a positive integer, or `null` for "no ceiling".
 *
 * `0`, `off`, `none` and `unlimited` turn the bound **off**, so the previous behaviour is
 * one variable away; anything unparseable falls back to `fallback` rather than silently
 * removing the ceiling.
 *
 * @param {*} value the configured value
 * @param {number|null} [fallback] what an unusable value falls back to
 * @returns {number|null}
 */
export function normalizeModelResultCap(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  const raw = String(value).trim().toLowerCase();
  if (['0', 'off', 'none', 'unlimited'].includes(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return fallback;
}

/** The one line that tells the model how to reach the bytes behind a handle. */
export function formatResultCapHint(handle) {
  return `the whole result is in memory: read it with read_capture({ capture: ${handle}, offset, limit }), or with a pattern to scan it`;
}

/** A parsed JSON *object*, or `null` when the text is not one. */
function asJsonObject(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** The verdict fields of the original, so the capped body still reads as success or failure. */
function verdictOf(parsed = {}) {
  const kept = {};
  for (const field of VERDICT_FIELDS) {
    if (parsed[field] !== undefined) kept[field] = parsed[field];
  }
  if (kept.status === undefined) kept.status = 'success';
  return kept;
}

/**
 * The bounded body: a JSON envelope when the original was JSON, a document otherwise.
 *
 * Both shapes carry the same three facts — that the body was truncated, which capture holds
 * the rest, and how long the original was — so a caller never has to guess whether it lost
 * anything.
 */
function buildCappedBody(text, { handle, hint }) {
  const preview = text.slice(0, Math.min(RESULT_PREVIEW_CHARS, text.length));
  const parsed = asJsonObject(text);

  if (parsed) {
    return JSON.stringify({
      ...verdictOf(parsed),
      truncated: true,
      [RESULT_CAPTURE_FIELD]: handle,
      originalChars: text.length,
      previewChars: preview.length,
      hint,
      preview,
    }, null, 2);
  }

  return [
    preview,
    `…[${text.length - preview.length} chars after — truncating, see the capture]`,
    `${RESULT_CAPTURE_FIELD}: ${handle}`,
    `hint: ${hint}`,
  ].join('\n');
}

/**
 * Bound one model-facing tool result.
 *
 * @param {*} result the tool's return value (a string, normally)
 * @param {object} [options]
 * @param {number|null} [options.maxChars] the ceiling, or `null` for none
 * @param {Function|null} [options.capture] stores the whole body and returns its entry
 * @returns {{text: string, capped: boolean, capture: ?number, originalChars: number, shownChars: number, reason?: string}}
 */
export function capModelResult(result, { maxChars = null, capture = null } = {}) {
  const text = typeof result === 'string' ? result : JSON.stringify(result) ?? String(result ?? '');
  const limit = normalizeModelResultCap(maxChars, null);
  const whole = (reason) => ({
    text,
    capped: false,
    capture: null,
    originalChars: text.length,
    shownChars: text.length,
    ...(reason ? { reason } : {}),
  });

  if (limit === null || text.length <= limit) return whole();
  // Nowhere to hold the body: returning less would lose it, which is the opposite of the point.
  if (typeof capture !== 'function') return whole('no-capture-store');

  let handle = null;
  try {
    handle = capture({ text })?.id ?? null;
  } catch {
    return whole('capture-failed');
  }
  if (!Number.isInteger(handle) || handle <= 0) return whole('capture-failed');

  const body = buildCappedBody(text, { handle, hint: formatResultCapHint(handle) });
  return {
    text: body,
    capped: true,
    capture: handle,
    originalChars: text.length,
    shownChars: body.length,
  };
}
