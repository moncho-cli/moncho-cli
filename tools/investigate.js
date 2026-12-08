import { defineTool } from '../utils/tool-schema.js';
import { getSubAgentService } from '../utils/host.js';
import { SUBAGENT_STATUS } from '../app/subagent-runtime.js';
import { SUBAGENT_MAX_MODEL_CALLS, SUBAGENT_MAX_INFLIGHT } from '../config/constants.js';

/**
 * `investigate` — spawn a read-only sub-agent (or a fan-out of them) to answer a question
 * without paying for the search in the orchestrator's own context
 * (`docs/context/subagents`).
 *
 * The tool is deliberately thin. It reads the running service from the registry, turns the
 * arguments into one or more questions, and lets the service do the work — the run, the
 * pinned rows, the bound on how many children are open. What the model receives in return
 * is **one ordinary `tool` chunk**: the tool's return value is what the batch stores
 * (`app/tool-batch.js`), so a sub-agent's answer is indistinguishable in shape from a
 * `read_file` result. That is the whole contract: the child does the digging in its own
 * window, and the parent is billed for one summary.
 *
 * A fan-out (`questions`) is the reason the tool exists: several independent probes run at
 * once under `SUBAGENT_MAX_INFLIGHT`, each pinning its own row in the conversation, and the
 * parent still gets one chunk carrying every child's summary.
 */
export function normalizeQuestions(args = {}) {
  const list = [];
  if (typeof args.question === 'string' && args.question.trim() !== '') list.push(args.question.trim());
  if (Array.isArray(args.questions)) {
    for (const question of args.questions) {
      if (typeof question === 'string' && question.trim() !== '') list.push(question.trim());
    }
  }
  return list;
}

const { definition, execute } = defineTool({
  name: 'investigate',
  description:
    'Spawn a read-only sub-agent to investigate a question and return one concise summary, '
    + 'so the reading and searching happen in the sub-agent\'s own context instead of yours. '
    + `Pass "question" for one probe, or "questions" (up to ${SUBAGENT_MAX_INFLIGHT} run at once) `
    + 'for a fan-out; each child runs at most '
    + `${SUBAGENT_MAX_MODEL_CALLS} model calls and can only read (read_file, hint_file, blob, grep, `
    + 'read_capture, read_chunkpaction, web_fetch, web_search). A running child shows as a pinned row '
    + 'in the conversation until it answers, then becomes one ordinary result. Use it when answering '
    + 'would cost you a long chain of reads; do not use it for work you can do in one call.',
  parameters: {
    properties: {
      question: {
        type: 'string',
        description: 'One question for a single sub-agent to answer.',
      },
      questions: {
        type: 'array',
        description: `Several independent questions, answered by that many sub-agents running at once (at most ${SUBAGENT_MAX_INFLIGHT}). Each child\'s summary comes back in this order.`,
        items: { type: 'string' },
      },
      profile: {
        type: 'string',
        description: 'The sub-agent role/system prompt to run under (a PROFILE.md name). Omitted means the default read-only investigator profile.',
      },
      name: {
        type: 'string',
        description: 'A label for the run, shown on the pinned row and used to name a fan-out\'s children.',
      },
      maxModelCalls: {
        type: 'integer',
        description: `Per-child model-call budget (default ${SUBAGENT_MAX_MODEL_CALLS}); a child past it stops and reports what it had.`,
      },
    },
    required: [],
  },
  async execute(args, ctx = {}) {
    const service = getSubAgentService();
    if (!service) {
      return JSON.stringify({
        status: 'error',
        code: 'NO_SUBAGENT_SERVICE',
        message: 'No sub-agent service is registered with the harness host.',
        guidance: 'Sub-agents are unavailable in this front end; investigate directly with grep, blob and read_file.',
      });
    }

    const questions = normalizeQuestions(args);
    if (questions.length === 0) {
      return JSON.stringify({
        status: 'error',
        code: 'EMPTY_QUESTION',
        message: 'investigate needs a "question" string or a non-empty "questions" array.',
        guidance: 'State the thing to find out, e.g. question: "where is the retry delay configured?"',
      });
    }

    const maxModelCalls = Number.isInteger(args.maxModelCalls) && args.maxModelCalls > 0
      ? args.maxModelCalls
      : undefined;

    const results = await service.run({
      questions,
      profile: typeof args.profile === 'string' ? args.profile : '',
      name: typeof args.name === 'string' ? args.name : null,
      // The parent's own call id, so every child this spawn starts records the call it
      // answers on its capture (`app/subagent-recovery.js`).
      callId: typeof ctx.callId === 'string' ? ctx.callId : null,
      ...(maxModelCalls === undefined ? {} : { maxModelCalls }),
    });

    const agents = results.map((result) => ({
      name: result?.name ?? 'subagent',
      status: result?.status ?? SUBAGENT_STATUS.FAILED,
      summary: typeof result?.summary === 'string' ? result.summary : '',
    }));
    const answered = agents.filter((agent) => agent.status === SUBAGENT_STATUS.DONE).length;

    return JSON.stringify({
      status: answered === agents.length ? 'success' : 'partial',
      count: agents.length,
      answered,
      agents,
      // The single most useful field for the model: every child's answer, in question
      // order, so one chunk carries the whole fan-out.
      summary: agents.map((agent) => agent.summary).join('\n\n'),
    });
  },
});

export { definition, execute };
