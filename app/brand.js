import pkg from '../package.json' with { type: 'json' };

/**
 * The brand line (`docs/interface/brand-line`): the one row of text that names the
 * program, right-aligned on the **very first row of the screen**.
 *
 * A line of text, not the image the original backlog item asked for: neo-blessed
 * addresses a **character cell**, with no per-pixel colour and no alpha, so a raster
 * image would need a protocol it does not speak. The line is `MONCHO (v <version>)`,
 * the version being the one `package.json` declares, with a live reading optionally
 * prefixed: `RAM 52M - MONCHO (v 0.45.0)`.
 *
 * The reading and the mark are **one string in one widget**, deliberately: two boxes on
 * one row are two positioned updates, and the right-anchored mark's repaint took the left
 * slot's cells with it. Composing the text first makes that impossible. One box also means
 * one colour, because an inline `{colour-fg}` tag would count its own bytes towards the
 * cell width (the quirk on `BRAND_COLOR` below).
 *
 * Pure and terminal-free: no `fs`, no screen, so the formatting and the fit rule are
 * unit tested without a pty.
 */

/** The program's name, as it is painted. */
export const BRAND_NAME = 'MONCHO';

/** The version `package.json` declares, or a visible `0.0.0` if it is ever missing. */
export const BRAND_VERSION = (() => {
  const raw = typeof pkg?.version === 'string' ? pkg.version.trim() : '';
  return raw || '0.0.0';
})();

/**
 * The blessed colour of the brand line: the brightest white there is, so the mark
 * reads as a mark on a dark terminal without shouting over the conversation.
 *
 * It is applied as the box's **`style.fg`**, never as an inline `{colour-fg}` tag,
 * and that is not a style preference: neo-blessed counts the tag's own bytes towards
 * the cell width, so a box sized to the visible line loses its last characters
 * (`MONCHO (v      ` instead of `MONCHO (v 1.0.0)`). A style attribute has no such
 * problem, because there is nothing in the content to count.
 */
export const BRAND_COLOR = 'bright-white';

/**
 * Where the line sits: row **0**, the very first row of the screen, one column in
 * from the right edge — the same right edge the status bar's meter and the notices
 * end on, so the three line up.
 *
 * Row 0 is not free by accident: `app/tui-layout.js#setBrandRows` displaces the whole
 * conversation one row down (the transcript's `top` becomes the brand's height), so
 * the conversation's border *is* the row below the mark.
 */
export const BRAND_TOP = 0;
export const BRAND_RIGHT = 1;

/**
 * What separates the live reading from the mark: `RAM 52M` ` - ` `MONCHO (v 0.45.0)`.
 *
 * Spaces on both sides on purpose — the two are different facts and the dash should
 * read as a separator, not as part of either one.
 */
export const BRAND_SEPARATOR = ' - ';

/**
 * The mark alone: `MONCHO (v 1.0.0)`. A blank or missing version falls back to the
 * declared one rather than painting `MONCHO (v )`.
 */
export function formatBrand(version = BRAND_VERSION) {
  const value = String(version ?? '').trim() || BRAND_VERSION;
  return `${BRAND_NAME} (v ${value})`;
}

/**
 * The whole line: the live reading prefixed to the mark, or the mark alone when there
 * is no reading.
 *
 * A blank or whitespace-only stat is the same as none — the row must never read
 * ` - MONCHO (v 1.0.0)`, which would be a separator between a fact and nothing.
 */
export function formatBrandLine({ version = BRAND_VERSION, stat = '' } = {}) {
  const mark = formatBrand(version);
  const reading = String(stat ?? '').trim();
  return reading ? `${reading}${BRAND_SEPARATOR}${mark}` : mark;
}

/**
 * The size the brand line needs in an `width` by `height` region of terminal cells,
 * or `null` when the region cannot hold it.
 *
 * It is one row however wide the terminal is, and it is **all or nothing**: the line
 * is a mark, not prose, so a narrow window hides it rather than clipping or wrapping
 * it, and the row it would have used goes back to the conversation. This is the
 * honest successor of the "if the window is small" clause of the original item —
 * the same rule, one line instead of a square.
 */
export function resolveBrandSize({ width = 0, height = 0, line = '' } = {}) {
  const text = String(line ?? '');
  const columns = Math.max(0, Math.trunc(Number(width) || 0));
  const rows = Math.max(0, Math.trunc(Number(height) || 0));
  if (!text) return null;
  if (columns < text.length) return null;
  if (rows < 1) return null;
  return { cols: text.length, rows: 1 };
}

/**
 * What row 0 should actually paint: the full line, the mark alone, or nothing.
 *
 * **The mark has priority.** The reading is a convenience; the version is what the row
 * exists to state, so a window too narrow for both drops the reading and keeps the
 * version — never the other way round. Three outcomes, in the order they are tried:
 *
 *  1. `RAM 52M - MONCHO (v 0.45.0)` — the room is there for both;
 *  2. `MONCHO (v 0.45.0)` — the room is there for the mark, not the reading;
 *  3. `null` — not even the mark fits, so the row goes back to the conversation.
 *
 * Each candidate is measured by `resolveBrandSize()`, so "it fits whole or it is not
 * painted" stays one rule in one place rather than being restated here.
 *
 * @returns {{text: string, cols: number, rows: number, stat: boolean}|null}
 */
export function resolveBrandLine({ width = 0, height = 0, version = BRAND_VERSION, stat = '' } = {}) {
  const reading = String(stat ?? '').trim();
  const full = formatBrandLine({ version, stat: reading });
  const fullSize = resolveBrandSize({ width, height, line: full });
  if (fullSize) return { ...fullSize, text: full, stat: Boolean(reading) };

  const mark = formatBrand(version);
  const markSize = resolveBrandSize({ width, height, line: mark });
  if (markSize) return { ...markSize, text: mark, stat: false };

  return null;
}
