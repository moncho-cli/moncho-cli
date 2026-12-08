/**
 * The **durable capture** of one sub-agent's work (`docs/context/subagents`).
 *
 * A child works in its own window and hands back exactly one summary, so until it lands
 * nothing in the parent's record says what it found — which is right for the *context* and
 * wrong for *durability*. A crash, a killed process or a resumed session would lose every
 * child that had not yet answered, including the ones that had already produced a finding.
 *
 * This module owns the shape of the file that closes that gap. One child, one file, written
 * under the child's own nested folder:
 *
 *     agent/sessions/<parent>/subagents/<child>/capture.json
 *
 * Three rules carry the value:
 *
 *  - **it grows as the child works.** Every step the child takes — a process message, the
 *    prose it wrote, a tool outcome it read, the summary it finally returned — is appended
 *    and flushed, so the file on disk always describes the work up to the last completed
 *    step. What a crash takes away is the step in flight, never the ones behind it.
 *  - **it is a record, not a window.** Nothing here is ever sent to a provider: the capture
 *    is read by a human, and by a resumed session looking for what an interrupted fan-out
 *    had already produced. The parent's context is unchanged by it, exactly as the pinned
 *    block is (`app/subagent-block.js`) — the two are the same fact on disk and on screen.
 *  - **every entry is bounded.** A step's text is cut at `SUBAGENT_CAPTURE_MAX_TEXT` with
 *    the cut stated, so a child that read a 40 KB blob cannot make its capture a transcript
 *    in disguise. The *number* of steps needs no cap of its own: a child's steps are
 *    bounded by its own model-call budget and the per-batch tool cap.
 *
 * Pure: `serializeSubAgentCapture()` builds the record, `appendSubAgentStep()` adds one
 * entry, `settleSubAgentCapture()` records the ending, and nothing here touches a
 * filesystem — so every rule is provable on a string.
 */

import { SUBAGENT_CAPTURE_MAX_TEXT } from '../config/constants.js';

/** Bumped when the on-disk shape changes; older files are refused, not guessed. */
export const SUBAGENT_CAPTURE_VERSION = 1;

/** The file's own name inside a child's folder. */
export const SUBAGENT_CAPTURE_FILE = 'capture.json';

/** A coded refusal, so a caller can react instead of crashing on a bad file. */
export class SubAgentCaptureError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'SubAgentCaptureError';
    this.code = code;
    this.details = details;
  }
}

/** The statuses a capture can hold. `running` is the only non-terminal one. */
export const SUBAGENT_CAPTURE_STATUS = Object.freeze({
  RUNNING: 'running',
  DONE: 'done',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  EXHAUSTED: 'exhausted',
});

/** What one step of a child's work was. */
export const SUBAGENT_CAPTURE_STEP = Object.freeze({
  PROGRESS: 'progress',
  ANSWER: 'answer',
  TOOL: 'tool',
  SUMMARY: 'summary',
});

/** The ISO string of a Date, or of a value that is already one. */
function isoString(value, fallback = null) {
  const at = value instanceof Date ? value : (value == null ? null : new Date(value));
  if (!at || Number.isNaN(at.getTime())) return fallback;
  return at.toISOString();
}

/**
 * One step's text, flattened and bounded, with the cut stated rather than silent.
 *
 * The flattening is the pinned row's rule (`app/subagent-block.js#boundMessage`): a capture
 * is read as a record of what happened, and a step that carried its own newlines would let a
 * child's formatting decide how the file reads.
 */
export function boundCaptureText(text, max = SUBAGENT_CAPTURE_MAX_TEXT) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  const cap = Number.isFinite(max) && max > 0 ? Math.floor(max) : SUBAGENT_CAPTURE_MAX_TEXT;
  if (flat.length <= cap) return flat;
  return `${flat.slice(0, cap)}… [${flat.length - cap} chars after]`;
}

/** A step kind, or `progress` for anything unrecognised. */
function normalizeStepKind(kind) {
  const value = String(kind ?? '').trim();
  return Object.values(SUBAGENT_CAPTURE_STEP).includes(value)
    ? value
    : SUBAGENT_CAPTURE_STEP.PROGRESS;
}

/** A status, or `running` for anything unrecognised. */
function normalizeStatus(status) {
  const value = String(status ?? '').trim();
  return Object.values(SUBAGENT_CAPTURE_STATUS).includes(value)
    ? value
    : SUBAGENT_CAPTURE_STATUS.RUNNING;
}

/**
 * An empty capture for one child, ready to take its first step.
 *
 * The child's identity is recorded up front — which question it was asked, under which
 * profile, for which parent, answering which call — because that is the part a reader
 * cannot recover from the steps: a file that held only outcomes would be a list of findings
 * with no question. `callId` is the parent's `tool_call_id`, and it is what lets a resumed
 * session attribute a child to the call it answers rather than guessing from the text
 * (`app/subagent-recovery.js`).
 *
 * @param {object} options
 * @param {string} options.id the child's own id
 * @param {string} [options.parentId] the orchestrator's session id
 * @param {string} [options.profile] the profile name the child runs under
 * @param {string} [options.question] the question the child was asked
 * @param {string} [options.callId] the parent's `tool_call_id` this child answers
 * @param {Date|string} [options.at] when the child started
 */
export function emptySubAgentCapture({
  id,
  parentId = null,
  profile = '',
  question = '',
  callId = null,
  at = new Date(),
} = {}) {
  if (typeof id !== 'string' || id.trim() === '') {
    throw new SubAgentCaptureError('INVALID_ID', 'A sub-agent capture needs the child id it belongs to.');
  }
  const started = isoString(at, new Date().toISOString());
  return {
    version: SUBAGENT_CAPTURE_VERSION,
    kind: 'subagent-capture',
      id: id.trim(),
      parentId: typeof parentId === 'string' && parentId.trim() !== '' ? parentId.trim() : null,
      callId: typeof callId === 'string' && callId.trim() !== '' ? callId.trim() : null,
      profile: typeof profile === 'string' ? profile : '',
      question: boundCaptureText(question),
      status: SUBAGENT_CAPTURE_STATUS.RUNNING,
    calls: 0,
    startedAt: started,
    updatedAt: started,
    summary: null,
    steps: [],
  };
}

/** Normalise the caller's data into the on-disk shape. */
export function serializeSubAgentCapture({
  id,
  parentId = null,
  profile = '',
  question = '',
  callId = null,
  status = SUBAGENT_CAPTURE_STATUS.RUNNING,
  calls = 0,
  startedAt = new Date(),
  updatedAt = null,
  summary = null,
  steps = [],
} = {}) {
  if (typeof id !== 'string' || id.trim() === '') {
    throw new SubAgentCaptureError('INVALID_ID', 'A sub-agent capture needs the child id it belongs to.');
  }
  if (!Array.isArray(steps)) {
    throw new SubAgentCaptureError('INVALID_STEPS', 'steps must be an array.');
  }

  const started = isoString(startedAt, new Date().toISOString());
  const entries = steps.map((step) => ({
    at: isoString(step?.at, started),
    kind: normalizeStepKind(step?.kind),
    name: typeof step?.name === 'string' && step.name !== '' ? step.name : null,
    text: boundCaptureText(step?.text),
  }));

  return {
    version: SUBAGENT_CAPTURE_VERSION,
    kind: 'subagent-capture',
      id: id.trim(),
      parentId: typeof parentId === 'string' && parentId.trim() !== '' ? parentId.trim() : null,
      callId: typeof callId === 'string' && callId.trim() !== '' ? callId.trim() : null,
      profile: typeof profile === 'string' ? profile : '',
      question: boundCaptureText(question),
      status: normalizeStatus(status),
    calls: Number.isInteger(calls) && calls > 0 ? calls : 0,
    startedAt: started,
    updatedAt: isoString(updatedAt, started),
    summary: typeof summary === 'string' && summary !== '' ? boundCaptureText(summary) : null,
    steps: entries,
  };
}

/** The pretty-printed JSON actually written to disk (trailing newline included). */
export function formatSubAgentCapture(record) {
  return `${JSON.stringify(record, null, 2)}\n`;
}

/** Parse and validate a capture file. Throws SubAgentCaptureError on junk. */
export function parseSubAgentCapture(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new SubAgentCaptureError('INVALID_JSON', `Sub-agent capture is not valid JSON: ${error.message}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SubAgentCaptureError('INVALID_RECORD', 'Sub-agent capture must hold a JSON object.');
  }
  if (parsed.version !== SUBAGENT_CAPTURE_VERSION) {
    throw new SubAgentCaptureError(
      'UNSUPPORTED_VERSION',
      `Sub-agent capture version ${parsed.version} is not supported (expected ${SUBAGENT_CAPTURE_VERSION}).`,
      { version: parsed.version },
    );
  }
  if (typeof parsed.id !== 'string' || parsed.id === '') {
    throw new SubAgentCaptureError('INVALID_RECORD', 'Sub-agent capture is missing the child id it belongs to.');
  }
  if (!Array.isArray(parsed.steps)) {
    throw new SubAgentCaptureError('INVALID_RECORD', 'Sub-agent capture is missing its steps array.');
  }
  return parsed;
}

/**
 * Append one step to a capture, returning the new record.
 *
 * Pure: the caller's record is not modified. The step is bounded here rather than at the
 * call site, so no caller can write an unbounded entry by forgetting to.
 *
 * @param {object} record a serialized capture record
 * @param {{kind?: string, text?: string, name?: string|null, at?: Date|string}} step
 * @returns {object} the new record
 */
export function appendSubAgentStep(record, { kind = null, text = '', name = null, at = new Date() } = {}) {
  const current = parseSubAgentCapture(formatSubAgentCapture(record));
  const step = {
    at: isoString(at, new Date().toISOString()),
    kind: normalizeStepKind(kind),
    name: typeof name === 'string' && name !== '' ? name : null,
    text: boundCaptureText(text),
  };
  return serializeSubAgentCapture({
    ...current,
    updatedAt: at,
    steps: [...current.steps, step],
  });
}

/**
 * Record how the child ended: its status, the summary it returned and what it spent.
 *
 * A settled capture is still readable and still holds every step, so "the child finished"
 * and "the child was interrupted" differ in `status` alone — which is what lets a resumed
 * session tell a complete finding from a partial one without guessing.
 */
export function settleSubAgentCapture(record, { status = SUBAGENT_CAPTURE_STATUS.DONE, summary = null, calls = 0, at = new Date() } = {}) {
  const current = parseSubAgentCapture(formatSubAgentCapture(record));
  const settled = normalizeStatus(status);
  const text = typeof summary === 'string' && summary !== '' ? boundCaptureText(summary) : null;
  // The summary is the child's last word, so it is a step as well as a field: a reader
  // paging the steps sees the answer where it happened, not only in the header.
  const steps = text === null
    ? current.steps
    : [...current.steps, {
      at: isoString(at, new Date().toISOString()),
      kind: SUBAGENT_CAPTURE_STEP.SUMMARY,
      name: null,
      text,
    }];
  return serializeSubAgentCapture({
    ...current,
    status: settled,
    calls: Number.isInteger(calls) && calls > 0 ? calls : current.calls,
    updatedAt: at,
    summary: text,
    steps,
  });
}

/**
 * What a capture says the child produced, without its full steps.
 *
 * This is what a resumed session reads first: enough to decide whether an interrupted child is
 * worth surfacing (it answered, or it did not) and enough to *answer the call it was asked* with
 * what the child had really reached — never a bare step count, which would tell the model that
 * something happened without saying what.
 *
 * `produced` is that substance: the child's final summary when it has one, and otherwise the
 * findings its own steps recorded — its prose and what its tools handed back — joined and
 * bounded. It is the same text a reader would page out of the file, so a recovered result and a
 * hand-read capture say the same thing.
 */
export function subAgentCaptureOutcome(record) {
  if (!record || typeof record !== 'object') return null;
  const steps = Array.isArray(record.steps) ? record.steps : [];
  return {
    id: record.id ?? null,
    parentId: record.parentId ?? null,
    callId: record.callId ?? null,
    profile: record.profile ?? '',
    question: record.question ?? '',
    status: normalizeStatus(record.status),
    calls: Number.isInteger(record.calls) ? record.calls : 0,
    startedAt: record.startedAt ?? null,
    updatedAt: record.updatedAt ?? null,
    summary: typeof record.summary === 'string' ? record.summary : null,
    steps: steps.length,
    produced: producedText(record, steps),
  };
}

/**
 * The substance of what a child produced, from its own record.
 *
 * The summary when there is one — that is the child's last word and the best answer available.
 * Otherwise the findings its steps hold: the prose it wrote beside its calls and what its tools
 * handed back, in the order it happened. Process messages are deliberately left out: "reading
 * the config" is what the child was *doing*, not what it *found*, and a resumed session is
 * looking for the latter.
 */
function producedText(record, steps) {
  if (typeof record.summary === 'string' && record.summary !== '') return record.summary;
  const findings = steps
    .filter((step) => step?.kind === SUBAGENT_CAPTURE_STEP.ANSWER || step?.kind === SUBAGENT_CAPTURE_STEP.TOOL)
    .map((step) => (step.name ? `${step.name}: ${step.text}` : step.text))
    .filter((text) => typeof text === 'string' && text !== '');
  return findings.length === 0 ? null : boundCaptureText(findings.join(' | '));
}