import { APPROACH_INSTRUCTION } from './approach-gate.js';
import { EMPTY_REPLY_INSTRUCTION } from './empty-reply.js';
import { LOOP_REASK_INSTRUCTION } from './loop-guard.js';
import { WORK_PROMPT_PREFIX } from './work-drive.js';
import { HOST_MARKER } from '../utils/task-pulse.js';

/**
 * `/undo` — rewind the conversation to the last thing the *user* said, and put it back
 * in the input box so it can be edited and sent again.
 *
 * The need is the one every chat has: the last turn went the wrong way — a typo in the
 * prompt, an instruction that was misunderstood, a model that ran off in the wrong
 * direction — and the only way out was to type the whole message again into a
 * conversation that already carried the bad turn. A rewind removes the turn and hands
 * the message back, which is what makes the second attempt cheap.
 *
 * Four decisions fix the behaviour, and each is why the module is shaped the way it is:
 *
 *  - **the target is the last message the person wrote, never one the host wrote.** The
 *    conversation carries `user` chunks the model did not receive from the user at all:
 *    the approach ask, the empty-reply re-ask, the pulse wrap-up warning, the loop
 *    guard's re-ask and the `work:on` self-drive's hand-out. Rewinding to one of those
 *    would put *the host's* words in the box and leave the user's own message in the
 *    conversation — the exact opposite of the command. So the finder skips them, and a
 *    conversation holding nothing but host messages has no target at all.
 *  - **the target message is removed, not kept.** A rewind means the turn did not
 *    happen, so the message goes back to where it came from: the box. Keeping it in the
 *    window *and* in the box would send it twice.
 *  - **everything after it goes with it**, which is the whole point: the assistant
 *    chunks, the tool calls and their results of the abandoned turn are all after the
 *    message that caused them.
 *  - **the command moves the window, the host moves the view.** `rewind()` is the
 *    window's own seam (`app/context-window.js`), so the command never rebuilds the
 *    chunk list itself; the transcript, the meter and the input box belong to the host,
 *    which does them from the `UNDONE` result (`app/session-loop.js`).
 *
 * Pure where it can be: the recogniser and the finder are plain values in and out, so
 * the rule is unit tested without a window, a provider or a terminal.
 *
 * @see docs/interface/undo
 */

/** A refusal the user can act on: its own code, and a message naming the reason. */
function refuse(code, message) {
  return { ok: false, code, message };
}

/**
 * True when a `user` chunk was written by the **host** rather than by the person.
 *
 * The conversation has no field for this — a host message is delivered as an ordinary
 * `user` chunk, because the model has to read it as something said to it — so the
 * wording is the only thing that tells the two apart. Each host message therefore opens
 * with a marker or an instruction the host owns, and this is the one place that knows
 * the list. A message that merely *mentions* one of these (a user quoting the prompt)
 * is not one: the test is the opening, not a substring.
 *
 * @param {string} text the chunk's content
 * @returns {boolean}
 */
export function isHostInstruction(text) {
  const value = String(text ?? '').trimStart();
  if (value === '') return false;
  if (value.startsWith(HOST_MARKER)) return true;
  if (value.startsWith(APPROACH_INSTRUCTION)) return true;
  if (value.startsWith(EMPTY_REPLY_INSTRUCTION)) return true;
  // The loop guard's re-ask appends the pending items after the instruction, so it is a
  // prefix rather than an equality (`app/loop-guard.js#formatReaskPrompt`).
  if (value.startsWith(LOOP_REASK_INSTRUCTION)) return true;
  // The `work:on` self-drive hands over a `task.md` item in the host's own words.
  if (value.startsWith(WORK_PROMPT_PREFIX)) return true;
  return false;
}

/**
 * Where a rewind lands: how many chunks to keep, and the message to hand back.
 *
 * The scan runs backwards from the newest chunk, so the *last* thing the user said wins
 * — a conversation with several turns rewinds one turn, not all of them. `null` when
 * there is nothing to rewind to: an empty window, or one whose every `user` chunk was
 * written by the host.
 *
 * `keep` is the target's own index, so the message and everything after it are dropped
 * together. A leading `system` chunk (a compaction summary) sits *before* the target and
 * is therefore kept, which is deliberate: the summary stands for a stretch of history
 * that is not the turn being rewound, and dropping it would lose the only record of it
 * left in the window.
 *
 * @param {any[]} chunks the window, oldest first
 * @returns {{keep: number, prompt: string, index: number}|null}
 */
export function findRewindTarget(chunks = []) {
  const list = Array.isArray(chunks) ? chunks : [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const chunk = list[index];
    if (chunk?.role !== 'user') continue;
    const content = typeof chunk.content === 'string' ? chunk.content : '';
    if (isHostInstruction(content)) continue;
    if (content.trim() === '') continue;
    return { keep: index, prompt: content, index };
  }
  return null;
}

/**
 * `/undo` — rewind to the last message the user wrote and hand it back.
 *
 * The result carries the message so the host can put it in the input box, and the count
 * of chunks dropped so the transcript reload and the report agree on what happened.
 */
export function undoCommand() {
  return {
    name: 'undo',
    description: 'rewind to your last message and put it back in the input box',
    run(ctx = {}) {
      const { arg = '', manager = null } = ctx;

      if (!manager || typeof manager.contextWindow?.rewind !== 'function') {
        return refuse('NO_CONTEXT_WINDOW', 'This front end has no context window, so there is nothing to rewind.');
      }
      if (String(arg).trim() !== '') {
        return refuse('UNKNOWN_ARG', `Unknown argument "${arg}" for /undo. Use /undo on its own.`);
      }

      const chunks = manager.contextWindow.chunks;
      const target = findRewindTarget(chunks);
      if (!target) {
        return refuse(
          'NOTHING_TO_UNDO',
          'There is no message of your own to rewind to in this conversation.',
        );
      }

      const dropped = manager.contextWindow.rewind(target.keep);
      return {
        ok: true,
        code: 'UNDONE',
        // The message goes back to the box, so the host needs the text, not the chunk.
        prompt: target.prompt,
        dropped: dropped.length,
        chunks: manager.contextWindow.chunks.length,
        message: `Rewound ${dropped.length} chunk(s) to your last message.`
          + ' It is back in the input box — edit it and send it again.',
      };
    },
  };
}
