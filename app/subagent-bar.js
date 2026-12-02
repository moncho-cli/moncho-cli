import blessed from 'neo-blessed';
import { CONVERSATION_COLORS } from './theme.js';
import { fgTag } from './paint-tags.js';

/**
 * Bind the pinned sub-agent view (`app/subagent-block.js`) to a floating blessed region at
 * the bottom of the conversation (`docs/context/subagents`).
 *
 * The bar is the screen half of the pinned block, and it follows the same three rules the
 * sticky last-user-message bar keeps (`app/sticky-bar.js`) for the same reasons:
 *
 *  - **floating, not a region.** It sits over the last rows of the transcript instead of
 *    taking rows from it, so a fan-out appearing and disappearing never reflows the layout
 *    below — a region that resized would move the status bar and the input box with every
 *    child's progress message.
 *  - **a view of the registry, never a copy.** `paint(view)` is handed the registry's own
 *    snapshot (`app/subagent-block.js#snapshot`), which drops terminal children, so a row
 *    that lands stops being painted the moment its pin clears.
 *  - **bounded rows.** A fan-out of ten is capped at `maxRows` so the pin can never grow
 *    into the conversation it explains; the overflow is simply not painted, and the pinned
 *    count remains readable in `snapshot().pinned`.
 *
 * Content is painted in the tool family's colour, so a sub-agent row reads as the same kind
 * of chrome as a tool block rather than as a message.
 *
 * With no screen (the line CLI, a unit test) the whole thing still works — it paints nothing
 * and reports the lines it would have — which is how the suites drive it.
 */
export function createSubAgentBar({
  screen = null,
  bottomOf = () => 6,
  refresh = () => {},
  maxRows = 4,
} = {}) {
  let closed = false;
  let painted = 0;

  const widget = screen
    ? blessed.box({
      parent: screen,
      left: 0,
      right: 0,
      bottom: Math.max(0, Math.trunc(Number(bottomOf())) || 0),
      height: 1,
      tags: true,
      hidden: true,
      // Never focusable: the input box is the single arming point of the screen
      // (`docs/interface/input-focus`), and a row that could be focused would be the next
      // "the box lost focus" bug.
      clickable: false,
      autoFocus: false,
      padding: { left: 1, right: 1 },
    })
    : null;

  /**
   * Paint the current pinned view. Returns the rows painted, so the wiring and the tests
   * can tell a hide from a paint without reaching into the widget.
   *
   * @param {object} view the registry snapshot (`{ lines, pinned }`)
   * @returns {string[]} the rows painted, `[]` when nothing is pinned
   */
  const paint = (view = null) => {
    if (closed) return [];
    const lines = Array.isArray(view?.lines) ? view.lines.filter((line) => String(line ?? '') !== '') : [];
    const rows = lines.slice(0, Math.max(1, Math.trunc(Number(maxRows)) || 1));
    painted = rows.length;

    if (widget) {
      // The bottom follows the queue bar: while messages are queued the conversation's own
      // bottom moves up, and the pin must move with it or it would float over the queue.
      widget.bottom = Math.max(0, Math.trunc(Number(bottomOf())) || 0);
      widget.setContent(rows.map((line) => fgTag(CONVERSATION_COLORS.tool, line)).join('\n'));
      widget.height = Math.max(1, rows.length);
      widget.hidden = rows.length === 0;
    }
    refresh();
    return rows;
  };

  return {
    widget,
    paint,
    /** The rows painted right now (0 while nothing is pinned). */
    get height() {
      return closed ? 0 : painted;
    },
    /** Whether the bar is on screen. */
    get visible() {
      return Boolean(widget) && widget.hidden === false;
    },
    close() {
      if (closed) return;
      closed = true;
      if (widget && typeof widget.destroy === 'function') widget.destroy();
    },
  };
}
