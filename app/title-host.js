import { firstUserMessage, formatTerminalTitle, formatTitleNotice, pathTail } from '../utils/session-title.js';
import { sessionOriginPath, sessionWorktree } from '../utils/session-version.js';

/**
 * The host half of the session title (`docs/interface/session-title`).
 *
 * The pure rules live in `utils/session-title.js` and the provider call in
 * `app/title-maker.js`; this module is the **seam** that ties them to the three places a
 * title has to land, and it is deliberately the only place that knows about all three:
 *
 *  - the **record** (`app/session-recorder.js#setTitle`), so the next save writes it and a
 *    resumed conversation comes back with it;
 *  - the **terminal window** (`app/tui-surface.js#setTitle`), so the window is named
 *    `MNCH - <path-tail> | <title>`;
 *  - the **transcript** (`log`), one plain line, so the user can see what the conversation
 *    was called without opening the picker.
 *
 * Four properties make it safe to hang off the first turn:
 *
 *  - **it runs once.** A latch keyed on the session id means the title is derived from the
 *    first user message and never re-derived — a later message does not rename the
 *    conversation, and a resumed session keeps the title it was written with.
 *  - **it never blocks the turn.** The call is started and forgotten: the turn runs while
 *    the title is being asked for, and the title lands whenever it lands. A slow provider
 *    costs the user nothing.
 *  - **it never throws.** A failed call answers `null`, and the three sinks are left
 *    exactly as they were — a session with no title is the ordinary case, not an error.
 *  - **it is presentation and identity only.** The title is never a chunk and never reaches
 *    the provider: it is asked *of* the model once, and then it is the harness's own label.
 *
 * @param {object} options
 * @param {Function} options.makeTitle `(firstMessage) => Promise<string|null>`
 * @param {object} [options.sessions] the session recorder (`setTitle`, `id`)
 * @param {Function} [options.setTerminalTitle] `(line) => void` — the window title sink
 * @param {Function} [options.log] the transcript line sink
 * @param {string} [options.cwd] the path the window title names (the session's folder)
 * @param {string} [options.originPath] the **host** path this run is for, when a runner
 *   mounted it (the container's cwd is `/app`, which names nothing)
 * @param {string} [options.branch] the branch this run is on, when the runner knows one
 * @returns {{maybeTitle: Function, title: string|null, pending: boolean}}
 */
export function createTitleHost({
  makeTitle = null,
  sessions = null,
  setTerminalTitle = null,
  log = () => {},
  cwd = process.cwd(),
  originPath = sessionOriginPath(),
  branch = sessionWorktree().branch,
} = {}) {
  const tail = pathTail(originPath || cwd);
  // The id the title belongs to. A `/new` rotates the id, so the latch re-arms for the new
  // conversation instead of keeping the old one's title.
  //
  // **The latch is the attempt, not the success.** A failed or empty title call must not be
  // retried on every later turn: the first message is the same evidence each time, so a
  // second ask would spend a call to get the same nothing. `attemptedFor` is set the moment
  // the call is started, so the conversation is named once or not at all.
  let attemptedFor = null;
  let title = null;
  let pending = false;

  /** Put a derived title in all three places. A blank title is silence. */
  function apply(next) {
    const name = typeof next === 'string' && next.trim() ? next.trim() : null;
    if (!name) return null;
    title = name;
    sessions?.setTitle?.(name);
    const line = formatTerminalTitle({ title: name, pathTail: tail, branch });
    if (line && typeof setTerminalTitle === 'function') {
      try { setTerminalTitle(line); } catch { /* a window title is never worth a turn */ }
    }
    const notice = formatTitleNotice({ title: name, pathTail: tail, branch });
    if (notice) log(notice);
    return name;
  }

  return {
    /**
     * Derive a title for the conversation if it does not have one yet.
     *
     * Called on the first user chunk of a turn. It reads the first user message from the
     * window, starts the call and returns at once — the promise is deliberately not
     * awaited, so the turn is never held up. A session that already has a title, a window
     * with no user message yet, and a host with no provider are all silent no-ops.
     */
    maybeTitle(chunks = []) {
      const id = sessions?.id ?? null;
      if (attemptedFor === id) return title;
      // A resumed conversation already carries its title: adopt it into the latch and paint
      // the window, without spending a call to re-derive what is already known.
      if (sessions?.title) {
        attemptedFor = id;
        title = sessions.title;
        const line = formatTerminalTitle({ title, pathTail: tail, branch });
        if (line && typeof setTerminalTitle === 'function') {
          try { setTerminalTitle(line); } catch { /* see above */ }
        }
        return title;
      }
      const first = firstUserMessage(chunks);
      if (!first || typeof makeTitle !== 'function') return null;
      attemptedFor = id;
      pending = true;
      // Started, never awaited: the title rides beside the turn, it does not gate it.
      Promise.resolve()
        .then(() => makeTitle(first))
        .then((derived) => apply(derived))
        .catch(() => null)
        .finally(() => { pending = false; });
      return null;
    },
    /** The title derived so far, or `null`. */
    get title() {
      return title;
    },
    /** True while a title call is in flight. */
    get pending() {
      return pending;
    },
  };
}
