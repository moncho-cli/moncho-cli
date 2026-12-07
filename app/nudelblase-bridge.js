import { createHash } from 'node:crypto';

import { MESSAGE_ROLES, normalizeMessage } from '../utils/nudelblase/model.js';

/**
 * The moncho bridge: a nudelblase on one side, a stored session on the other.
 *
 * A moncho conversation is a list of **chunks** (`{role, content, tool_calls,
 * tool_call_id}`) held in `agent/sessions/<id>/context.json`; a nudelblase holds
 * **messages** (`{id, role, text}`). The two are different shapes of the same thing, and
 * this module is the only place that translates between them.
 *
 * The translation is **deterministic**, and that is the whole point: a message id is
 * derived from the chunk's own role and content, so the same chunk always yields the same
 * id. That is what lets a stateless agent decide what the holder already has by
 * inspecting what it was handed (`noodles.md` §3.3) — the holder is the memory, and this
 * module is what makes the memory readable.
 *
 * Pure: chunks in, messages out. No filesystem, no clock, no network.
 */

/** The three-word vocabulary the protocol allows, mapped from moncho's own. */
const ROLE_TO_PROTOCOL = { user: 'user', assistant: 'agent', system: 'system' };

/** The reverse, for a message on its way into a window. */
const ROLE_TO_CHUNK = { user: 'user', agent: 'assistant', system: 'system' };

/**
 * The stable id of one message.
 *
 * Derived from the role and the text, plus an occurrence counter for the case where a
 * conversation really does say the same thing twice. The counter is what keeps the id
 * stable *and* distinct: an absolute chunk index would shift under a compaction, and an
 * id that moves is an id that makes every poll look like new work.
 */
export function messageIdFor(role, text, occurrence = 0) {
  const digest = createHash('sha256')
    .update(`${role}\u0000${text}\u0000${occurrence}`)
    .digest('hex')
    .slice(0, 12);
  return `m_${digest}`;
}

/**
 * A stored chunk list as protocol messages.
 *
 * A `tool` chunk carries no prose a peer needs — it is the result of a call the model
 * made, already summarised in the assistant message that asked for it — so it is skipped
 * rather than rendered. A `system` chunk is kept only when it is a real system message;
 * the compaction marker is moncho's own bookkeeping and is not conversation.
 */
export function chunksToMessages(chunks = []) {
  const list = Array.isArray(chunks) ? chunks : [];
  const seen = new Map();
  const messages = [];

  for (const chunk of list) {
    const role = ROLE_TO_PROTOCOL[chunk?.role];
    if (!role) continue;
    if (chunk.role === 'system' && chunk.compacted === true) continue;

    const text = typeof chunk.content === 'string' ? chunk.content : '';
    if (!text.trim()) continue;

    const key = `${role}\u0000${text}`;
    const occurrence = seen.get(key) ?? 0;
    seen.set(key, occurrence + 1);

    const message = { id: messageIdFor(role, text, occurrence), role, text };
    if (typeof chunk.at === 'string') message.createdAt = chunk.at;
    messages.push(message);
  }

  return messages;
}

/**
 * The messages a holder is missing.
 *
 * This is the whole reply mechanism: the agent computes what the holder does not have and
 * answers with exactly that. A holder that is already up to date therefore gets an empty
 * answer, which the endpoint turns into `204` (`noodles.md` §3.2) — so a repeated poll is
 * a no-op rather than a growing conversation.
 */
export function messagesMissingFrom(holderMessages = [], currentMessages = []) {
  const known = new Set(
    (Array.isArray(holderMessages) ? holderMessages : [])
      .map((message) => normalizeMessage(message).id),
  );
  return (Array.isArray(currentMessages) ? currentMessages : [])
    .filter((message) => !known.has(message.id));
}

/**
 * The user messages a request carries that the session has not seen yet.
 *
 * These are the prompts to run. A request that repeats a prompt already in the session
 * yields nothing, so a holder that re-POSTs the same object does not start the same work
 * twice — the idempotence rule reaching all the way back to the turn.
 */
export function newUserMessages(object, knownMessages = []) {
  const known = new Set((Array.isArray(knownMessages) ? knownMessages : []).map((message) => message.id));
  return (object?.conversation?.messages ?? [])
    .map(normalizeMessage)
    .filter((message) => message.role === 'user' && !known.has(message.id));
}

/**
 * Protocol messages as chunks for a window.
 *
 * Only the roles the window understands survive; a message whose role is not in the
 * three-word vocabulary cannot reach here, because `normalizeMessage()` has already
 * forced it into one.
 */
export function messagesToChunks(messages = []) {
  return (Array.isArray(messages) ? messages : [])
    .map(normalizeMessage)
    .map((message) => {
      const role = ROLE_TO_CHUNK[message.role];
      if (!role) return null;
      const chunk = { role, content: message.text };
      if (message.createdAt) chunk.at = message.createdAt;
      return chunk;
    })
    .filter(Boolean);
}

/**
 * Which session a nudelblase belongs to.
 *
 * The `X-Nudelblase-Session` header wins when it is sent (`noodles.md` §8), because a
 * holder that names a session is making a deliberate choice about which conversation it
 * wants. Without one the node's own `id` is used, so a board that never sends the header
 * still works — it just cannot point two nodes at one conversation.
 *
 * A value that could escape the sessions directory is refused rather than sanitised: a
 * silently rewritten id would open a *different* conversation than the one asked for.
 */
export function resolveSessionId(object, headerValue = null) {
  const candidate = String(headerValue ?? '').trim() || String(object?.id ?? '').trim();
  if (!candidate) return { ok: false, code: 'NO_SESSION_ID' };
  if (candidate.includes('/') || candidate.includes('\\') || candidate.includes('..')) {
    return { ok: false, code: 'UNSAFE_SESSION_ID' };
  }
  return { ok: true, id: candidate, source: headerValue ? 'header' : 'id' };
}

/**
 * The `state` a session reports (`noodles.md` §2).
 *
 * The phase is the agent's own report, never the holder's observation: `working` while a
 * turn is in flight, `idle` when the conversation is waiting for a person, and `error`
 * when the last turn failed. A holder that cannot reach the agent renders that locally
 * and must not write it here, because this object is handed back on the next poll.
 */
export function stateFromSession({ working = false, error = null, since = null, detail = null } = {}) {
  if (error) {
    return { phase: 'error', ...(since ? { since } : {}), detail: String(error) };
  }
  const phase = working ? 'working' : 'idle';
  // `detail` is the **activity** — what the agent is doing, not merely that it is busy
  // (`docs/protocol/nudelblase-activity`). It is only meaningful while working: an idle agent
  // has nothing to report, and a stale line would describe work that already ended.
  const shown = working && typeof detail === 'string' ? detail.trim() : '';
  return { phase, ...(since ? { since } : {}), ...(shown ? { detail: shown } : {}) };
}
/** The roles a peer may see, exported so a test can assert the vocabulary is closed. */
export const PROTOCOL_ROLES = [...MESSAGE_ROLES];
