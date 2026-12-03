import { TASK_FILE, PLAN_FILE } from '../config/constants.js';
import { readTaskContent, readPlanContent, writeTaskContent, writePlanContent, trackingPaths } from '../utils/tracking-store.js';
import { completeStep, refusal } from '../utils/tracking-step.js';
import { defineTool } from '../utils/tool-schema.js';
import { resetTaskPulse, notifyTrackingUpdate, setCurrentItem } from '../utils/host.js';
import { requestItemCollapse } from '../app/item-collapse-runner.js';
import { parseCheckboxItems, findCheckboxItem, readStatusLine, planProgress } from '../utils/plan-file.js';
import {
  renderTaskFile, renderPlanFile, readTitle, extractNotes, normalizeStatus, trackingTemplate,
} from '../utils/tracking-format.js';

/**
 * `update_task` implements the tracking protocol in one place:
 *
 *   1. read the item list (the `- [ ]` / `- [x]` entries of the session's `task.md`),
 *   2. mark exactly one item done (or advance its `status:` line),
 *   3. append new items when the conversation agrees on more work (`add`),
 *   4. report the next item in line,
 *   5. reset the plan for that next item, and
 *   6. tick one plan *step* as soon as it is verified (`step`).
 *
 * It is deliberately deterministic: the model supplies the text, the tool does the
 * bookkeeping and refuses ambiguous matches (0 or >1 entries). Every write is
 * **re-rendered** through `utils/tracking-format.js`, so the files on disk are always
 * the canonical document — title, `status:` line, one section of entries — no matter
 * what the model or a human left there. Which folder those files live in is
 * `utils/tracking-store.js`'s decision: one pair per session.
 *
 * The pure text machinery is elsewhere, so the whole protocol is unit tested on plain
 * strings: `utils/plan-file.js` (parsing, strict selection), `utils/tracking-format.js`
 * (the canonical shape) and `utils/tracking-step.js` (the `step` action).
 */

/** The items of `task.md`: its checkbox entries. */
export function parseTaskItems(content) {
  return parseCheckboxItems(content);
}

/** Read the `status:` line, if present. */
export function readTaskStatus(content) {
  return readStatusLine(content);
}

/**
 * Find the checkbox item matching `query` (by 1-based item index or substring).
 * @returns {{item: object|null, error: string|null, code: string|null}}
 */
export function findTaskItem(items, { index, query }) {
  return findCheckboxItem(items, { index, query, label: 'task item', queryParam: 'item', code: 'ITEM_NOT_FOUND' });
}

/** Tick or untick one item line in place, preserving its marker. */
export function markItemDone(content, item, done = true) {
  const entries = parseCheckboxItems(content).map((entry) => ({
    text: entry.text,
    done: entry.line === item.line ? done : entry.done,
  }));
  return renderTaskFile({
    title: readTitle(content) || undefined,
    status: normalizeStatus(readStatusLine(content) ?? 'pending'),
    items: entries,
    notes: extractNotes(content),
  });
}

/**
 * The new items an `add` call names, in order.
 *
 * A call may name them as a list (`items`) or as one (`item`), so a model with a single
 * thing to add does not have to wrap it in an array. An entry is a string or a `{text}`
 * object, and the whitespace is flattened exactly the way the renderer flattens it, so a
 * blank entry is recognised here rather than silently dropped at write time — a call that
 * adds nothing must be a refusal, never a no-op that reports success.
 *
 * @param {{items?: unknown, item?: unknown}} args
 * @returns {{items: string[], error: string|null}}
 */
export function parseNewItems(args = {}) {
  const raw = Array.isArray(args.items)
    ? args.items
    : (args.item === undefined || args.item === null ? [] : [args.item]);
  const items = raw
    .map((entry) => String(typeof entry === 'string' ? entry : entry?.text ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (items.length === 0) {
    return { items: [], error: 'Name the item(s) to add with "items" (an array of strings) or "item".' };
  }
  return { items, error: null };
}

/** Next not-done item after the given one (by line order). */
export function nextPendingItem(items, afterItem) {
  const candidates = afterItem
    ? items.filter((item) => item.line > afterItem.line && !item.done)
    : items.filter((item) => !item.done);
  return candidates[0] || null;
}

/** The canonical plan body, for callers that only know this tool. */
export function renderPlan(parts = {}) {
  return renderPlanFile(parts);
}

const { definition, execute } = defineTool({
  name: 'update_task',
  description:
    `Mark one item of the session's ${TASK_FILE} as done (or update its "status:" line), append new items to it ("add"), tick one verified step of ${PLAN_FILE}, report the next pending item, and reset ${PLAN_FILE} with the steps for that item. This is the task-tracking loop. Both files are written in one canonical shape, which is what every write re-renders — a malformed draft is normalised, never kept — and this tool is the only thing that writes them; every reply names the exact taskFile/planFile paths.\n\n${TASK_FILE}:\n\n${trackingTemplate('task')}\n\n${PLAN_FILE}, titled with the item the plan is for:\n\n${trackingTemplate('plan')}\n\nNever author either file with write_file (the draft is normalised) or patch_file (refused as tool-owned): this tool owns them.`,
  parameters: {
    properties: {
      action: {
        type: 'string',
          enum: ['add', 'complete', 'start', 'step', 'status', 'list'],
          description:
            'complete = mark an item done and start the next one; add = append new items to the checklist without touching the plan or the item in flight; start = reset the plan for an item; step = tick one verified step of the current plan; status = only update the status line; list = report progress and the format check without editing.'
      },
        items: {
          type: 'array',
          items: { type: 'string' },
          description: `Items to append to ${TASK_FILE} with action "add", in order. Each becomes one unchecked entry; the plan and the item in flight are left alone.`
        },
        item: {
          type: 'string',
          description: 'Substring of the task text to act on (must match exactly one item). With action "add", a single item to append.'
        },
      index: {
        type: 'integer',
        description: '1-based index of the checkbox item to act on (alternative to "item").'
      },
      step: {
        type: 'string',
        description: `Substring of a step in ${PLAN_FILE} to tick with action "step" (must match exactly one step).`
      },
      stepIndex: {
        type: 'integer',
        description: `1-based index of the step in ${PLAN_FILE} to tick with action "step" (alternative to "step").`
      },
      status: {
        type: 'string',
          description: 'New value for the "status:" line: "pending", "done", "failed", or "in progress: <item>".'
      },
      steps: {
        type: 'array',
        items: { type: 'string' },
        description: `Steps to write into ${PLAN_FILE} for the current/next item.`
      },
      notes: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional extra notes appended to the plan.'
      }
    },
    required: ['action']
  },
  async execute(args) {
    const action = args.action;
      if (!['add', 'complete', 'start', 'step', 'status', 'list'].includes(action)) {
        return refusal('INVALID_ACTION', `Unknown action ${JSON.stringify(action)}. Use add, complete, start, step, status or list.`);
      }

    // One rule decides where the checklist comes from (utils/tracking-store.js).
    const taskContent = readTaskContent();
    if (taskContent === null || taskContent === undefined) {
      return refusal('TASK_FILE_NOT_FOUND', `There is no ${TASK_FILE} for this session.`);
    }

    const items = parseTaskItems(taskContent);
    const currentStatus = readTaskStatus(taskContent);
    const progress = {
      total: items.length,
      done: items.filter((item) => item.done).length,
      pending: items.filter((item) => !item.done).length
    };

    if (action === 'list') {
      const planContent = readPlanContent();
      const paths = trackingPaths();
      return JSON.stringify({
        status: 'ok',
        action,
        taskFile: paths.task,
        planFile: paths.plan,
        taskStatus: currentStatus,
        progress,
        planProgress: planContent === null ? null : planProgress(planContent),
        items: items.map((item, i) => ({ index: i + 1, done: item.done, text: item.text })),
        next: nextPendingItem(items)?.text || null
      });
    }

      // `step` only ever touches the plan, so it is its own module.
      if (action === 'step') {
        return await completeStep(args, { taskStatus: currentStatus, progress, paths: trackingPaths() });
      }

      // `add` grows the checklist. It is the one action that names no existing item, so it
      // never goes through selection, and it deliberately touches `task.md` alone: the plan
      // belongs to the item in flight (`docs/agent/task-tracking`), and an append is not a
      // new item taking over — `start` is what opens one. The status line and the notes are
      // carried through unchanged, like every other re-render.
      if (action === 'add') {
        const { items: added, error } = parseNewItems(args);
        if (error) {
          return refusal('NOTHING_TO_ADD', error, {
            items: items.map((item, i) => ({ index: i + 1, done: item.done, text: item.text }))
          });
        }

        const appended = [...items.map((item) => ({ text: item.text, done: item.done })), ...added.map((text) => ({ text, done: false }))];
        const taskWrite = writeTaskContent(renderTaskFile({
          title: readTitle(taskContent) || undefined,
          status: currentStatus || 'pending',
          items: appended,
          notes: extractNotes(taskContent),
        }));

        // The checklist a session is working through just changed, so the user is told in
        // the transcript like every other milestone (app/tracking-notice.js). Presentation
        // only: the line is not a chunk, and with no front end it is a no-op.
        const trackingLines = notifyTrackingUpdate({
          action,
          added,
          progress: { total: appended.length, done: appended.filter((item) => item.done).length },
        });

        return JSON.stringify({
          status: 'success',
          action,
          taskFile: taskWrite?.path ?? trackingPaths().task,
          planFile: trackingPaths().plan,
          added,
          next: nextPendingItem(appended)?.text || null,
          taskStatus: currentStatus || 'pending',
          progress: {
            total: appended.length,
            done: appended.filter((item) => item.done).length,
            pending: appended.filter((item) => !item.done).length
          },
          taskWritten: Boolean(taskWrite),
          // An append moves no item on, so it leaves the plan and the item in flight alone.
          planWritten: false,
          pulseReset: false,
          collapseRequested: false,
          itemInFlight: null,
          attributionSet: false,
          trackingLines,
          message: `Added ${added.length} item${added.length === 1 ? '' : 's'}: ${added.join('; ')}.`
        });
      }

    const selection = action === 'status'
      ? { item: null, error: null }
      : findTaskItem(items, { index: args.index, query: args.item });
    if (selection.error) {
      return refusal('ITEM_NOT_FOUND', selection.error, {
        items: items.map((item, i) => ({ index: i + 1, done: item.done, text: item.text }))
      });
    }

    let completed = null;
    let nextItem = null;
    let done = items.map((item) => ({ text: item.text, done: item.done, line: item.line }));

    if (action === 'complete') {
      completed = selection.item;
      if (completed.done) {
        return JSON.stringify({ status: 'skipped', code: 'ALREADY_DONE', message: `Item ${JSON.stringify(completed.text)} is already marked done.`, progress });
      }
      done = done.map((entry) => (entry.text === completed.text ? { ...entry, done: true } : entry));
      nextItem = nextPendingItem(done, completed);
    } else {
      nextItem = selection.item || nextPendingItem(items);
    }

    const newStatus = action === 'complete'
      ? (nextItem ? `in progress: ${nextItem.text}` : 'done')
      : (typeof args.status === 'string' && args.status.trim() !== '' ? args.status.trim() : currentStatus);

    // The checklist is re-rendered, never patched: the title and the human notes of
    // the file survive, and everything else is the canonical document.
    const taskWrite = writeTaskContent(renderTaskFile({
      title: readTitle(taskContent) || undefined,
      status: newStatus || 'pending',
      items: done,
      notes: extractNotes(taskContent),
    }));

    // The plan belongs to the item in flight, so only the two actions that move that item
    // on rewrite it. `status` is a metadata edit of the checklist alone
    // (docs/agent/task-tracking): rewriting the plan there reset a plan the item still
    // needed and wiped the notes the contract says survive every rewrite.
    const planTarget = nextItem || completed;
    const writesPlan = action === 'complete' || action === 'start';
    // The plan's `## Notes` are **kept and added to**, never replaced: a human remark is the
    // one part of either file the harness does not own, and dropping it on a reset lost the
    // note exactly when the next item began (docs/agent/task-tracking). `args.notes` is
    // documented as *extra* notes, so it appends to what the plan already carries.
    const planWrite = writesPlan
      ? writePlanContent(renderPlanFile({
          item: planTarget,
          // The plan's status is about **the plan**: `in progress` while its steps remain,
          // `done` once they are all ticked (`utils/tracking-step.js` maintains the same
          // line). It never carries `in progress: <item>` — the title already names the item
          // and `task.md` already carries its state, so repeating it here is a layer up and
          // says nothing about the plan (docs/agent/task-tracking).
          status: 'in progress',
          steps: Array.isArray(args.steps) ? args.steps : [],
          notes: [...extractNotes(readPlanContent()), ...(Array.isArray(args.notes) ? args.notes : [])]
        }))
      : null;

    // A completed item is one of the two moments the model-call pulse starts again
    // from 0 (docs/context/call-pulse): the counter follows the work, not the
    // process. `status` is a metadata edit and `step` ticks a step of the item still
    // in flight, so neither of them resets anything.
    const pulseReset = action === 'complete' ? resetTaskPulse('item-completed') : false;

    // The section of the item just finished is collapsed into one deterministic chunk,
    // and its raw chunks are kept in the session's chunkpaction captures so the summary
    // can name them (docs/context/item-collapse, docs/context/chunkpaction). Only
    // `complete` triggers it: `start` opens an item, `step` ticks one still in flight,
    // and `status` is a metadata edit — none of them finishes a section. With no window
    // or no session registered (a bare tool call) the runner is a no-op.
    //
    // The collapse is only *asked for* here and runs in the batch that carries this call
    // (app/tool-batch.js). This call is half of what the batch appends: the assistant chunk
    // with the `tool_calls` is already in the window, its `tool` result is not yet, so
    // collapsing now would rewrite a section that is still missing its result — and the run
    // the rule would see ends on a tool call whose result sits outside it, which is exactly
    // what it must refuse. Only `complete` asks: `start` opens an item, `step` ticks one
    // still in flight, and `status` is a metadata edit, so none of them finishes a section.
    // With no window or no session registered (a bare tool call) the request is refused.
    const collapseRequested = action === 'complete'
      ? requestItemCollapse(done.filter((item) => item.done).map((item) => item.text))
      : false;

    // The user watches the conversation, not the two files, so a milestone the tool just
    // wrote is announced in the transcript as a `[Tracking]` row (app/tracking-notice.js),
    // in the palette's own bright-green + bold. Presentation only: the line is not a
    // chunk, so it never reaches the model or a session file, and with no front end
    // registered (a bare tool call) the report is a no-op.
    const trackingLines = notifyTrackingUpdate({
      action,
      completed: completed ? completed.text : null,
      next: nextItem ? nextItem.text : null,
      status: newStatus || currentStatus,
      progress: { total: items.length, done: done.filter((item) => item.done).length },
      planTarget: planTarget ? planTarget.text : null,
      planSteps: Array.isArray(args.steps) ? args.steps.length : 0,
    });

    // Chunks are attributed to the item that was open when they entered the window
    // (utils/item-collapse.js), and this is the one place that knows which item that is:
    // `complete` moves to the next one, `start` opens the named one. `step`, `status`
    // and `list` leave the item in flight alone, because none of them changes it.
    const itemInFlight = (action === 'complete' || action === 'start')
      ? (nextItem ? nextItem.text : null)
      : null;
    const attributionSet = (action === 'complete' || action === 'start')
      ? setCurrentItem(itemInFlight)
      : false;

    return JSON.stringify({
      status: 'success',
      action,
      taskFile: taskWrite?.path ?? trackingPaths().task,
      planFile: planWrite?.path ?? trackingPaths().plan,
      completed: completed ? completed.text : null,
      next: nextItem ? nextItem.text : null,
      taskStatus: newStatus || currentStatus,
      progress: {
        total: items.length,
        done: done.filter((item) => item.done).length,
        pending: done.filter((item) => !item.done).length
      },
      taskWritten: Boolean(taskWrite),
      planWritten: Boolean(planWrite),
      // True when this call put the live model-call pulse back to 0.
      pulseReset,
      // True when this call asked for the finished item's section to be collapsed. The
      // rewrite runs in the batch that carries the call (app/item-collapse-runner.js),
      // once every chunk of the section is in the window, so the capture ids come back
      // through the collapse report rather than this reply.
      collapseRequested,
      // The item the next chunk will be attributed to, and whether a live window took
      // it. `null` means the checklist is finished, so nothing more belongs to an item.
      itemInFlight,
      attributionSet,
      // The `[Tracking]` rows the transcript showed, so the user (and the tests) can see
      // exactly what was announced. Empty when no front end is registered.
      trackingLines,
      message: completed
        ? `Marked done: ${completed.text}. Next: ${nextItem ? nextItem.text : 'none'}.`
        : `Plan reset for: ${planTarget ? planTarget.text : 'harness work'}.`
    });
  }
});

export { definition, execute };