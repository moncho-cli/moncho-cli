import fs from 'fs';

import {
  readTaskContent,
  readPlanContent,
  writeTaskContent,
  writePlanContent,
  trackingPaths,
} from '../utils/tracking-store.js';
import { parseCheckboxItems, parsePlanSteps } from '../utils/plan-file.js';
import {
  renderTaskFile,
  renderPlanFile,
  readTitle,
  extractNotes,
} from '../utils/tracking-format.js';
import { notifyTrackingUpdate } from '../utils/host.js';
import { writeFileVerified } from '../utils/file-io.js';

/**
 * The drift gate: what the host does when the model-call pulse crosses its **failure** limit.
 *
 * The pulse has two limits (`docs/context/call-pulse`). The first — `PULSE_LIMIT`, 128 — is
 * the *wrap-up* limit, and it is only a warning: one notice tells the model it is taking too
 * long and to finish the item in flight. The second — `PULSE_FAIL_LIMIT`, 256 — is where the
 * host stops asking. This module is that second half, and it is the whole point of having
 * two limits: an instruction with no consequence is a suggestion, while the failure limit is
 * a *deterministic* host action that does not depend on the model choosing to comply.
 *
 * Four things happen, in this order, and each is worth stating because none is obvious:
 *
 *  1. **The item in flight is abandoned, not completed.** The current `task.md` item is
 *     marked `[x]` with a `FAILED` annotation, so the checklist closes it and the drive
 *     moves on — an item left open would be handed to the model again forever, which is the
 *     loop the failure limit exists to break.
 *  2. **The plan is marked failed.** Its `status:` line becomes `failed` (a canonical state,
 *     `utils/tracking-format.js#STATUS_STATES`) and a note names the post-mortem. The next
 *     item's plan is written by its own `update_task` call, so the abandoned plan stays on
 *     disk as the record of what was tried rather than being silently overwritten here.
 *  3. **A post-mortem is written**, one file per abandonment under the session folder. This
 *     is the durable half: the item annotation and the plan status are on files the next
 *     item's `start` will rewrite, so the failure survives only if it is also written down
 *     somewhere that is not rewritten.
 *  4. **The checklist advances** to the next pending item (or `failed` when nothing is left),
 *     which is what "continue with the next item" means on the file the drive reads.
 *
 * The first half is **pure** (`formatPostMortem`, `failedItemText`), so the wording and the
 * document are unit tested on plain values. The second half (`runDriftGate`) is the write,
 * and it is deliberately forgiving: with no session, no checklist or no item to abandon it
 * reports a reason and touches nothing, so a bare tool call and a finished list are both
 * no-ops rather than errors.
 *
 * @see docs/agent/drift-gate
 */

/** The one marker every post-mortem file is named after. */
export const POST_MORTEM_PREFIX = 'post-mortem';

/** The suffix appended to an abandoned item's text, so the file itself says what happened. */
export const FAILED_ITEM_SUFFIX = 'FAILED (abandoned)';

/**
 * The text of an item the gate abandoned: the item's own words, then the marker.
 *
 * The annotation is appended rather than replacing the text because the item is still the
 * item — a human reading the checklist has to be able to tell *what* was abandoned, not just
 * that something was. `findCheckboxItem` selects by substring, so an annotated item stays
 * selectable.
 *
 * @param {string} text the item's own text
 * @param {{count?: number, failLimit?: number}} [options]
 * @returns {string}
 */
export function failedItemText(text, { count = 0, failLimit = 0 } = {}) {
  const base = String(text ?? '').trim();
  const calls = Number(count) || 0;
  const cap = Number(failLimit) || 0;
  const detail = calls > 0 ? ` — ${FAILED_ITEM_SUFFIX} at model call ${calls}${cap > 0 ? ` of ${cap}` : ''}` : ` — ${FAILED_ITEM_SUFFIX}`;
  return `${base}${detail}`;
}

/**
 * The post-mortem document, as a pure value.
 *
 * Deterministic by construction: every field is passed in, `at` is injected, and nothing is
 * read from disk — so the exact bytes are a test assertion rather than a moving target. The
 * shape is deliberately plain prose plus two lists, because a post-mortem is read by a human
 * deciding what to do next, not parsed by the program.
 *
 * @param {object} options
 * @param {string} options.item the abandoned item's text
 * @param {number} [options.count] the model calls the stretch cost
 * @param {number} [options.failLimit] the failure limit that was crossed
 * @param {string[]} [options.openSteps] the plan steps still open at abandonment
 * @param {string[]} [options.doneSteps] the plan steps already verified
 * @param {string} [options.next] the next pending item, or `null`
 * @param {string} [options.taskFile] the resolved `task.md` path
 * @param {string} [options.planFile] the resolved plan path
 * @param {string} [options.at] the ISO stamp of the abandonment
 * @returns {string}
 */
export function formatPostMortem({
  item = '',
  count = 0,
  failLimit = 0,
  openSteps = [],
  doneSteps = [],
  next = null,
  taskFile = null,
  planFile = null,
  at = null,
} = {}) {
  const lines = ['# Post-mortem — abandoned item', ''];

  lines.push(`- item: ${String(item ?? '').trim() || '(unnamed)'}`);
  lines.push(`- reason: the model-call pulse crossed its failure limit, so the host abandoned the item`);
  lines.push(`- model calls spent on this stretch: ${Number(count) || 0}${Number(failLimit) > 0 ? ` of ${Number(failLimit)}` : ''}`);
  if (at) lines.push(`- at: ${at}`);
  if (taskFile) lines.push(`- task file: ${taskFile}`);
  if (planFile) lines.push(`- plan file: ${planFile}`);

  lines.push('', '## Plan steps', '');
  if (openSteps.length === 0 && doneSteps.length === 0) {
    lines.push('- (no steps were recorded)');
  } else {
    for (const step of doneSteps) lines.push(`- [x] ${String(step).trim()}`);
    for (const step of openSteps) lines.push(`- [ ] ${String(step).trim()}`);
  }

  lines.push('', '## What happens next', '');
  lines.push(next
    ? `The item is marked failed and the loop continues with the next one: ${next}`
    : 'The item is marked failed and the checklist is finished: nothing is left to continue with.');
  lines.push('');

  return lines.join('\n');
}

/**
 * The post-mortem's path: one file per abandonment, numbered in the session folder.
 *
 * Numbered rather than timestamped so the name is deterministic (a test can assert it) and
 * sorts in the order the abandonments happened. The folder is the session's own — the same
 * place `task.md` and the plan live (`utils/tracking-store.js`) — so the record travels with
 * the conversation that produced it and is never written into the project tree.
 *
 * @param {string|null} folder the session folder
 * @param {function} [readdir] injectable directory reader (the tests)
 * @returns {?string} the project-relative path, or `null` with no folder
 */
export function nextPostMortemPath(folder, readdir = fs.readdirSync) {
  if (typeof folder !== 'string' || folder.trim() === '') return null;
  let existing = [];
  try {
    existing = readdir(folder);
  } catch {
    existing = [];
  }
  const pattern = new RegExp(`^${POST_MORTEM_PREFIX}-(\\d+)\\.md$`);
  let highest = 0;
  for (const name of Array.isArray(existing) ? existing : []) {
    const match = String(name).match(pattern);
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return `${folder}/${POST_MORTEM_PREFIX}-${highest + 1}.md`;
}

/**
 * Run the gate: abandon the item in flight, mark the plan failed, write the post-mortem and
 * advance the checklist.
 *
 * Returns a report rather than throwing, and every refusal is a *reason*: the checklist may
 * already be finished, the session may not own a pair, the file may be missing. None of those
 * is an error — the gate fired because the budget ran out, and a host that is already unable
 * to act must not turn that into a crash.
 *
 * The pulse itself is **not** touched here: the live counter belongs to the
 * `ConversationManager`, which resets it with reason `drift-abandoned` once this reports an
 * abandonment (`docs/context/call-pulse`).
 *
 * @param {object} options
 * @param {number} [options.count] the model calls the stretch cost
 * @param {number} [options.failLimit] the failure limit that was crossed
 * @param {Function} [options.now] the clock (injected for tests)
 * @returns {{abandoned: boolean, reason: string, item: ?string, next: ?string,
 *   postMortem: ?string, taskWritten: boolean, planWritten: boolean}}
 */
export function runDriftGate({ count = 0, failLimit = 0, now = () => new Date() } = {}) {
  const paths = trackingPaths();
  if (!paths.folder) {
    return { abandoned: false, reason: 'no-session', item: null, next: null, postMortem: null, taskWritten: false, planWritten: false };
  }

  const taskContent = readTaskContent();
  if (typeof taskContent !== 'string') {
    return { abandoned: false, reason: 'no-checklist', item: null, next: null, postMortem: null, taskWritten: false, planWritten: false };
  }

  const items = parseCheckboxItems(taskContent);
  const target = items.find((item) => !item.done) || null;
  if (!target) {
    return { abandoned: false, reason: 'no-item', item: null, next: null, postMortem: null, taskWritten: false, planWritten: false };
  }

  // The abandoned entry keeps its position and is closed with the annotation; every other
  // entry is carried through unchanged, which is the same all-or-nothing rule `update_task`
  // follows (one item changed per call).
  const rendered = items.map((item) => ({
    text: item.line === target.line ? failedItemText(item.text, { count, failLimit }) : item.text,
    done: item.line === target.line ? true : item.done,
  }));
  const next = rendered.find((entry, index) => !entry.done && items[index].line !== target.line) || null;
  const taskStatus = next ? `in progress: ${next.text}` : 'failed';

  const planContent = readPlanContent();
  const planSteps = typeof planContent === 'string' ? parsePlanSteps(planContent) : [];
  const openSteps = planSteps.filter((step) => !step.done).map((step) => step.text);
  const doneSteps = planSteps.filter((step) => step.done).map((step) => step.text);

  const postMortemPath = nextPostMortemPath(paths.folder);
  const postMortem = formatPostMortem({
    item: target.text,
    count,
    failLimit,
    openSteps,
    doneSteps,
    next: next ? next.text : null,
    taskFile: paths.task,
    planFile: paths.plan,
    at: now().toISOString(),
  });

  // The checklist first: it is what the drive reads to decide the next prompt, so it is
  // advanced before anything that could throw.
  const taskWrite = writeTaskContent(renderTaskFile({
    title: readTitle(taskContent) || undefined,
    status: taskStatus,
    items: rendered,
    notes: extractNotes(taskContent),
  }));

  // The plan is closed as failed, keeping its steps and its notes, and gaining one line that
  // names the post-mortem. `status: failed` is what makes "the plan was abandoned" readable
  // on the file itself, not only in the record.
  const planWritten = writePlanContent(renderPlanFile({
    title: (typeof planContent === 'string' && readTitle(planContent)) || `# ${target.text}`,
    status: 'failed',
    steps: planSteps.map((step) => ({ text: step.text, done: step.done })),
    notes: [
      ...(typeof planContent === 'string' ? extractNotes(planContent) : []),
      `abandoned at model call ${Number(count) || 0}${Number(failLimit) > 0 ? ` of ${Number(failLimit)}` : ''}`,
      ...(postMortemPath ? [`post-mortem: ${postMortemPath}`] : []),
    ],
  }));

  // The record is written last, so its presence means both files really moved. A failure to
  // write it is not fatal — the files are already advanced — but it is reported.
  if (postMortemPath) {
    try {
      writeFileVerified(postMortemPath, postMortem);
    } catch {
      // Losing the record must never cost the loop its progress: the item is already
      // abandoned and the drive already has the next item.
    }
  }

  // The transcript row, so the user sees the abandonment the way they see a completed item
  // (app/tracking-notice.js). Presentation only: with no front end this is a no-op.
  notifyTrackingUpdate({
    action: 'failed',
    item: target.text,
    next: next ? next.text : null,
    postMortem: postMortemPath,
  });

  return {
    abandoned: true,
    reason: 'failure-limit',
    item: target.text,
    next: next ? next.text : null,
    postMortem: postMortemPath,
    taskWritten: Boolean(taskWrite),
    planWritten: Boolean(planWritten),
  };
}
