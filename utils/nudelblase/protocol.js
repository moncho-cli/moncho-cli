/**
 * The protocol's own rules — version, compatibility, the channels and the HTTP binding
 * (`noodles.md` §4, §10).
 *
 * This module is the **protocol's own layer**, and it is deliberately isolated from moncho:
 * it imports nothing, so the protocol definition can be read, copied or reimplemented
 * without dragging an application along with it. The version below is the **protocol's**,
 * independent of any implementing application's release number: a peer must be able to tell
 * which protocol it is dealing with before it parses a single field, and an agent's own
 * semver is not that fact.
 *
 * `utils/nudelblase/model.js` imports this version rather than declaring its own, so the
 * document a peer sends and the rule that judges it cannot drift apart.
 *
 * Pure: a string in, a verdict out.
 */

/**
 * The protocol version this build speaks (`noodles.md` §10).
 *
 * It tracks `noodles.md`'s own header, because that document is what a client implements
 * against: a client reading `0.1.0` there must be handed `0.1.0` here, or the two disagree
 * about which protocol is in force.
 */
export const PROTOCOL_VERSION = '0.1.0';

/** The same version, under the name the protocol layer has always exported it by. */
export const PROTOCOL_VERSION_STRING = PROTOCOL_VERSION;

/** The `X-Nudelblase-Session` header, lower-cased as Node presents it (`noodles.md` §8). */
export const SESSION_HEADER = 'x-nudelblase-session';

/** The one media type the exchange speaks. */
export const MEDIA_TYPE = 'application/json';

/**
 * The status codes the exchange uses (`noodles.md` §4.2).
 *
 * Named rather than inlined so an implementation and its tests cannot disagree about
 * which number means what.
 */
export const STATUS = {
  OK: 200,
  NO_CONTENT: 204,
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  NOT_IMPLEMENTED: 501,
};

/**
 * The two channels, as data (`noodles.md` §4).
 *
 * A channel is a name, a direction and the rule that makes it work; keeping them here
 * means a peer can enumerate what it must implement rather than infer it from prose.
 */
export const CHANNELS = {
  exchange: {
    name: 'exchange',
    direction: 'holder -> agent',
    method: 'POST',
    mediaType: MEDIA_TYPE,
    reply: 'a partial nudelblase, or 204 for no change',
  },
  asset: {
    name: 'asset',
    direction: 'reader -> serving peer',
    method: 'GET',
    mediaType: 'any',
    reply: 'the bytes at the asset uri',
  },
};

/**
 * Read a version string into its three numbers, or `null` when it is not one.
 *
 * An unreadable version is `null` rather than a guess: `noodles.md` §10 says a version
 * that cannot be read is refused, so the caller needs to tell "absent" from "junk".
 */
export function parseVersion(text) {
  const value = typeof text === 'string' ? text.trim() : '';
  if (!value) return null;
  const match = value.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), text: value };
}

/** The major of a version string, or `null` when it cannot be read. */
export function versionMajor(text) {
  const parsed = parseVersion(text);
  return parsed ? parsed.major : null;
}

/**
 * Is a version still on the **pre-stability** line — a `0.x` (`noodles.md` §10)?
 *
 * While the major is `0` the protocol is concept work, and the minor is the breaking axis:
 * `0.1.0` and `0.2.0` are different protocols, not the same one with an extra field.
 */
export function isPreStable(text) {
  return versionMajor(text) === 0;
}

/**
 * Is a document's version compatible with this peer's?
 *
 * The rule has **two regimes**, and which one applies is decided by the reference version
 * (`noodles.md` §10):
 *
 *  - **while the major is `0`** — compatibility is decided on `major.minor`. A pre-1.0
 *    minor bump MAY break a peer, so `0.1.0` and `0.2.0` are not compatible and only a
 *    patch bump is additive.
 *  - **from `1.0.0` on** — compatibility is decided on the **major alone**. A minor or
 *    patch bump is additive: a new optional field, another asset kind, an extra guarantee,
 *    all ignorable by an older peer.
 *
 * Two cases are deliberately not refusals:
 *
 *  - **no version at all** — accepted, because a peer that predates versioning stays
 *    usable; the caller stamps it on arrival.
 *  - **a version with no numbers** — refused, because guessing what `"v2"` meant is how
 *    two peers silently disagree.
 *
 * @returns {{ok: boolean, code: string, stamp: boolean}}
 */
export function isCompatible(version, reference = PROTOCOL_VERSION_STRING) {
  if (version === undefined || version === null || String(version).trim() === '') {
    return { ok: true, code: 'UNVERSIONED', stamp: true };
  }
  const mine = parseVersion(reference);
  const theirs = parseVersion(version);
  if (!mine || !theirs) return { ok: false, code: 'UNREADABLE_VERSION', stamp: false };
  if (mine.major !== theirs.major) return { ok: false, code: 'MAJOR_MISMATCH', stamp: false };

  // Same major. While that major is `0` the minor is part of the identity, because a
  // pre-1.0 minor bump is allowed to break a peer; from `1.0.0` the minor is additive.
  if (mine.major === 0 && mine.minor !== theirs.minor) {
    return { ok: false, code: 'MINOR_MISMATCH', stamp: false };
  }
  return { ok: true, code: 'COMPATIBLE', stamp: false };
}

/**
 * Is this request body a batch (`noodles.md` §3.4)?
 *
 * A batch is an array of nudelblases. An empty array is a batch too — the honest answer
 * to it is an empty array, not a 400.
 */
export function isBatch(body) {
  return Array.isArray(body);
}

/**
 * The CORS headers an agent serving a browser holder must send (`noodles.md` §4.4).
 *
 * A web UI POSTs cross-origin, so the preflight and the response both need these. The
 * protocol names three headers a holder may send, and those are the floor — always
 * allowed, whatever the holder asks for.
 *
 * Beyond that floor the answer is **permissive on purpose**: `noodles.md` §3 asks an agent
 * that serves a browser to "send permissive CORS headers and rely on §9 for its actual
 * access control". A holder is free to send headers of its own — a board sending
 * `x-nudelblase-id` is the case that found this — and a fixed list does not merely refuse
 * them: the browser blocks the request *before it is sent*, so the holder sees a CORS
 * failure with no status at all and the agent logs nothing, because nothing arrived.
 * Reflecting what the preflight asked for is what stops the list becoming a whack-a-mole
 * of holder headers. It grants no access on its own: §9's token is the access control.
 *
 * @param {string} origin the holder's origin, or `*`
 * @param {string} requested the `Access-Control-Request-Headers` the preflight asked for
 * @returns {object} the headers
 */
export function corsHeaders(origin = '*', requested = '') {
  const floor = ['content-type', 'authorization', SESSION_HEADER];
  const asked = String(requested ?? '')
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  // Deduplicated and floor-first, so the header a browser reads is stable rather than
  // depending on the order the holder happened to list its own names in.
  const allowed = [...new Set([...floor, ...asked])];
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'POST, OPTIONS, GET',
    'access-control-allow-headers': allowed.join(', '),
    'access-control-max-age': '600',
  };
}
