import { createSubAgentPool, readOnlyToolset, SUBAGENT_STATUS } from './subagent-runtime.js';
import { createSubAgentBlocks, SUBAGENT_BLOCK_STATE } from './subagent-block.js';
import { promoteSubAgentResult } from './subagent-promote.js';
import { SUBAGENT_MAX_MODEL_CALLS } from '../config/constants.js';
import { getSession } from '../utils/host.js';
import { subAgentOwner } from '../utils/tracking-owner.js';
import { resolveProfile } from '../utils/subagent-profile.js';

/**
 * The host's sub-agent service: the one object a spawn reaches through the registry
 * (`utils/host.js#getSubAgentService`), and the orchestrator's own bookkeeping for the
 * children it has running (`docs/context/subagents`).
 *
 * A tool is a plain function reached through `utils/host.js`, so it cannot be handed the
 * running conversation. This module is that seam: it holds the parent's provider call, its
 * read-only tool map and its abort signal, and it owns the two things a spawn needs that
 * outlive one call —
 *
 *  - the **pool** (`app/subagent-runtime.js#createSubAgentPool`), so at most
 *    `SUBAGENT_MAX_INFLIGHT` children are open at once and a fan-out of ten is answered
 *    rather than started ten times;
 *  - the **pinned blocks** (`app/subagent-block.js`), so every running child is registered
 *    (pinned to the bottom of the conversation) the moment it starts, updated with its
 *    latest process message, and settled the moment it lands.
 *
 * The service **never promotes a chunk itself when it is reached through the tool path**:
 * the tool's return value is what the batch stores as the one `tool` chunk
 * (`app/tool-batch.js`), so a child's summary is ordinary in exactly the way the batch
 * makes every other result ordinary. `promoteSubAgentResult()` is still used, with no
 * window, for the crossing it owns — settling the pin and clearing it — which is what
 * keeps that rule in one place rather than duplicated here.
 *
 * Pure over injected seams (`callModel`, `getTools`, `toolFunctions`, `getSignal`), so the
 * whole service is provable against a stub provider with no network and no screen.
 *
 * @see docs/context/subagents
 */

/**
 * The status a settled child's pin is marked with, before it is dropped.
 *
 * A `done` child is a success even when its answer is terse; everything else means no
 * finding came back, and the pin says so for the one paint between `settle()` and
 * `remove()`.
 */
function blockStatusOf(result) {
  return result?.status === SUBAGENT_STATUS.DONE
    ? SUBAGENT_BLOCK_STATE.DONE
    : SUBAGENT_BLOCK_STATE.FAILED;
}

/**
 * Build the service.
 *
 * @param {object} options
 * @param {(messages: object[], tools: object[], signal: AbortSignal|null, options?: object) => Promise<object>} options.callModel
 *   the parent's provider call, the seam `app/turn-runner.js` uses
 * @param {object} [options.toolFunctions] the parent's name -> function map; filtered to the read-only set for children
 * @param {() => object[]} [options.getTools] the live tool definitions the read-only set is filtered from
 * @param {object} [options.blocks] the pinned-block registry; a fresh one when absent
 * @param {object} [options.pool] the child pool; a fresh one when absent
 * @param {() => (AbortSignal|null)} [options.getSignal] the running task's signal (the child derives its own)
 * @param {Function} [options.log] the host log (unused today, kept for parity with the other services)
 * @returns {{run: Function, blocks: object, pool: object, stats: Function}}
 */
export function createSubAgentService({
  callModel,
  toolFunctions = {},
  getTools = () => [],
  blocks = null,
  pool = null,
  getSignal = () => null,
  log = () => {},
} = {}) {
  if (typeof callModel !== 'function') {
    throw new Error('createSubAgentService needs a callModel function.');
  }
  const registry = blocks ?? createSubAgentBlocks();
  const agentPool = pool ?? createSubAgentPool();
  // A per-service counter, so two fan-outs of unnamed children never collide on an id.
  let sequence = 0;

  /** A stable, unique label for one child of one fan-out. */
  const labelFor = (name, index, total) => {
    if (typeof name === 'string' && name.trim() !== '') {
      return total > 1 ? `${name.trim()}-${index + 1}` : name.trim();
    }
    sequence += 1;
    return `subagent-${sequence}`;
  };

  /**
   * Investigate one or more questions, at most `SUBAGENT_MAX_INFLIGHT` at a time.
   *
   * Every child is pinned before it runs and settled when it lands, so a caller watching
   * the conversation sees the fan-out start, hears each child's latest message, and sees
   * each row disappear as its answer arrives. The results come back in question order —
   * the order the model asked in, which is the order the parent's chunks are stored in.
   *
   * Never throws for a single child's failure: a child that fails, aborts or exhausts its
   * budget resolves a structured result (`app/subagent-runtime.js#runSubAgent`), so a
   * fan-out always answers with one result per question.
   *
   * @param {object} options
   * @param {string[]} options.questions the questions to answer
   * @param {string} [options.profile] the child system prompt; `''` means "never Moncho's"
   * @param {string} [options.name] a label for the run (a fan-out suffixes it with an index)
   * @param {number} [options.maxModelCalls] the per-child call budget
   * @param {string} [options.callId] the parent's `tool_call_id` this spawn answers
   * @returns {Promise<object[]>} one `runSubAgent()` result per question, in question order
   */
  async function run({ questions = [], profile = '', name = null, maxModelCalls = SUBAGENT_MAX_MODEL_CALLS, callId = null } = {}) {
    const list = (Array.isArray(questions) ? questions : [])
      .map((question) => String(question ?? '').trim())
      .filter((question) => question !== '');
    if (list.length === 0) return [];

    const toolset = readOnlyToolset(getTools() ?? [], toolFunctions);
    const signal = typeof getSignal === 'function' ? getSignal() : null;
    // The parent this run belongs to: the registered session's id, and (when a test
    // injected one) its sessions directory. With no session there is no parent to nest
    // under, so a child gets no owner — and `getSession()` then fails closed for it, which
    // is the safe direction: a child with no own pair writes nothing rather than the
    // orchestrator's (`utils/tracking-owner.js`).
    const parent = getSession();
    const parentId = typeof parent?.id === 'string' && parent.id ? parent.id : null;
    const parentDir = typeof parent?.dir === 'string' && parent.dir ? parent.dir : null;
    const profileText = resolveProfile(profile);
    const jobs = list.map((question, index) => ({
      question,
      name: labelFor(name, index, list.length),
      // The parent's `tool_call_id` this spawn answers, recorded on every child's capture so a
      // resumed session can attribute a child to the call it answers rather than guessing from
      // the text (`app/subagent-recovery.js`).
      callId: typeof callId === 'string' && callId.trim() !== '' ? callId.trim() : null,
      // The label the reader sees is the profile *name*; the child runs under the profile
      // *text* (`utils/subagent-profile.js`). An unknown name resolves to '' — silence, never
      // Moncho's prompt — which is the same absence rule the runtime defaults to.
      profile: profileText,
      profileName: profile,
      maxModelCalls,
    }));
    // Each child's owner is derived from its own id, so two children never share a pair.
    for (const job of jobs) {
      job.owner = parentId
        ? subAgentOwner({ parentId, id: job.name, dir: parentDir, profile: job.profileName || null })
        : null;
    }

    // Pinned before the first provider call: the row exists for the whole time the child
    // works, which is the point — the fan-out is visible while it is invisible to the model.
    for (const job of jobs) {
      registry.register({ id: job.name, name: job.name, profile: job.profileName, message: 'investigating' });
    }

    const results = await agentPool.run(jobs, {
      callModel,
      tools: toolset.tools,
      toolFunctions: toolset.toolFunctions,
      signal,
      onProgress: ({ name: agentName, message }) => registry.update(agentName, message),
    });

    // Each child has a final response (or never will), so its pin clears. The crossing is
    // owned by `promoteSubAgentResult()` — with no window, because the batch stores the
    // tool's return value as the one chunk, and a second chunk here would unbalance the
    // provider's call/result pairing (`docs/agent/tool-multicall`).
    results.forEach((result, index) => {
      const key = jobs[index]?.name ?? result?.name ?? '';
      promoteSubAgentResult({
        result: { ...result, name: key },
        callId: null,
        window: null,
        blocks: registry,
        agentId: key,
      });
    });

    // The label the parent reads is the job's, not the child's own: a child cannot choose
    // how it is named in the conversation that spawned it.
    return results.map((result, index) => ({ ...result, name: jobs[index]?.name ?? result?.name ?? 'subagent' }));
  }

  return {
    run,
    blocks: registry,
    pool: agentPool,
    stats: () => ({ pool: agentPool.stats(), blocks: registry.stats() }),
    log,
  };
}
