import { getContextWindow, getSession, notifyCollapse } from '../utils/host.js';
import { writeChunkpactionCapture } from '../utils/chunkpaction-store.js';
import { chunkpactionEnabled } from '../config/constants.js';
import { maskChunks } from '../utils/secret-mask.js';

/**
 * Run the item collapse and persist what it replaced (`docs/context/item-collapse`,
 * `docs/context/chunkpaction`).
 *
 * The wiring half, kept apart from the rule as `app/compaction-runner.js` is kept apart from
 * `utils/compaction.js`: the rule is pure and unit tested on arrays, while *this* reaches the
 * live window and the session folder. Two things have to be true, and this module is where
 * they meet: the **window** holds the chunks (`app/context-window.js`) and is the only thing
 * that can rewrite them; the **capture** must be written *before* the rewrite, because the
 * summary names the capture id — so the writer is handed to the window rather than called
 * here, and a writer that throws leaves the window untouched. With no window or no session it
 * is a silent no-op, the shape every other registry-backed step has.
 *
 * The request is deferred to the batch: `tools/update_task.js` completes an item from *inside*
 * a tool call, and a tool call is only half of what the batch appends (`app/tool-batch.js`
 * writes the assistant chunk before the call and the `tool` result after). Collapsing at the
 * moment the tool finished would see a run ending on a tool call whose result is not written
 * yet — the shape the rule must refuse (`utils/item-collapse.js#cutsToolBatch`). So
 * `update_task` *asks* and the batch *runs it* once its chunks are all in. One request is one
 * collapse: a run never drained collapses nothing.
 */

/** Why a collapse was skipped: the window is already past its compaction budget. */
export const OVER_BUDGET = 'over-budget';

/** The item-completion a tool asked for, waiting for the batch to finish appending. */
let pending = null;

/** True when the window reports that a compaction is already due. */
function overBudget(window) {
  return typeof window.needsCompaction === 'function' && window.needsCompaction() === true;
}

/**
 * Ask for the finished item's section to be collapsed once the surrounding tool batch has
 * appended every chunk it owns.
 *
 * @param {Iterable<string>} completed the items `task.md` reports as done
 * @returns {boolean} true when the request was recorded for a live window and session
 */
export function requestItemCollapse(completed = []) {
  // The switch is read here, at the moment a collapse is asked for: off means the section
  // stays verbatim in the window and nothing is written to the capture file.
  if (!chunkpactionEnabled()) return false;
  const window = getContextWindow();
  if (!window || typeof window.collapseCompleted !== 'function') return false;
  if (!getSession()?.id) return false;
  // A window already past its budget has a compaction coming at the next call, and that
  // compaction evicts the very section a collapse would rewrite. Collapsing first would
  // write a capture and invalidate the cache for a summary compaction then throws away.
  if (overBudget(window)) return false;

  pending = { completed: [...completed] };
  return true;
}

/**
 * Collapse the sections of the items that are done, keeping their raw chunks.
 *
 * Called by the tool batch after it has appended its own chunks, so the window it rewrites
 * holds the whole section — call chunk and result chunks alike. A no-op when nothing asked
 * for a collapse, so a batch without a completing `update_task` costs one null check.
 *
 * @returns {{collapsed: object[], chunks: number}|null} the report, or `null` when there was
 *   nothing to collapse (no request, no window, no session)
 */
export function runItemCollapse() {
  const request = pending;
  // Claimed *before* the window is touched, so a collapse that somehow re-enters (a capture
  // writer that appended a chunk, a nested batch) cannot run the same request twice.
  pending = null;
  if (!request) return null;
  // Re-checked at drain time as well as at request time: a switch turned off between the
  // call and its batch must not collapse against a window the user just asked to leave alone.
  if (!chunkpactionEnabled()) return null;

  const window = getContextWindow();
  if (!window || typeof window.collapseCompleted !== 'function') return null;

  const session = getSession();
  if (!session?.id) return null;

  // The batch's own chunks have just landed, so this is the first moment the window is
  // whole *and* its real size is known. Over budget, the compaction at the next call wins
  // and the collapse is skipped: it is reported rather than silently dropped, because a
  // shrink the user expected and did not get is worth one line.
  if (overBudget(window)) {
    return { skipped: OVER_BUDGET, collapsed: [], chunks: window.chunks?.length ?? 0 };
  }

  const report = window.collapseCompleted({
    completed: request.completed,
    // The window calls this per collapsing run, before it rewrites itself, and the id it
    // answers is the one the summary will name.
    writeCapture: (run) => writeChunkpactionCapture(session.id, {
      item: run.item,
      // The capture is a *second* copy of chunks that also go to the session files, so it
      // is masked on its own: the window the run slices is the live one, and a chunk the
      // tool boundary never saw (the user's message, the reply) would otherwise be
      // persisted here in the clear (utils/secret-mask.js#maskChunks).
      chunks: maskChunks(run.chunks),
    }).entry,
  });

  // The user watches the conversation, and the window just shrank: the collapse is
  // announced like a compaction is, so the shrink is explained rather than mysterious.
  // Announced *after* the rewrite, because only a rewrite that happened is worth a line
  // — a collapse the guards refused shows nothing, which is also the honest report.
  // Presentation only: the line is not a chunk and never reaches the model.
  if (report && report.collapsed.length > 0) notifyCollapse(report);

  return report;
}

/**
 * Drop a request that will never be drained.
 *
 * Only a caller that deliberately ends a batch early needs this; the batch itself always
 * drains, so in the live loop the request is never left behind.
 */
export function clearItemCollapseRequest() {
  pending = null;
}
