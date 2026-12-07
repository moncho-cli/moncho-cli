/**
 * What the agent is told when it is serving a **board** rather than a terminal
 * (`docs/agent/nudelblase-context`).
 *
 * The agent prompt (`config/prompt.md`) is written for a person at a keyboard: it explains
 * that the user reads a transcript, that tool results are echoed, that a session has a folder
 * and a `task.md`. None of that is true of a nudelblase. A board shows a **bubble**, and the
 * person on the other side of it does not know — and should not have to know — where the
 * agent runs, what a session is, or that a `task.md` exists at all. They asked for work and
 * they want the result.
 *
 * Left to the terminal prompt, an agent driven through the endpoint does what it was told to
 * do there: it narrates, it reports on its own bookkeeping, it mentions the files it keeps.
 * That is the confusion this block removes — not by changing how the agent works, but by
 * telling it who is reading.
 *
 * It rides the **request prelude** (`app/context-window.js#ContextWindow.request`) beside the
 * session and project blocks, for the same reasons those do:
 *
 *  - it is *host data*, not conversation, so it never becomes a window chunk, never reaches
 *    `context.json`, and cannot be evicted by a compaction;
 *  - it is **constant for the process** — a bubble serves one board for its whole life — so
 *    the request prefix stays byte-identical and a provider prompt cache still hits;
 *  - with **no flag set** it answers `null`, so an ordinary terminal session sends exactly
 *    what it sent before this module existed.
 */

/** The marker the block starts with, so a reader can recognise it in a request. */
export const NUDELBLASE_MARKER = '[nudelblase]';

/**
 * The environment name that says "this process serves a board".
 *
 * Read here rather than through `config/constants.js` for the reason
 * `utils/session-store.js#SESSION_DIR` is: it is one flag with one reader, and the constants
 * module is already the largest file in the tree. The bubble runner sets it on the child it
 * spawns (`app/bubble-runner.js`).
 */
export const BUBBLE_ENV = 'MONCHO_NUDELBLASE_BUBBLE';

/**
 * Render the block.
 *
 * Pure: no environment, no registry, so the wording is unit-testable on its own.
 *
 * @returns {string} the message content
 */
export function formatNudelblaseBlock() {
  return [
    `${NUDELBLASE_MARKER} you are serving a **board**, not a terminal. Nobody is watching a`
      + ' transcript: the person on the other side sees a small bubble that carries your'
      + ' messages and the assets you attach, and nothing else.',
    '',
    '**Write few, short messages.** The bubble is a status light, not a diary. At most:',
    '- one opening line when you start, saying what you are about to do;',
    '- one or two status lines while you work, only when something actually changed;',
    '- one final line when you are done, saying what you produced.',
    'Nothing else. No narration of your steps, no restating the request, no summaries of'
      + ' summaries. A bubble with three short lines is right; a bubble with a page of prose'
      + ' is a failure even when the work was correct.',
    '',
    '**Never talk about yourself.** Do not mention your session, its id or folder, `task.md`,'
      + ' `implementation_plan.md`, tool names, or the fact that you run in a container. The'
      + ' person on the other side does not know any of that exists and does not want to. If'
      + ' they asked for work, they want the result — not a report on how you are organised.',
    '',
    '**The board cares about assets.** An asset is a file you produced or that they attached:'
      + ' a chart, a document, an image, a script. Attach what you make rather than describing'
      + ' it in prose — a description of a chart is not a chart. Read the assets you were'
      + ' handed before assuming you must create what they already gave you.',
    '',
    // The one rule about *reaching* the holder. An asset's `uri` looks fetchable and is not:
    // it is the holder's own route, and an agent that tries `web_fetch` on it gets a network
    // error that teaches it nothing — it spent a whole turn on exactly that. The query channel
    // is the only door, and saying so costs one line instead of a wasted turn.
    '**The holder is reached only through the query.** To get an asset\'s bytes, ask for them'
      + ' with `query_holder` (`kind: "fetch"`, the asset\'s `uri`); to find out which of their'
      + ' things contain something, use `kind: "match"`. Their `uri` is **their** route, not'
      + ' yours: never fetch it yourself with `web_fetch`, `run_bash` or anything else. That is'
      + ' not part of the protocol and it will fail. The answer comes back as a file in your'
      + ' session folder with a note saying where — read it with `read_file`.',
  ].join('\n');
}

/**
 * The block as one system message, or `null` when this process is not serving a board.
 *
 * @param {{enabled?: boolean}} [options] an override for a test, never for the shipped path
 * @returns {{role: 'system', content: string}|null}
 */
export function nudelblaseBlockMessage({ enabled = null } = {}) {
  const on = enabled === null ? Boolean(String(process.env[BUBBLE_ENV] ?? '').trim()) : enabled === true;
  if (!on) return null;
  const content = formatNudelblaseBlock();
  return content ? { role: 'system', content } : null;
}
