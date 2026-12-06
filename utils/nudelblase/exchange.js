import {
  PROTOCOL_CONFIG_KEYS,
  REPLY_RESERVED_KEYS,
  normalizeAsset,
  normalizeMessage,
  normalizeNudelblase,
  normalizeRequest,
  normalizeState,
} from './model.js';

/**
 * The reply shape and the merge rules (`noodles.md` §3.2, §3.3).
 *
 * A reply is a **patch**: it carries only what changed, and merging it is **idempotent**
 * — an agent may answer with the same reply on consecutive polls, and applying it twice
 * must change nothing. That property is not a nicety: the holder polls, so a repeated
 * reply is the ordinary case rather than an edge one, and without idempotence every poll
 * would grow the conversation.
 *
 * The mechanism that makes it work is identity. Messages, assets and requests are keyed
 * by `id`, so a repeat is recognised and ignored rather than appended again. This is also
 * what lets a **stateless** agent do progressive work: it decides what to say by
 * inspecting what the holder already has, and the holder is the memory.
 *
 * Pure: two values in, a value out. No clock, no filesystem.
 */

/** A config key a reply may not set: the branch relation is fixed at creation (§7). */
export const REPLY_RESERVED_CONFIG_KEYS = ['branchOf'];

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const deepCopy = (value) => JSON.parse(JSON.stringify(value));
const asList = (value) => (Array.isArray(value) ? value : []);

/**
 * Merge one reply into one nudelblase, idempotently.
 *
 * The rules, in full:
 *
 *  - **messages are appended by `id`** — one whose id is already present is a repeat and
 *    is ignored, which is what stops a repeated reply growing the conversation;
 *  - **assets and requests are keyed by `id`** — an existing id is replaced, a new one is
 *    appended;
 *  - **`state` replaces** wholesale, because a phase is a fact about now;
 *  - **`config` merges key by key, protocol keys only** — a view key in a reply is not
 *    the agent's to set;
 *  - **reserved members are ignored** — the holder owns identity and geometry, so a reply
 *    that tries to move or renumber the node changes nothing.
 *
 * @param {object} object the nudelblase as the holder holds it
 * @param {object} reply the agent's patch
 * @returns {{object: object, changed: boolean, applied: object, ignored: string[]}} the
 *   merged object, whether anything actually moved, a count of what was taken, and the
 *   reserved members the reply tried to set
 */
export function mergeReply(object, reply) {
  const base = normalizeNudelblase(object);
  const next = deepCopy(base);
  const applied = { messages: 0, assets: 0, requests: 0, state: false, config: 0 };

  if (!isObject(reply)) return { object: next, changed: false, applied };

  // Messages: append by id. The identity is the whole rule — a reply that repeats itself
  // is the case the holder polls into, so it must be a no-op rather than a second copy.
  const knownMessages = new Set(next.conversation.messages.map((message) => message.id));
  for (const incoming of asList(reply.conversation?.messages)) {
    const message = normalizeMessage(incoming);
    if (knownMessages.has(message.id)) continue;
    knownMessages.add(message.id);
    next.conversation.messages.push(message);
    applied.messages += 1;
  }

  // Assets: keyed by id, so a changed asset replaces the one it names.
  const assets = new Map(next.assets.map((asset) => [asset.id, asset]));
  for (const incoming of asList(reply.assets)) {
    const asset = normalizeAsset(incoming);
    assets.set(asset.id, asset);
    applied.assets += 1;
  }
  next.assets = [...assets.values()];

  // Requests: the same rule as assets, because a request is a thing with a lifecycle.
  if (Array.isArray(reply.requests)) {
    const requests = new Map(asList(next.requests).map((request) => [request.id, request]));
    for (const incoming of reply.requests) {
      const request = normalizeRequest(incoming);
      requests.set(request.id, request);
      applied.requests += 1;
    }
    next.requests = [...requests.values()];
  }

  // State replaces: a phase is a fact about now, not a history.
  if (isObject(reply.state)) {
    next.state = normalizeState(reply.state);
    applied.state = true;
  }

  // Config merges key by key, and only for protocol keys. A reserved config key (the
  // branch relation) is the holder's, so a reply that sets it changes nothing.
  if (isObject(reply.config)) {
    for (const key of PROTOCOL_CONFIG_KEYS) {
      if (REPLY_RESERVED_CONFIG_KEYS.includes(key)) continue;
      if (reply.config[key] === undefined) continue;
      if (key === 'pollMs') {
        const value = Number(reply.config[key]);
        if (!Number.isFinite(value)) continue;
      }
      next.config[key] = reply.config[key];
      applied.config += 1;
    }
  }

  // A reserved member in a reply is ignored rather than refused: the holder is sovereign,
  // and a lenient merge is what §11 asks of it. `next` was copied from the holder's own
  // object, so a reply's value never reached it — but the keys are named here so the rule
  // is *observable*, which is what lets a test prove the holder stayed sovereign.
  const ignored = REPLY_RESERVED_KEYS.filter((key) => reply[key] !== undefined);

  const changed = applied.messages > 0 || applied.assets > 0 || applied.requests > 0
    || applied.state || applied.config > 0;
  return { object: next, changed, applied, ignored };
}

/**
 * Does this reply carry nothing to merge?
 *
 * The honest answer to a reply with nothing in it is `204`, not a patch that says
 * nothing — so an agent with nothing to say need not invent one (`noodles.md` §3.2).
 */
export function replyIsEmpty(reply) {
  if (!isObject(reply)) return true;
  if (asList(reply.conversation?.messages).length) return false;
  if (asList(reply.assets).length) return false;
  if (asList(reply.requests).length) return false;
  if (isObject(reply.state)) return false;
  if (isObject(reply.config) && Object.keys(reply.config).length) return false;
  return true;
}

/**
 * Build the reply a holder merges, from the parts an agent has to say.
 *
 * A convenience for an agent: it names the object, so a reply that names the wrong node
 * is caught here rather than corrupting a board.
 */
export function buildReply(id, parts = {}) {
  const reply = { id: String(id) };
  if (Array.isArray(parts.messages) && parts.messages.length) {
    reply.conversation = { messages: parts.messages.map(normalizeMessage) };
  }
  if (Array.isArray(parts.assets) && parts.assets.length) reply.assets = parts.assets.map(normalizeAsset);
  if (Array.isArray(parts.requests) && parts.requests.length) reply.requests = parts.requests.map(normalizeRequest);
  if (parts.state) reply.state = normalizeState(parts.state);
  if (parts.config) reply.config = { ...parts.config };
  return reply;
}
