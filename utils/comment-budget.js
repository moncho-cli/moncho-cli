import { COMMENT_RATIO_DEFAULT, normalizeCommentRatio } from '../config/constants.js';

export { normalizeCommentRatio };

/**
 * The comment budget: how much of a file may be comment before it is telling a story.
 *
 * A comment says *why*, never *what* (`CONTRIBUTING.md` §Style). The failure this guards
 * against is drift: a model reads its own long comments and writes longer ones, so the
 * share of comment to code grows turn after turn. A ceiling makes that growth measurable,
 * and it is configured (`COMMENT_RATIO`) because the right share is a project's decision.
 *
 * The rule is prose in the agent prompt (`config/prompt.md` §3.5) and the number is
 * rendered into it here, exactly as the file size budget is (`utils/file-size-budget.js`).
 * The measurement is pure, so the same function backs the prompt rule and the report.
 */

/** The placeholder the prompt carries where the configured ratio belongs. */
export const COMMENT_RATIO_PLACEHOLDER = '{{COMMENT_RATIO}}';

/** Every placeholder this module renders. */
export const COMMENT_PLACEHOLDERS = Object.freeze([COMMENT_RATIO_PLACEHOLDER]);

/**
 * A usable comment ratio: a fraction in (0, 1], else `fallback`, else the default.
 *
 * The rule lives in `config/constants.js#normalizeCommentRatio` so the configured constant
 * and every consumer share one reading; it is re-exported here, where the budget's rule is
 * written. A value above 1 is a percentage (`50` and `50%` both mean a half), so `1` and
 * `100%` both mean "a comment may not outnumber the code".
 */

/**
 * Count a file's comment and code lines.
 *
 * A line is a **comment line** when it carries only comment text — a `//` line, or a line
 * inside a block comment. A line with code, even with a trailing comment, is a **code
 * line**: the remark is not what makes a file hard to read, and counting it as comment
 * would let a file hide its density behind one-liners. Blank lines are neither. A block
 * comment counts once per line it occupies, which is the honest reading of how much of the
 * file is prose.
 *
 * @param {string} text the file's text
 * @returns {{commentLines: number, codeLines: number, ratio: number}}
 */
export function measureComments(text) {
  let commentLines = 0;
  let codeLines = 0;
  let inBlock = false;
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    if (inBlock) {
      commentLines += 1;
      if (trimmed.includes('*/')) inBlock = false;
      continue;
    }
    if (trimmed.startsWith('//')) { commentLines += 1; continue; }
    if (trimmed.startsWith('/*')) {
      commentLines += 1;
      if (!trimmed.includes('*/')) inBlock = true;
      continue;
    }
    codeLines += 1;
  }
  // A file with comments and no code is over any budget, so the divisor is floored at 1
  // rather than allowed to produce Infinity.
  return { commentLines, codeLines, ratio: commentLines / Math.max(codeLines, 1) };
}

/**
 * Whether a measurement exceeds the configured ratio.
 *
 * @param {{commentLines?: number, codeLines?: number}} measurement
 * @param {unknown} [ratio] the configured ratio
 * @returns {boolean}
 */
export function exceedsCommentRatio(measurement, ratio = COMMENT_RATIO_DEFAULT) {
  const { commentLines = 0, codeLines = 0 } = measurement || {};
  return commentLines / Math.max(codeLines, 1) > normalizeCommentRatio(ratio);
}

/**
 * The files that have crept past the baseline.
 *
 * The gate is a **ratchet**: the tree already carries files over the ratio, so an absolute
 * threshold would be red from the first run and gate nothing. Only a **regression** — a file
 * newly over, or one grown worse than its baseline — is a failure; `tolerance` absorbs a
 * rounding artefact without hiding a real increase.
 *
 * @param {Array<{file: string, ratio: number}>} measured the files over the ratio
 * @param {Record<string, number>} [baseline] file -> ratio at the baseline
 * @param {number} [tolerance]
 * @returns {Array<{file: string, ratio: number, was: ?number}>}
 */
export function commentRegressions(measured, baseline = {}, tolerance = 0.005) {
  const known = baseline && typeof baseline === 'object' ? baseline : {};
  return (Array.isArray(measured) ? measured : [])
    .filter((entry) => {
      const was = known[entry.file];
      return was === undefined || entry.ratio > was + tolerance;
    })
    .map((entry) => ({ ...entry, was: known[entry.file] ?? null }));
}

/**
 * Render the configured ratio into the prompt, as a percentage.
 *
 * Every occurrence is replaced; a prompt with no placeholder is returned unchanged, byte
 * for byte.
 *
 * @param {string} prompt the prompt text
 * @param {object} [options]
 * @param {number} [options.ratio] the configured ratio
 * @returns {string}
 */
export function renderCommentRatio(prompt, { ratio = COMMENT_RATIO_DEFAULT } = {}) {
  const text = String(prompt ?? '');
  if (!text.includes(COMMENT_RATIO_PLACEHOLDER)) return text;
  const percent = Math.round(normalizeCommentRatio(ratio) * 100);
  return text.split(COMMENT_RATIO_PLACEHOLDER).join(`${percent}%`);
}

/**
 * The placeholders a rendered prompt still carries.
 *
 * @param {string} prompt the rendered prompt
 * @returns {string[]}
 */
export function unresolvedCommentPlaceholders(prompt) {
  const text = String(prompt ?? '');
  return COMMENT_PLACEHOLDERS.filter((placeholder) => text.includes(placeholder));
}
