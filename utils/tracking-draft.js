import { TASK_FILE, PLAN_FILE } from '../config/constants.js';
import { applyEditsToText, EditError } from './edit_lib.js';
import {
  readTaskContent, readPlanContent, writeTaskContent, writePlanContent, trackingPaths,
} from './tracking-store.js';
import { canonicalizeTrackingFile, validateTrackingFile } from './tracking-format.js';

/**
 * The two design-mode writers' shared half (`docs/interface/modes`).
 *
 * A `design` session authors exactly two documents — the checklist and the plan of its own
 * conversation — and it used to do it through the generic `write_file` / `edit_file`, whose
 * *path* the mode policy then had to police. That is the wrong shape: a policy that reads a
 * path and compares it against a pattern is a rule the model can be asked to respect, while
 * a tool that **takes no path at all** is one it cannot violate. So `design` is offered two
 * writers that name only *which* of the pair they touch:
 *
 *  - `write_plan_md` authors one of the two documents from a draft;
 *  - `edit_plan_md` changes one by literal search/replace.
 *
 * Neither can reach anything else, because the path is not an argument — it comes from
 * `utils/tracking-store.js#trackingPaths()`, the single place that decides where the pair of
 * the current session lives. That is the whole reason this module exists: the *scope* is a
 * property of the tool rather than a check the tool performs, so it cannot be talked around.
 *
 * Both entry points end the same way — **canonicalise, then write through the store** — so a
 * design session can never leave a malformed document behind, and the session file and the
 * record snapshot stay in step exactly as they do for `update_task` (`docs/agent/task-tracking`).
 *
 * A refusal is a structured value, never a thrown error, so a failed call cannot touch a file.
 * Pure in the parts that matter: the kind and the canonical bytes are values in, values out.
 */

/** The two kinds of tracking document, in the vocabulary a caller uses. */
export const TRACKING_KINDS = Object.freeze({ task: TASK_FILE, plan: PLAN_FILE });

/** The kind a call means when it names none: the plan, which is what design is for. */
export const DEFAULT_TRACKING_KIND = 'plan';

/**
 * Which of the two documents a call means.
 *
 * A caller may name the kind (`task`, `plan`) or the file itself (`task.md`,
 * `implementation_plan.md`), because both are how a person refers to them; anything else
 * answers `null`, which the tools turn into `INVALID_FILE`. Nothing is guessed: a typo
 * must not silently author the wrong document.
 *
 * @param {string} [value] the `file` argument of the call
 * @returns {'task'|'plan'|null}
 */
export function normalizeTrackingKind(value = DEFAULT_TRACKING_KIND) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw === '') return DEFAULT_TRACKING_KIND;
  if (raw === 'task' || raw === TASK_FILE.toLowerCase()) return 'task';
  if (raw === 'plan' || raw === PLAN_FILE.toLowerCase()) return 'plan';
  return null;
}

/** The refusal the two tools answer with, in the shape every tool result uses. */
export function refusal(code, message, extra = {}) {
  return JSON.stringify({ status: 'error', code, message, ...extra });
}

/**
 * The refusal for a `file` argument that names neither document.
 * @param {string} value what the call supplied
 */
export function invalidFileRefusal(value) {
  return refusal(
    'INVALID_FILE',
    `${JSON.stringify(value ?? null)} does not name one of the two documents this tool writes.`,
    {
      guidance: `Pass "file": "task" or "file": "plan" (${TASK_FILE} and ${PLAN_FILE}).`,
      files: { task: TASK_FILE, plan: PLAN_FILE },
    },
  );
}

/** The refusal for a call with no session to own the pair. */function noSessionRefusal(kind) {
  return refusal(
    'NO_SESSION',
    `There is no session to own ${TRACKING_KINDS[kind]}: the tracking pair lives in `
      + 'agent/sessions/<id>/, never at the project root.',
  );
}

/** Read the document of one kind, or `null` when the session has none. */
export function readTrackingDraft(kind) {
  return kind === 'plan' ? readPlanContent() : readTaskContent();
}

/**
 * The items of a document, as `{done, text}`. A document that is absent or blank has none.
 */
function itemsOf(kind, text) {
  if (typeof text !== 'string' || text.trim() === '') return [];
  return validateTrackingFile(text, { kind }).items || [];
}

/**
 * The items a draft would **cross out** — present as done afterwards, not done before.
 *
 * This is the invariant that makes "a design session authors, Work crosses out" real rather
 * than decorative. Refusing `update_task` action `complete` in design is not enough on its
 * own: a design session also owns `write_plan_md`, and the canonical renderer writes `- [x]`
 * for an item marked done, so a draft carrying `- [x]` would land the very outcome the
 * refusal exists to prevent (`agent/utils/probe-design-crossexec.mjs` proves it did).
 *
 * The comparison is a **transition**, not a state: an item that is done on both sides was
 * already crossed out by whoever did the work, and re-authoring the document is not a new
 * completion. Only not-done -> done counts.
 *
 * @param {'task'|'plan'} kind
 * @param {string|null} before the document as stored
 * @param {string} after the document as it would be written
 * @returns {string[]} the texts that would be crossed out
 */
export function itemsCrossedOut(kind, before, after) {
  const doneBefore = new Set(itemsOf(kind, before).filter((item) => item.done).map((item) => item.text));
  return itemsOf(kind, after)
    .filter((item) => item.done && !doneBefore.has(item.text))
    .map((item) => item.text);
}

/**
 * The finished items a write would **erase** — done before, absent afterwards.
 *
 * The other half of the same invariant. Crossing an item out is refused because it writes
 * the record of work done; *deleting* a finished item destroys that record, which is the
 * same act with less trace. A design session authors the backlog, so it may prune what was
 * never done — an unchecked item is a plan, not a record — but the record itself is Work's.
 *
 * **Why this is a set and not a count.** "The number of `[x]` never drops" is the obvious
 * rule and it is wrong in all three directions (`agent/utils/probe-count-rule.mjs`):
 *
 *   - the parser accepts `[X]` as well as `[x]` (`utils/plan-file.js#CHECKBOX_PATTERN`), so
 *     deleting `- [X] finished` leaves the count untouched — an erasure the count misses;
 *   - the count matches the *substring* anywhere, so deleting the unchecked item
 *     `- [ ] fix the [x] renderer` drops it — a prune the count refuses;
 *   - deleting one finished item and adding another keeps the count while swapping the
 *     record — an erasure the count allows.
 *
 * A count is a proxy for the set, and it is a proxy for the *text* rather than for the
 * parsed state, which is why it fails on syntax the parser normalises. Comparing the done
 * items by text asks the question directly: is any finished item gone?
 *
 * @param {'task'|'plan'} kind
 * @param {string|null} before the document as stored
 * @param {string} after the document as it would be written
 * @returns {string[]} the texts of the finished items that would be erased
 */
export function itemsErased(kind, before, after) {
  const surviving = new Set(itemsOf(kind, after).map((item) => item.text));
  return itemsOf(kind, before)
    .filter((item) => item.done && !surviving.has(item.text))
    .map((item) => item.text);
}

/**
 * Everything wrong with a write, as one list of refusals — `null` when the write is fine.
 *
 * Both halves of "design authors, Work records" are checked in one place so neither writer
 * can apply one rule and forget the other.
 */
function authoringRefusal(kind, before, after) {
  const crossed = itemsCrossedOut(kind, before, after);
  if (crossed.length > 0) return crossOutRefusal(kind, crossed);
  const erased = itemsErased(kind, before, after);
  if (erased.length > 0) return eraseRefusal(kind, erased);
  return null;
}

/** The refusal for a draft that would cross an item out. */
function crossOutRefusal(kind, items) {
  return refusal(
    'AUTHORING_CANNOT_COMPLETE',
    `Authoring ${TRACKING_KINDS[kind]} never crosses an item out, and ${items.map((text) => JSON.stringify(text)).join(', ')} would be marked done.`,
    {
      guidance: 'Leave the item unchecked. Crossing an item out is the record of work done, so it belongs to the tool that does the work: `update_task` action "complete".',
      items,
    },
  );
}
/** The refusal for a draft that would erase a finished item. */
function eraseRefusal(kind, items) {
  return refusal(
    'AUTHORING_CANNOT_ERASE',
    `Authoring ${TRACKING_KINDS[kind]} never erases a finished item, and ${items.map((text) => JSON.stringify(text)).join(', ')} would be removed.`,
    {
      guidance: 'An unchecked item may be pruned — that is authoring the backlog. A finished item is the record of work done, so it stays: leave it in the document.',
      items,
    },
  );
}

/** Write the document of one kind, through the store that owns the location. */
function writeTrackingDraft(kind, content) {
  return kind === 'plan' ? writePlanContent(content) : writeTaskContent(content);
}

/**
 * Author one of the session's two documents from a draft.
 *
 * Whatever the caller supplies is **re-rendered** into the canonical document
 * (`utils/tracking-format.js`), so a hand-written list, a bare set of checkboxes and an
 * already-canonical file all land in the same shape: a design session cannot produce a
 * malformed checklist, only a draft that is normalised.
 *
 * @param {{kind: 'task'|'plan', content: string}} input
 * @returns {string} the JSON tool result
 */
export function authorTrackingDraft({ kind, content }) {
  if (typeof content !== 'string') {
    return refusal('INVALID_CONTENT', 'The "content" argument must be a string.', {
      guidance: 'Pass the document you want to store as a string.',
    });
  }

  const paths = trackingPaths();
  if (!paths[kind]) return noSessionRefusal(kind);

  const canonical = canonicalizeTrackingFile(kind, content);
  const refused = authoringRefusal(kind, readTrackingDraft(kind), canonical);
  if (refused) return refused;
  const written = writeTrackingDraft(kind, canonical);
  const report = validateTrackingFile(canonical, { kind });

  return JSON.stringify({
    status: 'success',
    file: kind,
    path: written.path,
    bytes: written.bytes,
    created: written.created,
    verified: true,
    canonicalised: true,
    valid: report.ok,
    ...(report.ok ? {} : { problems: report.problems }),
    items: report.items.map((item) => ({ done: item.done, text: item.text })),
    message: `Wrote the ${kind} document (${TRACKING_KINDS[kind]}) at ${written.path}, re-rendered in its canonical shape.`,
  });
}

/**
 * Change one of the session's two documents by literal search/replace.
 *
 * The edits are applied by the same engine `edit_file` uses (`utils/edit_lib.js`), so a
 * missing, ambiguous or no-op search answers with the identical codes and diagnostics —
 * including the file's own bytes around a miss, so the next call is built from what is
 * really there. The difference is what happens next: the result is **re-canonicalised**
 * before it is written, so a region edit can never leave the document in a dialect the
 * harness would have to repair later.
 *
 * @param {{kind: 'task'|'plan', edits: object[]}} input
 * @returns {string} the JSON tool result
 */
export function editTrackingDraft({ kind, edits }) {
  const paths = trackingPaths();
  if (!paths[kind]) return noSessionRefusal(kind);

  const original = readTrackingDraft(kind);
  if (original === null) {
    return refusal(
      'FILE_NOT_FOUND',
      `There is no ${TRACKING_KINDS[kind]} for this session to edit yet.`,
      { guidance: `Author it first with the write tool (file: ${JSON.stringify(kind)}).` },
    );
  }

  let applied;
  try {
    applied = applyEditsToText(original, edits);
  } catch (error) {
    if (!(error instanceof EditError)) throw error;
    return JSON.stringify({
      status: 'error',
      code: error.code,
      message: error.message,
      ...(error.details || {}),
      file: kind,
    });
  }

  const canonical = canonicalizeTrackingFile(kind, applied.content);
  const refused = authoringRefusal(kind, original, canonical);
  if (refused) return refused;
  const written = writeTrackingDraft(kind, canonical);
  const replacements = applied.report.reduce((sum, entry) => sum + entry.replacements, 0);

  return JSON.stringify({
    status: 'success',
    file: kind,
    path: written.path,
    bytes: written.bytes,
    editsApplied: applied.report.length,
    replacements,
    verified: true,
    // True when the re-render moved the bytes the edits produced: an edit that broke the
    // document's shape is repaired rather than stored.
    canonicalised: canonical !== applied.content,
    valid: validateTrackingFile(canonical, { kind }).ok,
    edits: applied.report,
    message: `Applied ${applied.report.length} edit(s) making ${replacements} replacement(s) to the ${kind} document at ${written.path}.`,
  });
}
