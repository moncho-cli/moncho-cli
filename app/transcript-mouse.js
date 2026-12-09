import { isSamePoint } from './transcript-select.js';

/**
 * The mouse gestures that make a selection: press, drag, and the release that copies.
 *
 * Kept apart from both halves it joins, because the *shape* it works with is neo-blessed's and
 * not a choice. Four facts decide it, and each cost a working version to learn:
 *
 *  1. **A drag arrives as repeated `mousedown`, never as `mousemove`.** blessed recognises
 *     motion only from the *no-button* report codes (`program.js#_bindMouse`), and a drag
 *     carries the button bit, so it falls through to `action = 'mousedown'` with the *new*
 *     coordinates. Every step of a drag re-enters `mousedown`, so the handler must **extend**
 *     the gesture rather than restart it.
 *  2. **`mousemove` means a hover** — the pointer moving with no button held — so it must not
 *     select anything.
 *  3. **A report the pointer is not over never reaches the widget.** blessed hit-tests each
 *     report and emits the action **only to the element under the pointer**
 *     (`screen.js#_listenMouse`), so a drag step or release landing on the status bar, the
 *     input box or the brand line is answered by *that* element. The screen, however, re-emits
 *     **every** report. So the **release is bound on the screen** — releasing anywhere
 *     finishes the gesture — and a **drag step is taken on the screen too, but only while a
 *     gesture is already live**, which keeps a press *outside* the pane from starting a
 *     selection.
 *  4. **`click` is emitted before `mouseup`** for the same report, so both edges finish a
 *     gesture; `finish()` on an already finished one answers null, so a terminal that sends
 *     both copies exactly once.
 *
 * The binding is therefore: `mousedown` **on the widget** (first press opens, later ones
 * extend, repainting each time); `mousedown` **on the screen** (a drag step that left the pane,
 * only while live); `mousemove` **on the widget** (extends a live gesture only); `mouseup`
 * **on the screen** (finishes it, with the release point clamped into the drawn content); and
 * `click` **not bound here** — the pane asks the selection first and falls through to the block
 * toggle only for a plain click, so the two cannot race.
 *
 * **No modifier opens the gesture, and Shift in particular cannot.** Shift+drag is the
 * terminal's own chord — xterm, iTerm2, Kitty, Windows Terminal, Ghostty and Warp all use it to
 * *suspend mouse reporting* — so gating on Shift hands the gesture to the terminal: this
 * program never sees the press or the release, and nothing is copied. A plain press opens the
 * gesture instead, leaving the two selections as complements.
 *
 * A bare widget with no screen (a unit test) keeps the widget bindings, which still cover a
 * press, drag and release inside the pane. `repaintSoon` is a coalescer
 * (`app/paint-coalescer.js`) that collapses a burst of drag reports into one paint per turn;
 * the release paints at once and cancels any pending one. The gesture state lives in
 * `app/transcript-select.js`, which is pure.
 */
export function bindSelectionGestures({
  widget = null, screen = null, selection = null, repaint = () => {}, repaintSoon = null,
} = {}) {
  if (!widget || typeof widget.on !== 'function' || !selection) {
    return { dispose() {}, get bound() { return false; } };
  }

  const hasScreen = Boolean(screen && typeof screen.on === 'function');
  // Without a screen the widget takes the release itself; with one the screen is the only
  // place every report is guaranteed to arrive (fact 3).
  const releaseTarget = hasScreen ? screen : widget;

  // The band's repaint during a drag is **coalesced** (app/paint-coalescer.js): a fast drag
  // arrives as a burst of reports in one turn, and painting for each of them costs the sum
  // of those paints — one full re-render of the conversation per report, which is the lag a
  // long transcript reports. One request per turn is the same paint the last report of the
  // turn would have produced, so the band lands on the pointer's final position either way.
  // An injected coalescer is what lets a test drive it; without one, painting is immediate.
  const bandSoon = typeof repaintSoon?.request === 'function'
    ? () => repaintSoon.request()
    : repaint;

  /**
   * A press, or a drag step: open the gesture, or extend it from where it is.
   *
   * Every press is honoured, with or without a modifier: no key opens the gesture (see the
   * header — Shift belongs to the terminal). A press that no gesture is live for opens one,
   * and a press while one *is* live extends it, which is how a real drag reaches us
   * (fact 1 above). A press that the pointer reports as a plain click still opens a gesture,
   * finishes on the same cell and answers `finish()` with null, so it falls through to the
   * block toggle exactly as before.
   *
   * The band is repainted only when the point actually **changed** (`isSamePoint`, by value —
   * the two points are distinct objects, so an identity test is always true and repainted for
   * every duplicate report).
   */
  const press = (data) => {
    const before = selection.focus;
    const point = selection.start(data);
    if (!point) return;
    if (selection.dragging && !isSamePoint(point, before)) bandSoon();
  };

  const onDown = (data) => press(data);

  // A drag step that has left the pane. The screen sees these, and so does it see every
  // press aimed at another region: only a gesture already in flight may answer one, or
  // clicking the input box would start selecting the conversation.
  const onDragOutside = (data) => {
    if (!selection.dragging) return;
    press(data);
  };

  const onMove = (data) => {
    // A move with no gesture in flight is a hover: the pointer merely crossing the
    // conversation must not repaint it or select anything.
    if (!selection.dragging) return;
    if (selection.move(data)) bandSoon();
  };

  // The release copies. It ends the gesture from wherever the button came up, and it paints
  // **at once** — any pending coalesced paint is dropped first, never run after it: the band
  // has to leave the screen at that instant, and a late paint would re-draw the very band the
  // release just cleared (or, worse, land after the reader began another gesture).
  const onUp = (data) => {
    if (!selection.dragging) return;
    if (typeof repaintSoon?.cancel === 'function') repaintSoon.cancel();
    if (selection.finish(data)) repaint();
  };

  const listens = [
    [widget, 'mousedown', onDown],
    [widget, 'mousemove', onMove],
    [releaseTarget, 'mouseup', onUp],
  ];
  if (hasScreen) listens.push([screen, 'mousedown', onDragOutside]);

  for (const [target, event, handler] of listens) target.on(event, handler);

  return {
    get bound() {
      return true;
    },
    dispose() {
      for (const [target, event, handler] of listens) {
        if (typeof target.removeListener === 'function') target.removeListener(event, handler);
      }
      selection.cancel();
    },
  };
}