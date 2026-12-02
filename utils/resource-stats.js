/**
 * The agent's own memory footprint, as the one number row 0 can carry.
 *
 * The brand line (`docs/interface/brand-line`) answers "which build is this?"; the
 * status rows answer "how full is the window?" and "how long has this cost me?". None
 * of them answers "what does this thing weigh?", which is the question a reader asks
 * when they are deciding whether to leave an agent running — and the one a harness is
 * usually judged on. This module owns that fourth reading.
 *
 * Three decisions, and they are the reason the reading is worth showing at all:
 *
 *  - **it is the process, not the machine.** `process.memoryUsage().rss` is the agent's
 *    own resident set. The container is started with **no** `--memory` limit
 *    (`bin/lib/container.sh` sets none), so `memory.max` reads `max` and the cgroup is
 *    unbounded: `os.totalmem()` and `os.freemem()` report the *host's* memory, not the
 *    sandbox's. A row reading "23G free" would be a statement about the user's laptop
 *    wearing the agent's name, which is exactly the kind of number a reader trusts and
 *    should not. The process reading has no such problem, needs no `/proc` and no
 *    cgroup-version check, and is the same answer on the macOS host `./start.sh` runs
 *    on.
 *  - **it is display only.** Like the working-time counter (`utils/working-time.js`) and
 *    unlike the call pulse, this never becomes a chunk, never reaches the provider and
 *    never lands in a session file: it is a view of the running process, not a fact
 *    about the conversation. Nothing here can change the request bytes, so the prompt
 *    cache is untouched by it.
 *  - **it is a slow tick, not a fast one.** Memory does not move like a clock, so the
 *    gauge samples on its own interval (5s) rather than per frame, and the timer is
 *    `unref`'d so a live read-out can never be the thing that keeps the process alive.
 *
 * Pure and terminal-free: the reader, the timer and the listeners are all injected, so
 * the formatting and the gauge are unit tested without a clock or a screen.
 */

/** The label the row paints before the number. */
export const RAM_LABEL = 'RAM';

/** How often the gauge re-reads the footprint while it has a listener. */
export const RAM_TICK_MS = 5000;

/**
 * A byte count as one short cell-friendly label: `512K`, `52M`, `1.2G`.
 *
 * Rounded to the unit a reader can act on — a resident set reported to the byte is
 * noise that changes on every sample, and the row is four cells wide by design. The
 * unit is chosen from the *mebibyte* boundary, so `52M` means the same thing here as it
 * does in `docker stats`. Junk and negatives read as `0M` rather than `NaNM`.
 */
export function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '0M';
  const mb = value / 1048576;
  if (mb < 1) return `${Math.max(0, Math.round(value / 1024))}K`;
  if (mb < 1024) return `${Math.round(mb)}M`;
  return `${(mb / 1024).toFixed(1)}G`;
}

/**
 * The reading as the brand row spells it: `RAM 52M`.
 *
 * It is the **left half** of the line `app/brand.js#formatBrandLine` composes --
 * `RAM 52M - MONCHO (v 0.45.0)` -- and it does not know about the mark, so the two can
 * be tested apart.
 *
 * One number, no percentage and no unit word beyond the label, for the reason the row
 * is a mark rather than a table: there is no room for the thinking/tool split here, and
 * a percentage of an unbounded cgroup would be a fraction of nothing.
 */
export function formatRamStat(bytes) {
  return `${RAM_LABEL} ${formatBytes(bytes)}`;
}

/** The live reading: this process's resident set, in bytes. */
export function readRss() {
  return process.memoryUsage().rss;
}

/**
 * The sampling gauge behind the row.
 *
 * `subscribe(listener)` arms the timer on the first listener and calls the listener
 * **immediately**, so the row has a number on the first frame instead of appearing a
 * tick later. The returned function unsubscribes; the timer is disarmed once nothing is
 * listening, and `close()` releases it for good (screen teardown).
 *
 * A reader that throws is caught: this is display only, and a broken row must never
 * cost the user their turn — the same rule `createWorkingClock()` follows.
 */
export function createRamGauge({
  read = readRss,
  tickMs = RAM_TICK_MS,
  arm = setInterval,
  disarm = clearInterval,
} = {}) {
  const listeners = new Set();
  let timer = null;

  /** Read once and hand the sample to every listener. */
  const sample = () => {
    let bytes = 0;
    try {
      bytes = Number(read()) || 0;
    } catch {
      // A reader that cannot answer says zero rather than taking the screen down.
      bytes = 0;
    }
    const snapshot = { bytes, text: formatRamStat(bytes) };
    for (const listener of listeners) {
      try {
        listener(snapshot);
      } catch {
        // display only: a broken row must not break the turn
      }
    }
    return snapshot;
  };

  const stopTimer = () => {
    if (timer === null) return;
    disarm(timer);
    timer = null;
  };

  return {
    /** Read now, without arming anything. */
    sample,
    /** Follow every sample, the first one included; returns the unsubscribe. */
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      if (timer === null) {
        timer = arm(() => sample(), tickMs);
        if (typeof timer?.unref === 'function') timer.unref();
      }
      sample();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) stopTimer();
      };
    },
    isTicking: () => timer !== null,
    /** Release the timer and the listeners (screen teardown, process exit). */
    close() {
      stopTimer();
      listeners.clear();
    },
  };
}
