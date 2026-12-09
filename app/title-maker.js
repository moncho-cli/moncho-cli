import { buildTitleMessages, parseTitleAnswer } from '../utils/session-title.js';

/**
 * The one-off provider call that names a conversation (`docs/interface/session-title`).
 *
 * The title is derived from the **first user message**, and it is asked of the model because a
 * good title is a reading of intent no rule can compute. It goes through the injected
 * `callModel` seam, so it is metered and a stub drives the whole path in tests, in the same
 * shape `app/compaction-runner.js#createSummaryCallModel` uses. Unlike those calls it opts out
 * of the agent system prompt (`systemPrompt: false`): the title call is not the agent answering,
 * and handing it the agent's prompt would invite it to answer *as* the agent.
 *
 * It **never throws**. A title is a convenience, and a session must not fail to start because a
 * provider was slow, refused or answered with junk — a failed call answers `null`, and the
 * caller leaves the record and the window title exactly as they were.
 *
 * @param {object} options
 * @param {Function} options.callModel `(messages, options) => Promise<response>` — the
 *   provider seam (`api/ollama.js#callOllama` shaped, its `message.content` read out)
 * @param {Function} [options.log] a line sink for the failure, so a silent `null` is not
 *   the only trace
 * @returns {(firstMessage: string, options?: object) => Promise<string|null>}
 */
export function createTitleMaker({ callModel = null, log = () => {} } = {}) {
  return async function makeTitle(firstMessage, { signal = null } = {}) {
    const text = String(firstMessage ?? '').trim();
    // Nothing to name: a session whose first message is blank has no subject yet, and
    // asking would only spend a call to be told so.
    if (!text) return null;
    if (typeof callModel !== 'function') return null;

    try {
      const response = await callModel(buildTitleMessages(text), { signal, systemPrompt: false });
      const content = typeof response === 'string' ? response : response?.message?.content;
      return parseTitleAnswer(content);
    } catch (error) {
      // Reported, never thrown: the title is an extra, and the turn it rides on is not.
      log(`[Session] Could not derive a title: ${error?.message ?? String(error)}`);
      return null;
    }
  };
}
