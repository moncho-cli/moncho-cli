import blessed from 'neo-blessed';
import { setTerminalColorCount } from './terminal-capability.js';
import { nativeSelectionEnabled } from '../config/constants.js';

/**
 * The blessed screen itself, and the repaint latch that goes with it.
 *
 * Three decisions live here, all about how blessed is set up rather than what the TUI draws:
 *
 *  - **`forceUnicode`.** `fullUnicode` alone is not enough: neo-blessed derives the flag from
 *    the **terminfo** entry it managed to parse, so on a box whose entry it cannot read (no
 *    terminfo, an unknown `$TERM`) the widget replaces every double-width glyph with `??` —
 *    which is what turned every emoji into question marks. `forceUnicode` makes the screen
 *    trust the terminal rather than the terminfo entry.
 *  - **the repaint latch.** `stdout` is not a TTY when `./start.sh start` runs detached, and
 *    there is no screen to build at all; once there is one, every part of the wiring repaints
 *    through the same `refresh`, and a closed screen is never rendered again — a render after
 *    `destroy()` is what turns a clean exit into a stack trace.
 *  - **who owns the mouse.** By default (`NATIVE_SELECTION_ENABLED`) the mouse is left to the
 *    terminal entirely; with the switch off, this module asks for SGR instead of blessed's
 *    ?1005 (`docs/interface/clipboard-selection`).
 *
 * Extracted from `app/tui.js` to keep the wiring module inside the project's line budget; it is
 * the *setup* of the screen, not a region on it.
 */
export function createScreen({ input, output, nativeSelection = null } = {}) {
  if (!output?.isTTY) return null;

  // Resolved here when the caller did not decide (`app/tui.js` passes its own answer so the
  // choice is made once for the whole screen); `null` means "ask the environment".
  const terminalKeepsMouse = nativeSelection === null ? nativeSelectionEnabled() : Boolean(nativeSelection);

  const screen = blessed.screen({
    input,
    output,
    smartCSR: true,
    fullUnicode: true,
    forceUnicode: true,
    title: 'Moncho',
    warnings: false,
    autoPadding: true,
  });

  // The terminal's own colour capability, recorded once from the real screen: a bright
  // background is painted as its base colour on a terminal with fewer than sixteen colours,
  // and the skins command says so rather than letting the user think the colour was
  // ignored (`app/terminal-capability.js`).
  setTerminalColorCount(screen.tput?.colors ?? null);

  // --- who owns the mouse (`NATIVE_SELECTION_ENABLED`, opt-in) -----------------------------
  //
  // **The terminal's own selection is the default**, and this is the only place that can honour
  // it: blessed calls `program.enableMouse()` the moment *any* mouse listener is bound anywhere
  // (`screen.js#_listenMouse`) and re-arms it from `Screen#resume`. There is no option that says
  // "do not report the mouse", so turning the method into a no-op is what leaves the terminal
  // owning its own selection. The two are mutually exclusive on a bare drag: while a terminal
  // reports the mouse it sends drags here and keeps its own selection off. The cost is real and
  // deliberate — the wheel, the click-to-expand block and the in-app selection all stop, because
  // all three are built on those reports (docs/interface/clipboard-selection).
  //
  // --- and the encoding, when this program does keep the mouse (`?1006` SGR) --------------
  //
  // With the switch off, the mouse is this program's, and the protocol matters: blessed chooses
  // it from `$TERM` and asks for **?1005, the X10 encoding**, whose button byte carries no
  // *modifier on a release* — so a Shift release and a Shift hover arrive as the **same byte**
  // (35 + 4 = 39), and blessed's decoder (`b -= 32`, then `b === 3` for a release) reads the
  // Shift release as `mousedown`. The selection gesture (`app/transcript-mouse.js`) *finishes*
  // on `mouseup`, so such a release never finishes it: the band stays on screen and nothing is
  // copied. SGR has the room X10 lacks — the edge is the final byte (`M` press, `m` release) —
  // and blessed already decodes it correctly, so the fix is to *ask* for it.
  if (terminalKeepsMouse) {
    screen.program.enableMouse = function enableMouseNoop() {
      return false;
    };
  } else {
    screen.program.enableMouse = function enableMouseSgr() {
      return this.setMouse({
        sgrMouse: true,   // ?1006 — button + modifiers in parameters, M/m for the edge
        utfMouse: false,  // ?1005 — X10, which conflates a Shift release with a Shift hover
        vt200Mouse: true, // ?1000 — press and release
        cellMotion: true, // ?1002 — motion while a button is held
        allMotion: true,  // ?1003 — motion with no button (blessed's hover)
      }, true);
    };
  }

  let closed = false;

  return {
    screen,
    /** Repaint, unless the screen has already been torn down. */
    refresh() {
      if (!closed) screen.render();
    },
    /** True once `close()` has run, so no region repaints a destroyed screen. */
    isClosed() {
      return closed;
    },
    markClosed() {
      closed = true;
    },
  };
}