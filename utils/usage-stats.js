import { estimateTextTokens, formatTokenCount } from './tokens.js';
import { formatDuration } from './working-time.js';

/**
 * Token usage accounting, per model (task-backlog: "within each session, we
 * should be saving token usage by model so we can have stats on the performance
 * of the models").
 *
 * The status bar answers "how full is the window *right now*". This module
 * answers a different question — "how much did each model cost me in this
 * session?" — so the unit of account is the **call**, not the chunk:
 *
 *   - one entry per model, holding the request count and the prompt /
 *     completion / total tokens that model consumed;
 *   - the entry keeps `direct` and `cached` side by side, because the two halves
 *     of a prompt are billed differently: the direct share is re-sent and paid for
 *     again on every call, the cached share is the stable prefix the provider
 *     discounts. Their sum is `promptTokens`, so a row says how much of the
 *     prompt was actually paid for rather than only how large the window is;
 *   - `kinds` says how the calls that produced the row were spent — a main-turn
 *     answer, a compaction summary, a subagent's work — since the same token can
 *     be cheap in one and expensive in another;
 *   - an entry says how many of its calls were reported by the provider
 *     (`exactRequests`) and how many had to be estimated (`estimatedRequests`),
 *     because mixing the two silently would make a comparison a lie;
 *   - the same entry carries the **working** time attributed to that model
 *     (`thinkingMs`, `toolMs`): how long it spent thinking and how long the tool
 *     calls it asked for spent resolving (task-backlog: "add working time counter
 *     to sessions … save this also in the usage stats"). Time is written by
 *     `applyTime()` / `createUsageMeter().recordTime()`, never by `applyCall()`,
 *     because a call is counted when its answer lands while a span is timed around
 *     it (`utils/working-time.js`);
 *   - everything is a plain JSON object, so a session file can store it and the
 *     store can validate it when it is read back.
 *
 * Pure: no provider, no clock, no terminal.
 */

/** Key used when the caller never named a model. */
export const UNKNOWN_MODEL = 'unknown model';

/** The counters a model entry holds. */
const COUNTERS = [
  'requests',
  'exactRequests',
  'estimatedRequests',
  'promptTokens',
  'cachedPromptTokens',
  'completionTokens',
  'totalTokens',
  'thinkingMs',
  'toolMs',
];

/**
 * How a provider call was spent.
 *
 * The same token is not worth the same in every call: a main-turn call appends to
 * the session's own prefix, so what it adds is re-sent for the rest of the session,
 * while a compaction summary or a subagent's work happens in a request that touches
 * no session prefix at all. Counting them together hides exactly the difference this
 * table exists to show, so each call is charged to one of these.
 */
export const CALL_KINDS = ['main', 'subagent', 'compaction'];

/** The kind a call is charged to when the caller names none. */
export const DEFAULT_CALL_KIND = 'main';

/** One of `CALL_KINDS`, or the default for anything unrecognised. */
function toCallKind(kind) {
  return CALL_KINDS.includes(kind) ? kind : DEFAULT_CALL_KIND;
}

/** A non-negative integer counter, or 0. */
function toCount(value) {
  const count = Number(value);
  return Number.isFinite(count) && count > 0 ? Math.round(count) : 0;
}

/** The zero entry for one model. */
export function emptyModelUsage() {
  return {
    requests: 0,
    exactRequests: 0,
    estimatedRequests: 0,
    promptTokens: 0,
    cachedPromptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    thinkingMs: 0,
    toolMs: 0,
    kinds: emptyKindIndex(),
  };
}

/** One zero slot per call kind, so a model entry always has every kind to charge. */
function emptyKindIndex() {
  const index = {};
  for (const kind of CALL_KINDS) index[kind] = emptyKindUsage();
  return index;
}

/** The zero entry for one call kind. */
export function emptyKindUsage() {
  return {
    requests: 0,
    promptTokens: 0,
    cachedPromptTokens: 0,
    completionTokens: 0,
  };
}

/** Coerce one stored kind entry into its counters, dropping anything unknown. */
function sanitizeKind(raw) {
  const entry = emptyKindUsage();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return entry;
  for (const key of Object.keys(entry)) entry[key] = toCount(raw[key]);
  return entry;
}

/** Coerce one stored entry into the counters, dropping anything unknown. */
function sanitizeEntry(raw) {
  const entry = emptyModelUsage();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return entry;
  for (const key of COUNTERS) entry[key] = toCount(raw[key]);
  // A record written before the per-kind index existed has no `kinds`, and its calls
  // are still counted: they stay in the model's own row and simply carry no kind.
  if (raw.kinds && typeof raw.kinds === 'object' && !Array.isArray(raw.kinds)) {
    for (const kind of CALL_KINDS) entry.kinds[kind] = sanitizeKind(raw.kinds[kind]);
  }
  return entry;
}

/**
 * The table in its canonical shape: `{ [model]: entry }`.
 *
 * Defensive on purpose — this is what a session file says, so a hand-edited or
 * older file must not be able to break a listing. Unknown keys are dropped,
 * counters are clamped to non-negative integers, and entries under an empty name
 * are discarded instead of being merged into someone else's model.
 */
export function normalizeModelUsage(table = {}) {
  const out = {};
  if (!table || typeof table !== 'object' || Array.isArray(table)) return out;
  for (const [name, entry] of Object.entries(table)) {
    const key = String(name ?? '').trim();
    if (!key) continue;
    out[key] = sanitizeEntry(entry);
  }
  return out;
}

/**
 * Add one call to a model entry, returning a new entry.
 *
 * `usage` is what the provider reported (exact); `estimated` is what the caller
 * worked out itself. A call with no `usage` is counted as estimated — never as
 * exact — so the two can always be told apart afterwards.
 *
 * `cachedPromptTokens` is the share of `promptTokens` the provider served from its
 * prompt cache; it is **part of** the prompt, never added on top of it, so the direct
 * share is the remainder. A provider that reports no cache answers sees a cache hit
 * of zero against real prompt tokens, which is the honest reading.
 */
export function applyCall(entry, { usage = null, estimated = null, kind = DEFAULT_CALL_KIND } = {}) {
  const next = sanitizeEntry(entry);
  const source = usage || estimated || {};
  const promptTokens = toCount(source.promptTokens);
  // Clamped to the prompt: a provider that reports a cache figure larger than the
  // prompt it billed is self-contradictory, and the row must not show 120% cached.
  const cachedPromptTokens = Math.min(toCount(source.cachedPromptTokens), promptTokens);
  const completionTokens = toCount(source.completionTokens);
  const totalTokens = toCount(source.totalTokens) || promptTokens + completionTokens;

  next.requests += 1;
  if (usage) next.exactRequests += 1;
  else next.estimatedRequests += 1;
  next.promptTokens += promptTokens;
  next.cachedPromptTokens += cachedPromptTokens;
  next.completionTokens += completionTokens;
  next.totalTokens += totalTokens;

  // The kinds are summed from the same call, so their tokens add up to the row's own
  // once every call a record holds was charged to a kind.
  const slot = next.kinds[toCallKind(kind)];
  slot.requests += 1;
  slot.promptTokens += promptTokens;
  slot.cachedPromptTokens += cachedPromptTokens;
  slot.completionTokens += completionTokens;
  return next;
}

/**
 * Add one timed span to a model entry, returning a new entry.
 *
 * Kept apart from `applyCall()` on purpose: tokens are counted per *call* (the
 * answer that landed), while time is counted per *span* (how long the model was
 * thinking, how long a tool batch took). A call retried twice is still one request
 * but three thinking spans, and both facts have to survive.
 */
export function applyTime(entry, { thinkingMs = 0, toolMs = 0 } = {}) {
  const next = sanitizeEntry(entry);
  next.thinkingMs += toCount(thinkingMs);
  next.toolMs += toCount(toolMs);
  return next;
}

/** The sums across every model, plus how many models there are. */
export function totalUsage(table = {}) {
  const normalized = normalizeModelUsage(table);
  const totals = emptyModelUsage();
  let models = 0;
  for (const entry of Object.values(normalized)) {
    models += 1;
    for (const key of COUNTERS) totals[key] += entry[key];
    for (const kind of CALL_KINDS) {
      const slot = totals.kinds[kind];
      const source = entry.kinds[kind];
      for (const key of Object.keys(slot)) slot[key] += source[key];
    }
  }
  return { models, ...totals };
}

/**
 * The cache hit rate of an entry, as a percentage of the prompt that was cached.
 *
 * Zero when the provider reported cache answers but nothing was cached — a fresh
 * session pays everything direct — and `null` when no provider answered at all,
 * which reads differently from a measured zero.
 */
export function cacheHitRate(entry) {
  const row = sanitizeEntry(entry);
  if (row.promptTokens <= 0) return null;
  return (row.cachedPromptTokens / row.promptTokens) * 100;
}

/** One display line describing a model (or the totals) entry. */
export function formatUsageRow(name, entry) {
  const row = sanitizeEntry(entry);
  const split = row.estimatedRequests === 0
    ? 'all exact'
    : `${row.exactRequests} exact, ${row.estimatedRequests} estimated`;
  // The cache share is stated beside the prompt it belongs to, because it is what
  // decides the price of the row: `prompt 100.0k (90.0% cached)` cost a tenth of
  // `prompt 100.0k` with no cache. Left out when nothing was cached, so a row from a
  // provider that reports no cache keeps exactly the shape it always had.
  const cached = row.cachedPromptTokens > 0
    ? ` (${(cacheHitRate(row) ?? 0).toFixed(1)}% cached)`
    : '';
  const line = `${name} — ${row.requests} request(s) (${split}) · prompt ${formatTokenCount(row.promptTokens)}${cached}`
    + ` · completion ${formatTokenCount(row.completionTokens)} · total ${formatTokenCount(row.totalTokens)}`;
  // The working time is appended only when there is some: a table written before
  // the counter existed — or one a unit test only gave tokens to — keeps exactly
  // the row it always had.
  const worked = row.thinkingMs + row.toolMs;
  if (worked <= 0) return line;
  return `${line} · working ${formatDuration(worked)}`
    + ` (thinking ${formatDuration(row.thinkingMs)}, tools ${formatDuration(row.toolMs)})`;
}

/**
 * One line per call kind that saw traffic, so a row can tell a main turn from a
 * subagent's work from a compaction summary.
 *
 * Silent for every kind the record never charged: an older session, or one that used
 * no subagent, prints nothing extra rather than lines of zeros.
 */
export function formatKindRows(entry, indent = '    ') {
  const row = sanitizeEntry(entry);
  const lines = [];
  for (const kind of CALL_KINDS) {
    const slot = row.kinds[kind];
    if (slot.requests <= 0) continue;
    const rate = slot.promptTokens > 0
      ? (slot.cachedPromptTokens / slot.promptTokens) * 100
      : 0;
    lines.push(`${indent}${kind} — ${slot.requests} request(s) · prompt ${formatTokenCount(slot.promptTokens)}`
      + ` (${rate.toFixed(1)}% cached) · completion ${formatTokenCount(slot.completionTokens)}`);
  }
  return lines;
}

/**
 * The `/usage` report: one line per model, alphabetical so two runs can be
 * compared line by line, then a total when more than one model was used.
 * An empty table says so instead of printing a table of zeros.
 */
export function formatUsageRows(table = {}) {
  const normalized = normalizeModelUsage(table);
  const names = Object.keys(normalized).sort((a, b) => a.localeCompare(b));
  if (names.length === 0) return ['No provider call has been recorded in this session yet.'];

  const lines = ['Token usage per model (this session):'];
  for (const name of names) {
    lines.push(`  ${formatUsageRow(name, normalized[name])}`);
    lines.push(...formatKindRows(normalized[name]));
  }

  const totals = totalUsage(normalized);
  if (totals.models > 1) {
    lines.push(`  ${formatUsageRow('total', totals)}`);
    lines.push(...formatKindRows(totals));
  }
  return lines;
}

/**
 * The live meter the conversation loop records into.
 *
 * `record()` is the only mutator of the *token* counters: it keys the call by the
 * model that answered it and keeps the table immutable from the outside, so a
 * reader can hold a snapshot without seeing it change under its hands.
 * `recordTime()` is the second mutator, for the working-time counters, and
 * `replace()` is what resuming a session uses: the session file is the accounting
 * record, so its table becomes the live one instead of being added on top of it (a
 * resume can happen twice).
 */
export function createUsageMeter({ models = {} } = {}) {
  let table = normalizeModelUsage(models);

  const meter = {
    /** Model names seen so far, alphabetical. */
    get models() {
      return Object.keys(table).sort((a, b) => a.localeCompare(b));
    },
    /** Count one call against `model`; returns the updated entry. */
    record(model, call = {}) {
      const key = String(model ?? '').trim() || UNKNOWN_MODEL;
      const entry = applyCall(table[key], call);
      table = { ...table, [key]: entry };
      return entry;
    },
    /**
     * Count one timed span against `model`; returns the updated entry.
     *
     * The model is the one that was thinking (a `thinking` span) or the one whose
     * tool calls were running (a `tool` span), so the table answers "which model
     * cost me the wall clock" and not only "which model cost me the tokens".
     */
    recordTime(model, span = {}) {
      const key = String(model ?? '').trim() || UNKNOWN_MODEL;
      const entry = applyTime(table[key], span);
      table = { ...table, [key]: entry };
      return entry;
    },
    /** A snapshot of the table (a copy: the meter keeps mutating its own). */
    table() {
      return normalizeModelUsage(table);
    },
    /** The sums across every model. */
    totals() {
      return totalUsage(table);
    },
    /** Start from a stored table (a resumed session). */
    replace(next = {}) {
      table = normalizeModelUsage(next);
      return meter.table();
    },
    /** Forget everything (a new conversation). */
    reset() {
      table = {};
      return meter.table();
    },
  };

  return meter;
}

/**
 * The fallback for a provider that reports no counters: estimate the call from
 * the prompt it was sent and the text it answered with, using the same
 * characters-per-token rule as the context window (`utils/tokens.js`), so the
 * table stays comparable with the meter.
 *
 * Callers pass this as `estimated`; `applyCall()` then counts the request as an
 * estimate, never as an exact reading.
 */
export function estimateCallUsage({ promptTokens = 0, completionText = '' } = {}) {
  const prompt = toCount(promptTokens);
  const completion = estimateTextTokens(completionText);
  return {
    promptTokens: prompt,
    // An estimate cannot know what a provider would have cached, and claiming a hit
    // would be a guess dressed as a measurement. Zero, and the row reads honestly.
    cachedPromptTokens: 0,
    completionTokens: completion,
    totalTokens: prompt + completion,
  };
}

/**
 * Count one finished provider call against `model`.
 *
 * `response` is the normalised provider answer: it carries `usage` when the
 * provider reported counters (`api/ollama.js#normalizeUsage`), and `promptTokens`
 * is what the caller measured *before* sending, used only for the fallback. A
 * provider that reports nothing therefore lands in the table as an estimate
 * instead of being dropped.
 */
export function recordProviderCall(meter, model, { response = null, promptTokens = 0, kind = DEFAULT_CALL_KIND } = {}) {
  if (!meter || typeof meter.record !== 'function') return null;
  return meter.record(model, {
    usage: response?.usage || null,
    estimated: estimateCallUsage({
      promptTokens,
      completionText: response?.message?.content ?? '',
    }),
    kind,
  });
}
