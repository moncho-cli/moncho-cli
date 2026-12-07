import { randomBytes } from 'node:crypto';

import { PROTOCOL_VERSION } from './protocol.js';

/**
 * The nudelblase object — the shape half of the protocol (`noodles.md` §1).
 *
 * A nudelblase is a JSON Canvas `group` node extended with `conversation`, `assets`,
 * `state` and `config`. This module owns that shape and nothing else: the factories
 * build one, `normalizeNudelblase()` fills the defaults a lenient reader needs, and the
 * key sets below name what is **protocol** (every implementation must honour it) and
 * what is **view** (only the view that wrote it).
 *
 * It touches no filesystem, no clock and no network, so every rule here is provable on
 * a value.
 */

/**
 * The protocol version this build speaks (`noodles.md` §10).
 *
 * Declared in the protocol layer (`utils/nudelblase/protocol.js`), which owns the
 * protocol's own rules and imports nothing, and re-exported here so the shape module keeps
 * the one import its callers already use. The document a peer sends and the rule that judges
 * it therefore cannot drift apart.
 */
export { PROTOCOL_VERSION };

/**
 * Config keys every implementation must honour (`noodles.md` §1.2).
 *
 * `branchOf` rides here rather than in the view set because it is what lets a child
 * that is travelling alone still know where it came from (`noodles.md` §7).
 */
export const PROTOCOL_CONFIG_KEYS = ['agentUri', 'pollMs', 'autoPoll', 'branchOf'];

/** Config keys only the view that wrote them must honour. */
export const VIEW_CONFIG_KEYS = ['radius', 'layout', 'collapsed', 'locked', 'opacity'];

/**
 * The members a reply may not **change** (`noodles.md` §3.2).
 *
 * The holder owns identity and geometry, so an agent that wants a node moved or renamed
 * must ask (§6) rather than do it. `id` is deliberately **not** here: a reply must carry
 * the id of the object it answers, which is how a batch tells its entries apart. It names
 * the node; it does not get to renumber it.
 */
export const REPLY_RESERVED_KEYS = [
  'version', 'type', 'x', 'y', 'width', 'height', 'color', 'label',
];

export const MESSAGE_ROLES = ['user', 'agent', 'system'];
export const ASSET_SOURCES = ['agent', 'holder'];
export const PHASES = ['idle', 'working', 'error', 'unknown'];
export const QUERY_KINDS = ['fetch', 'match', 'branch'];
export const QUERY_STATES = ['requested', 'fulfilled', 'refused', 'unreachable'];

/** How a `fetch` query's bytes should reach the agent (`noodles.md` §6.1). */
export const QUERY_DELIVERIES = ['asset', 'upload', 'content'];

/** A nudelblase is a JSON Canvas container node, and that is the only type it may be. */
export const NODE_TYPE = 'group';

export const DEFAULT_POLL_MS = 3000;
export const MIN_POLL_MS = 250;
export const DEFAULT_WIDTH = 320;
export const DEFAULT_HEIGHT = 220;

const hex = (bytes) => randomBytes(bytes).toString('hex');

/** A fresh node id, in the `nud_` shape the protocol documents. */
export function nudelblaseId() {
  return `nud_${hex(4)}`;
}

/** A fresh message id — the identity that makes merging idempotent (§3.3). */
export function messageId() {
  return `m_${hex(4)}`;
}

/** A fresh asset id. */
export function assetId() {
  return `a_${hex(4)}`;
}

/** A fresh query id. */
export function queryId() {
  return `q_${hex(4)}`;
}

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const asText = (value) => (typeof value === 'string' ? value : '');
const asInt = (value, fallback) => (Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : fallback);
const asList = (value) => (Array.isArray(value) ? value : []);

/**
 * One message, normalised (`noodles.md` §1.3).
 *
 * `role` is forced into the three-word vocabulary; a peer with a richer internal one
 * maps onto it before sending and may carry the original in `meta`. `createdAt` is
 * informational and never used for ordering, so a message without one is left without
 * one — the holder stamps on merge if it cares.
 */
export function normalizeMessage(input = {}) {
  const source = isObject(input) ? input : {};
  const role = MESSAGE_ROLES.includes(source.role) ? source.role : 'agent';
  const message = {
    id: asText(source.id) || messageId(),
    role,
    text: asText(source.text),
  };
  if (typeof source.createdAt === 'string' && source.createdAt.trim()) message.createdAt = source.createdAt.trim();
  if (isObject(source.meta)) message.meta = { ...source.meta };
  return message;
}

/**
 * One asset, normalised (`noodles.md` §5).
 *
 * The protocol members are kept; the presentation members (`angle`, `distance`,
 * `width`, `height`) are gathered into a `view` sub-object, so a different view may
 * ignore or replace them without touching anything a peer depends on.
 */
export function normalizeAsset(input = {}) {
  const source = isObject(input) ? input : {};
  const asset = {
    id: asText(source.id) || assetId(),
    kind: asText(source.kind) || 'binary',
    uri: asText(source.uri),
    label: asText(source.label) || asText(source.uri),
    source: ASSET_SOURCES.includes(source.source) ? source.source : 'holder',
  };
  if (typeof source.createdAt === 'string' && source.createdAt.trim()) asset.createdAt = source.createdAt.trim();
  if (Number.isFinite(Number(source.bytes))) asset.bytes = Math.trunc(Number(source.bytes));
  if (typeof source.sha256 === 'string' && source.sha256.trim()) asset.sha256 = source.sha256.trim();

  const view = isObject(source.view) ? { ...source.view } : {};
  // A flat spelling is folded into `view`, so an older writer that put `angle` at the
  // top level keeps its hint instead of losing it.
  for (const key of ['angle', 'distance', 'width', 'height']) {
    if (source[key] !== undefined && view[key] === undefined) view[key] = source[key];
  }
  if (Object.keys(view).length) asset.view = view;
  return asset;
}

/**
 * One query, normalised (`noodles.md` §6).
 *
 * A query is what the agent asks the holder for: `fetch` bytes, `match` a pattern, or
 * `branch` the node. `content` is the holder's answer, and it is kept here because it is
 * the one member that carries the answer itself rather than a reference to it (§6.3).
 */
export function normalizeQuery(input = {}) {
  const source = isObject(input) ? input : {};
  const query = {
    id: asText(source.id) || queryId(),
    kind: QUERY_KINDS.includes(source.kind) ? source.kind : 'fetch',
    state: QUERY_STATES.includes(source.state) ? source.state : 'requested',
  };
  if (typeof source.uri === 'string' && source.uri.trim()) query.uri = source.uri.trim();
  if (typeof source.pattern === 'string' && source.pattern.trim()) query.pattern = source.pattern.trim();
  if (typeof source.why === 'string' && source.why.trim()) query.why = source.why.trim();
  // How the bytes should arrive, for a `fetch` (§6.1). Absent means `asset`, which is the
  // method that needs no route on the agent — so omitting it is the safe default.
  if (QUERY_DELIVERIES.includes(source.deliver)) query.deliver = source.deliver;
  // Where the holder may POST the bytes for `deliver: "upload"` (§6.1). Kept because a
  // query that named a route and lost it would leave the holder with no way to fulfil it.
  if (typeof source.uploadUri === 'string' && source.uploadUri.trim()) {
    query.uploadUri = source.uploadUri.trim();
  }
  // The answer itself (§6.3): the bytes of a `fetch`, the matches of a `match`.
  if (isObject(source.content)) query.content = { ...source.content };
  if (typeof source.detail === 'string' && source.detail.trim()) query.detail = source.detail.trim();
  return query;
}

/**
 * The `state` block, normalised (`noodles.md` §2).
 *
 * An absent phase reads as `unknown` rather than `idle`: "we have not been told" and
 * "the agent says it is waiting" are different facts, and a board that painted the
 * first as the second would show a bubble as ready when nobody has spoken.
 */
export function normalizeState(input = {}) {
  const source = isObject(input) ? input : {};
  const state = { phase: PHASES.includes(source.phase) ? source.phase : 'unknown' };
  if (typeof source.since === 'string' && source.since.trim()) state.since = source.since.trim();
  if (typeof source.detail === 'string' && source.detail.trim()) state.detail = source.detail.trim();
  return state;
}

/**
 * `config`, normalised (`noodles.md` §1.2).
 *
 * Protocol keys are kept as they are; view keys are kept too, because a view that
 * round-trips a document must not silently drop another view's hints. What the split
 * buys is the *validator*: a peer is never failed for a view key it does not know.
 */
export function normalizeConfig(input = {}) {
  const source = isObject(input) ? input : {};
  const config = {};
  for (const key of [...PROTOCOL_CONFIG_KEYS, ...VIEW_CONFIG_KEYS]) {
    if (source[key] !== undefined) config[key] = source[key];
  }
  // An unknown key is preserved rather than dropped: a newer peer's protocol key must
  // survive a round trip through an older one, or the protocol could never grow.
  for (const [key, value] of Object.entries(source)) {
    if (config[key] === undefined) config[key] = value;
  }
  if (config.pollMs !== undefined) {
    config.pollMs = Math.max(MIN_POLL_MS, asInt(config.pollMs, DEFAULT_POLL_MS));
  }
  if (config.autoPoll !== undefined) config.autoPoll = Boolean(config.autoPoll);
  return config;
}

/**
 * A whole nudelblase, normalised.
 *
 * Lenient by design: the holder merges leniently (`noodles.md` §11), so a peer that is
 * handed a document with a missing `assets` array gets an empty one rather than an
 * error. What is **not** lenient is `id` — a document without one is not a nudelblase
 * and `normalizeNudelblase()` refuses it, because every merge rule keys on identity.
 *
 * @param {object} input the document as it arrived
 * @returns {object} the normalised object
 * @throws {TypeError} when the input is not an object or carries no id
 */
export function normalizeNudelblase(input) {
  if (!isObject(input)) throw new TypeError('A nudelblase must be a JSON object.');
  const id = asText(input.id).trim();
  if (!id) throw new TypeError('A nudelblase must carry an id.');

  const object = {
    id,
    version: asText(input.version).trim() || PROTOCOL_VERSION,
    type: NODE_TYPE,
    x: asInt(input.x, 0),
    y: asInt(input.y, 0),
    width: asInt(input.width, DEFAULT_WIDTH),
    height: asInt(input.height, DEFAULT_HEIGHT),
    conversation: {
      messages: asList(input.conversation?.messages).map(normalizeMessage),
    },
    assets: asList(input.assets).map(normalizeAsset),
    state: normalizeState(input.state),
    config: normalizeConfig(input.config),
  };

  if (typeof input.color === 'string' && input.color.trim()) object.color = input.color.trim();
  if (typeof input.label === 'string' && input.label.trim()) object.label = input.label.trim();
  if (Array.isArray(input.query) && input.query.length) {
    object.query = input.query.map(normalizeQuery);
  }
  return object;
}

/**
 * A fresh nudelblase, for a holder creating one (`noodles.md` §7).
 *
 * `branchOf` is set here and nowhere else: a child is created with its parent named,
 * and the relation never changes afterwards.
 */
export function createNudelblase({
  id = nudelblaseId(),
  label = '',
  agentUri = '',
  pollMs = DEFAULT_POLL_MS,
  autoPoll = true,
  branchOf = null,
  x = 0,
  y = 0,
  width = DEFAULT_WIDTH,
  height = DEFAULT_HEIGHT,
  color = null,
  messages = [],
  assets = [],
  query = [],
  state = null,
} = {}) {
  const config = { agentUri, pollMs, autoPoll };
  if (branchOf) config.branchOf = String(branchOf);

  return normalizeNudelblase({
    id,
    version: PROTOCOL_VERSION,
    type: NODE_TYPE,
    x,
    y,
    width,
    height,
    ...(color ? { color } : {}),
    ...(label ? { label } : {}),
    conversation: { messages },
    assets,
    query,
    state: state || { phase: 'idle' },
    config,
  });
}
