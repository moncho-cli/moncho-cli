import {
  ASSET_SOURCES,
  MESSAGE_ROLES,
  NODE_TYPE,
  PHASES,
  PROTOCOL_CONFIG_KEYS,
  QUERY_DELIVERIES,
  QUERY_KINDS,
  QUERY_STATES,
  REPLY_RESERVED_KEYS,
} from './model.js';
import { REPLY_RESERVED_CONFIG_KEYS } from './exchange.js';
import { isCompatible, PROTOCOL_VERSION_STRING } from './protocol.js';

/**
 * The conformance suite (`noodles.md` §11).
 *
 * Validation is the **agent's** job: the holder merges leniently, so calling
 * `validateReply()` before answering is the only place a defect becomes visible before it
 * reaches a board. That asymmetry is deliberate — a holder that refused a slightly odd
 * document would strand a conversation, while an agent that ships a broken patch corrupts
 * one.
 *
 * Every issue carries a `path` (`assets[2].uri`) and a `severity`:
 *
 *  - **error** fails the document;
 *  - **warning** reports something suspicious — a duplicate id, a `blob:` URI, a `kind`
 *    that contradicts the URI — without refusing it.
 *
 * Pure: a value in, a result out.
 */

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const asList = (value) => (Array.isArray(value) ? value : []);
const asText = (value) => (typeof value === 'string' ? value : '');

/** One issue, in the shape every validator answers with. */
function issue(severity, code, path, message) {
  return { severity, code, path, message };
}

/** The result shape: `ok` is true only when nothing reached error severity. */
function result(issues) {
  const errors = issues.filter((entry) => entry.severity === 'error');
  const warnings = issues.filter((entry) => entry.severity === 'warning');
  return { ok: errors.length === 0, errors, warnings, issues };
}

/**
 * Is this a URI a peer can actually fetch?
 *
 * `blob:` is refused because it is scoped to the document that created it, so no other
 * peer can resolve one (`noodles.md` §5). A relative URI is fine — it resolves against
 * the serving peer's origin.
 */
export function isFetchableUri(uri) {
  const text = asText(uri).trim();
  if (!text) return false;
  if (/^blob:/i.test(text)) return false;
  return true;
}

/** True when a URI is the `localhost` trap: it resolves to the *reader's* host. */
export function isLocalhostUri(uri) {
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(asText(uri).trim());
}

/**
 * True when a URI inlines its bytes (`data:`), so the payload travels in the document.
 *
 * Inline is legal and useful — it needs no serving peer — but the document is POSTed in full
 * on every poll (§3), so a large inline asset is re-sent on every poll. A peer SHOULD mask it
 * instead (§5.3): publish the bytes at a byte route and name them by digest.
 */
export function isInlineDataUri(uri) {
  return /^data:/i.test(asText(uri).trim());
}

/** How large an inline payload may be before masking it is worth it (§5.3). */
export const INLINE_ASSET_WARN_BYTES = 4096;

/**
 * True when a `sha256:` URI's digest disagrees with the asset's `sha256` member, which would
 * make the asset unverifiable and therefore unreachable (§5.3).
 */
export function digestUriDisagrees(uri, sha256) {
  const match = /^sha256:([0-9a-f]{64})$/i.exec(asText(uri).trim());
  if (!match) return false;
  const declared = asText(sha256).trim().toLowerCase();
  if (!declared) return false;
  return declared !== match[1].toLowerCase();
}

/** One message, checked against the three-word vocabulary (§1.3). */
export function validateOneMessage(message, path = 'message') {
  const issues = [];
  if (!isObject(message)) {
    return result([issue('error', 'NOT_AN_OBJECT', path, 'A message must be an object.')]);
  }
  if (!asText(message.id).trim()) issues.push(issue('error', 'MISSING_ID', `${path}.id`, 'A message must carry an id.'));
  if (!MESSAGE_ROLES.includes(message.role)) {
    issues.push(issue('error', 'UNKNOWN_ROLE', `${path}.role`,
      `A message role must be one of ${MESSAGE_ROLES.join(', ')}; got ${JSON.stringify(message.role)}.`));
  }
  if (typeof message.text !== 'string') {
    issues.push(issue('error', 'MISSING_TEXT', `${path}.text`, 'A message must carry text.'));
  }
  return result(issues);
}

/** Every asset, checked against the asset rules (§5). */
export function validateAssets(assets = []) {
  const issues = [];
  const seen = new Set();
  asList(assets).forEach((asset, index) => {
    const path = `assets[${index}]`;
    if (!isObject(asset)) {
      issues.push(issue('error', 'NOT_AN_OBJECT', path, 'An asset must be an object.'));
      return;
    }
    const id = asText(asset.id).trim();
    if (!id) issues.push(issue('error', 'MISSING_ID', `${path}.id`, 'An asset must carry an id.'));
    else if (seen.has(id)) {
      issues.push(issue('warning', 'DUPLICATE_ID', `${path}.id`, `The asset id ${id} appears more than once.`));
    } else seen.add(id);

    const uri = asText(asset.uri).trim();
    if (!uri) issues.push(issue('error', 'MISSING_URI', `${path}.uri`, 'An asset must carry a uri.'));
    else if (!isFetchableUri(uri)) {
      issues.push(issue('warning', 'UNFETCHABLE_URI', `${path}.uri`,
        'A blob: URI is scoped to the document that created it, so no other peer can fetch it.'));
    } else if (isLocalhostUri(uri)) {
      issues.push(issue('warning', 'LOCALHOST_URI', `${path}.uri`,
        'A localhost URI resolves to the reader\'s host, which is rarely the serving peer\'s.'));
    } else if (isInlineDataUri(uri) && uri.length > INLINE_ASSET_WARN_BYTES) {
      issues.push(issue('warning', 'INLINE_ASSET', `${path}.uri`,
        `An inline data: URI of ${uri.length} characters travels in the document on every poll. `
        + 'Publish the bytes at a byte route and name them by digest instead (§5.3).'));
    }

    if (digestUriDisagrees(uri, asset.sha256)) {
      issues.push(issue('warning', 'DIGEST_MISMATCH', `${path}.sha256`,
        'The sha256: uri and the sha256 member name different bytes, so the asset cannot be verified.'));
    }

    if (asset.source !== undefined && !ASSET_SOURCES.includes(asset.source)) {
      issues.push(issue('error', 'UNKNOWN_SOURCE', `${path}.source`,
        `An asset source must be one of ${ASSET_SOURCES.join(', ')}.`));
    }
    if (asset.kind && uri && contradictsKind(asset.kind, uri)) {
      issues.push(issue('warning', 'KIND_CONTRADICTS_URI', `${path}.kind`,
        `The kind ${JSON.stringify(asset.kind)} does not look like the uri ${JSON.stringify(uri)}.`));
    }
  });
  return result(issues);
}

/** A cheap contradiction check: a file extension that plainly disagrees with the kind. */
function contradictsKind(kind, uri) {
  const extension = asText(uri).split('?')[0].split('#')[0].split('.').pop()?.toLowerCase() ?? '';
  if (!extension || extension.length > 5) return false;
  const families = {
    image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'bmp'],
    pdf: ['pdf'],
    video: ['mp4', 'webm', 'mov', 'mkv', 'avi'],
    text: ['txt', 'md', 'csv', 'json', 'yaml', 'yml', 'log'],
  };
  const family = families[kind];
  if (!family) return false;
  return !family.includes(extension);
}

/** Every query, checked against the query rules (§6). */
export function validateQueries(queries = []) {
  const issues = [];
  const seen = new Set();
  asList(queries).forEach((query, index) => {
    const path = `query[${index}]`;
    if (!isObject(query)) {
      issues.push(issue('error', 'NOT_AN_OBJECT', path, 'A query must be an object.'));
      return;
    }
    const id = asText(query.id).trim();
    if (!id) issues.push(issue('error', 'MISSING_ID', `${path}.id`, 'A query must carry an id.'));
    else if (seen.has(id)) {
      issues.push(issue('warning', 'DUPLICATE_ID', `${path}.id`, `The query id ${id} appears more than once.`));
    } else seen.add(id);

    if (!QUERY_KINDS.includes(query.kind)) {
      issues.push(issue('error', 'UNKNOWN_KIND', `${path}.kind`,
        `A query kind must be one of ${QUERY_KINDS.join(', ')}.`));
    }
    if (query.state !== undefined && !QUERY_STATES.includes(query.state)) {
      issues.push(issue('error', 'UNKNOWN_STATE', `${path}.state`,
        `A query state must be one of ${QUERY_STATES.join(', ')}.`));
    }
    // The subject is required of the **ask**, not of the answer. A holder answering a fetch
    // sends `{id, state, content}` and has no reason to repeat the `uri` it was asked about —
    // requiring it there would refuse every answer, which is what this rule did until a probe
    // caught it. So the check is on a query that is still asking (`requested`, the default).
    const asking = (query.state ?? 'requested') === 'requested';
    if (asking && query.kind === 'fetch' && !asText(query.uri).trim()) {
      issues.push(issue('error', 'MISSING_URI', `${path}.uri`, 'A fetch query must name the uri to fetch.'));
    }
    if (asking && query.kind === 'match' && !asText(query.pattern).trim()) {
      issues.push(issue('error', 'MISSING_PATTERN', `${path}.pattern`, 'A match query must name the pattern to search for.'));
    }
    if (query.deliver !== undefined && !QUERY_DELIVERIES.includes(query.deliver)) {
      issues.push(issue('error', 'UNKNOWN_DELIVERY', `${path}.deliver`,
        `A delivery must be one of ${QUERY_DELIVERIES.join(', ')}.`));
    }
    // `content` is the holder's answer, so it may not ride a query nobody has answered yet
    // (§6.3): a `requested` query carrying bytes is a peer that has confused the two halves.
    if (query.content !== undefined && query.state === 'requested') {
      issues.push(issue('error', 'CONTENT_BEFORE_ANSWER', `${path}.content`,
        'A query in state "requested" must not carry content.'));
    }
  });
  return result(issues);
}

/**
 * A whole nudelblase, including the version check (§1, §10).
 *
 * A document with **no** version is accepted and the caller stamps it on arrival, so a
 * peer that predates versioning stays usable instead of becoming unreadable.
 */
export function validateNudelblase(input, { reference = PROTOCOL_VERSION_STRING } = {}) {
  const issues = [];
  if (!isObject(input)) {
    return result([issue('error', 'NOT_AN_OBJECT', '', 'A nudelblase must be a JSON object.')]);
  }

  if (!asText(input.id).trim()) issues.push(issue('error', 'MISSING_ID', 'id', 'A nudelblase must carry an id.'));

  const version = isCompatible(input.version, reference);
  if (!version.ok) {
    issues.push(issue('error', version.code, 'version',
      `The document declares version ${JSON.stringify(input.version)}, which this peer cannot speak.`));
  }

  if (input.type !== undefined && input.type !== NODE_TYPE) {
    issues.push(issue('error', 'WRONG_TYPE', 'type', `A nudelblase must be a JSON Canvas ${NODE_TYPE} node.`));
  }

  if (!isObject(input.conversation)) {
    issues.push(issue('error', 'MISSING_CONVERSATION', 'conversation', 'A nudelblase must carry a conversation.'));
  } else {
    const messages = input.conversation.messages;
    if (!Array.isArray(messages)) {
      issues.push(issue('error', 'MISSING_MESSAGES', 'conversation.messages', 'A conversation must carry a messages array.'));
    } else {
      const seen = new Set();
      messages.forEach((message, index) => {
        issues.push(...validateOneMessage(message, `conversation.messages[${index}]`).issues);
        const id = asText(message?.id).trim();
        if (!id) return;
        if (seen.has(id)) {
          issues.push(issue('warning', 'DUPLICATE_ID', `conversation.messages[${index}].id`,
            `The message id ${id} appears more than once; merging keys on it.`));
        } else seen.add(id);
      });
    }
  }

  if (!isObject(input.config)) {
    issues.push(issue('error', 'MISSING_CONFIG', 'config', 'A nudelblase must carry a config.'));
  } else if (!asText(input.config.agentUri).trim()) {
    issues.push(issue('warning', 'MISSING_AGENT_URI', 'config.agentUri',
      'Without an agentUri there is no agent to exchange with; the node cannot work yet.'));
  }

  if (input.state !== undefined) {
    if (!isObject(input.state) || !PHASES.includes(input.state.phase)) {
      issues.push(issue('error', 'UNKNOWN_PHASE', 'state.phase',
        `A state phase must be one of ${PHASES.join(', ')}.`));
    }
  }

  issues.push(...validateAssets(input.assets).issues);
  issues.push(...validateQueries(input.query).issues);
  return result(issues);
}

/**
 * An agent's answer, **before** sending it (§3.2, §11).
 *
 * The reserved members are errors here rather than warnings: an agent that tries to move
 * or renumber the holder's node has misunderstood the protocol, and the holder would
 * silently ignore it — so the agent is told instead.
 */
export function validateReply(reply) {
  const issues = [];
  if (!isObject(reply)) {
    return result([issue('error', 'NOT_AN_OBJECT', '', 'A reply must be a JSON object.')]);
  }

  for (const key of REPLY_RESERVED_KEYS) {
    if (reply[key] !== undefined) {
      issues.push(issue('error', 'RESERVED_KEY', key,
        `A reply may not set ${key}; the holder owns identity and geometry.`));
    }
  }

  if (isObject(reply.config)) {
    for (const key of REPLY_RESERVED_CONFIG_KEYS) {
      if (reply.config[key] !== undefined) {
        issues.push(issue('error', 'RESERVED_CONFIG_KEY', `config.${key}`,
          `A reply may not set config.${key}; it is fixed at creation.`));
      }
    }
    for (const key of Object.keys(reply.config)) {
      if (!PROTOCOL_CONFIG_KEYS.includes(key)) {
        issues.push(issue('warning', 'NON_PROTOCOL_CONFIG', `config.${key}`,
          `${key} is not a protocol config key, so a holder is free to ignore it.`));
      }
    }
  }

  if (reply.conversation !== undefined) {
    if (!isObject(reply.conversation)) {
      issues.push(issue('error', 'MISSING_CONVERSATION', 'conversation', 'A conversation patch must be an object.'));
    } else {
      asList(reply.conversation.messages).forEach((message, index) => {
        issues.push(...validateOneMessage(message, `conversation.messages[${index}]`).issues);
      });
    }
  }

  if (reply.state !== undefined) {
    if (!isObject(reply.state) || !PHASES.includes(reply.state.phase)) {
      issues.push(issue('error', 'UNKNOWN_PHASE', 'state.phase',
        `A state phase must be one of ${PHASES.join(', ')}.`));
    }
  }

  issues.push(...validateAssets(reply.assets).issues);
  issues.push(...validateQueries(reply.query).issues);
  return result(issues);
}

/** Throw on an invalid document, with the errors named. */
export function assertValid(validation, label = 'nudelblase') {
  if (validation?.ok) return validation;
  throw new Error(describeResult(validation, label));
}

/** One printable line per issue, for a log or a console. */
export function describeResult(validation, label = 'nudelblase') {
  const lines = [`${label}: ${validation?.ok ? 'valid' : 'invalid'}`];
  for (const entry of validation?.issues ?? []) {
    lines.push(`  [${entry.severity}] ${entry.path || '(root)'}: ${entry.message}`);
  }
  return lines.join('\n');
}
