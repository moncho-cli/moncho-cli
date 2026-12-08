import { formatRefusalLine } from './refusal-line.js';
import { MUTATING_TOOLS } from './mode-policy.js';

/**
 * The approach announcement: the rule that the prose seeding a turn comes with the calls
 * it introduces.
 *
 * The backlog asks for something the model cannot be trusted to do on its own: "each
 * user message sent must be addressed at least 1 time before calling any tool
 * describing the approach to the next set of operations … this has to be
 * deterministic, not something we expect the model to understand to do on its own".
 *
 * The **seed** is the shape of that: one short statement of what was understood and what
 * the next operations are, written once per turn, from which everything after it grows.
 * It rides the **same** assistant message as the calls it introduces, and it says nothing
 * about order — `isApproachAnnouncement()` reads one message's `content`, and the turn
 * loop latches the first real prose it sees, so every batch after the seed is an ordinary
 * batch. A model cannot tell a "first" answer from a later one, but it *can* see whether
 * it has stated an approach in the conversation in front of it, which is what makes the
 * rule actionable and the defect visible.
 *
 * The deterministic half lives in `app/turn-runner.js`, which reads each assistant
 * message of a turn (`addressed`). This module is the *policy* it reads, kept apart so the
 * rule, its wording and its bounds are values instead of branches buried in the loop.
 *
 * **The rule is forgiving as well as deterministic**, and the two halves are split by what
 * a batch would *do*:
 *
 *  - `isApproachAnnouncement()` is the whole test — a message whose `content` is real
 *    prose carries the seed, and an empty or blank one asks for tools with what they are
 *    for left unsaid.
 *  - A seedless batch that would **mutate** something (`isMutatingBatch()`, off
 *    `MUTATING_TOOLS`) is refused **whole**: that is the case the rule was built for, a
 *    turn that opens with a write and never explains itself. `approachRefusal()` is the
 *    structured body stored in each refused call's own `tool` chunk, so the provider's
 *    `tool_call_id` pairing stays balanced and the model is told *what* to answer
 *    instead; `needsApproach()` is its bound, because a refusal that could repeat forever
 *    would let a stubborn model deadlock the turn.
 *  - A seedless batch of **readers** is *not* refused. An agent that opens by reading the
 *    board it was handed is orienting, not acting, and refusing it costs a round trip to
 *    say nothing. It runs, and the turn counts a **seedless round**; once
 *    `needsApproachAsk()` says the grace is spent, the host asks for the intent with a
 *    deterministic `user` chunk (`APPROACH_INSTRUCTION`) rather than a refusal — a prompt
 *    the model answers in its next message, which is the seed.
 *
 * The tool list stays **advertised** throughout: the point is not to hide the tools, it is
 * to have the seed say what they are for.
 *
 * Pure: strings in, values out, no window, no provider, no terminal.
 *
 * @see docs/agent/approach-gate
 */

/** Stable result code a call refused for the approach rule carries. */
export const APPROACH_REFUSAL_CODE = 'TOOL_REFUSED_BEFORE_APPROACH';

/** The plain-language reason, shared by the reader's row and the model's body. */
export const APPROACH_REFUSAL_REASON =
  'this turn has no stated approach yet: the prose that seeds a turn comes with the calls '
  + 'it introduces';

/** What the model is told to answer, so the seed is written once and the turn follows it. */
export const APPROACH_REFUSAL_GUIDANCE =
  'Write the seed, in the same message as the calls: what you understood and what the next '
  + 'operations will be. The rest of the turn grows from it and does not repeat it.';

/**
 * The notice asking for the seed. It is *news*, not history: the structured refusal is
 * already in the calls' own chunks, so this floats over the transcript and expires instead
 * of leaving a stale line behind.
 */
export const APPROACH_REQUIRED_NOTICE =
  'The turn has no stated approach: say what you understood and what the next operations are, in the message that carries the calls.';

/** The notice shown when the bound is spent and the batch runs unseeded. */
export const APPROACH_SKIPPED_NOTICE =
  'The model asked for tools with no stated approach again; running the batch anyway.';

/** Stable result code the host's request for the intent carries, so the transcript can name it. */
export const APPROACH_ASKED_CODE = 'APPROACH_REQUIRED';

/**
 * The notice shown when the grace is spent and the host asks for the intent.
 *
 * It is *news*, not history, so it floats over the transcript and expires
 * (`docs/interface/notice-overlay`) — the durable half of the ask is the `user` chunk the
 * model reads.
 */
export const APPROACH_ASKED_NOTICE =
  'The turn has run tool calls without stating an approach: asking the model for the intent before it continues.';

/**
 * What the model is told when the grace is spent.
 *
 * It is a **host prompt**, not a refusal: it names the defect (tool calls ran with no
 * stated approach) and the fix (say what was understood and what comes next, in the
 * message that carries the next calls), and it is delivered as a `user` chunk so the very
 * next request carries it. A refusal would stop the work; this asks for the sentence the
 * work should have opened with, and the turn continues.
 */
export const APPROACH_INSTRUCTION =
  'You have run tool calls without stating an approach. Before you continue, say in one or two '
  + 'sentences what you understood and what the next operations are — in the same message as your '
  + 'next calls. The rest of the turn grows from that seed and does not repeat it.';

/**
 * True when an assistant message carries the turn's seed.
 *
 * Prose is the whole test, so a message that only carries `tool_calls` — the provider
 * shape for a bare call, `content: null` — states nothing, and neither does whitespace.
 */
export function isApproachAnnouncement(content) {
  return typeof content === 'string' && content.trim() !== '';
}

/** The name a call names, from either accepted call shape. */
function callName(call) {
  return String(call?.name ?? call?.function?.name ?? '');
}

/**
 * Whether a batch would change something **durable**, and so may not run before the turn has
 * said what it is doing.
 *
 * The set is `MUTATING_TOOLS` (`app/mode-policy.js`), derived from the writer and tracking
 * families so a tool added to either is covered the moment it exists. A batch is mutating
 * when **any** of its calls is: one write in a batch of reads is still a write, and the
 * refusal is whole-batch anyway.
 *
 * A batch that cannot be read as a list of calls is *not* mutating: the caller only reaches
 * here with a real `tool_calls` array, and answering `false` for a shape it does not
 * recognise keeps the rule from refusing something it never understood.
 */
export function isMutatingBatch(calls) {
  if (!Array.isArray(calls)) return false;
  return calls.some((call) => MUTATING_TOOLS.includes(callName(call)));
}

/**
 * The refusal a whole batch gets when the turn has no seed of its own.
 *
 * It is the shape `app/tool-guard.js#guardToolCall` already understands
 * (`{ reason, code, mode, guidance }`), so the batch's refusal path — one `tool` chunk
 * per call, a bright `✖ Refused …` row for the reader — is reused rather than
 * reimplemented (`docs/agent/tool-refusal`).
 */
export function approachRefusal() {
  return {
    reason: APPROACH_REFUSAL_REASON,
    code: APPROACH_REFUSAL_CODE,
    mode: null,
    guidance: APPROACH_REFUSAL_GUIDANCE,
  };
}

/** The reader's row for a call refused for the approach rule. */
export function formatApproachRefusalLine({ name = 'unknown_tool' } = {}) {
  return formatRefusalLine({ name, reason: APPROACH_REFUSAL_REASON });
}

/**
 * Whether the batch arriving right now must be refused for want of a seed.
 *
 * @param {{announced?: boolean, refusals?: number, max?: number}} [state]
 *   `announced` is whether the turn's seed has been written yet, `refusals` how many
 *   times this turn has already been refused for it, `max` the bound.
 */
export function needsApproach({ announced = false, refusals = 0, max = 0 } = {}) {
  if (announced) return false;
  const limit = Number.isFinite(max) && max >= 0 ? Math.floor(max) : 0;
  return refusals < limit;
}

/**
 * Whether the host must now **ask** for the intent, instead of refusing.
 *
 * This is the forgiving half's bound, and it is a *grace* rather than a refusal count: the
 * turn is allowed `grace` rounds of tool calls with no stated approach — enough to read the
 * board it was handed, grep, hint — and the ask lands once the grace is spent. Asking is
 * idempotent per turn (`asked`), because a model that answers the ask and then runs more
 * tools must not be asked again: the seed is written once and the turn grows from it.
 *
 * `grace: 0` means the caller declares no grace at all, so nothing is asked — the same
 * shape `needsApproach({ max: 0 })` has, and for the same reason: a session that declares
 * no bound is not policed.
 *
 * @param {{seedlessRounds?: number, grace?: number, asked?: boolean}} [state]
 *   `seedlessRounds` how many tool batches this turn has run with no stated approach,
 *   `grace` how many it may run before the host asks, `asked` whether it already has.
 */
export function needsApproachAsk({ seedlessRounds = 0, grace = 0, asked = false } = {}) {
  if (asked) return false;
  const limit = Number.isFinite(grace) && grace >= 0 ? Math.floor(grace) : 0;
  return seedlessRounds >= limit;
}
