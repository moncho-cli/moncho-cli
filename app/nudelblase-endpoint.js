import http from 'node:http';

import {
  buildReply,
  mergeReply,
  replyIsEmpty,
} from '../utils/nudelblase/exchange.js';
import {
  MEDIA_TYPE,
  SESSION_HEADER,
  STATUS,
  corsHeaders,
  isBatch,
} from '../utils/nudelblase/protocol.js';
import { describeResult, validateNudelblase, validateReply } from '../utils/nudelblase/validate.js';
import {
  chunksToMessages,
  messagesMissingFrom,
  newUserMessages,
  resolveSessionId,
  stateFromSession,
} from './nudelblase-bridge.js';
import { clearOutbox, readOutbox, writeBoard } from '../utils/nudelblase-store.js';
/**
 * The nudelblase endpoint — moncho as a protocol **agent** (`noodles.md` §3, §11).
 *
 * The endpoint is a **polling view over a stored session plus an injection point**. It
 * holds no conversation of its own: the session record is the truth, and every answer is
 * computed from it. That is what makes the endpoint and disk discovery the same thing —
 * a peer reading `agent/sessions/<id>/context.json` sees exactly what a peer polling this
 * endpoint is told.
 *
 * The exchange is the protocol's, not a new one:
 *
 *  - the holder POSTs a whole nudelblase (or an array of them);
 *  - the endpoint answers with a **partial** nudelblase carrying the messages the holder
 *    is missing, or `204` when there is nothing to add;
 *  - a new user message is **injected** into the running conversation through the seam it
 *    is given, and the reply says `state: working` — the result arrives on a later poll,
 *    which is what the holder is doing anyway.
 *
 * Nothing here reaches into the model path: the endpoint never calls a provider. It hands
 * a prompt to the loop and reads the session back, so the agent's own behaviour is
 * untouched.
 */

/**
 * The default port: `null` means "do not listen", so the endpoint is opt-in and a
 * session that never asked for one never opens a socket. `0` is a real request for an
 * ephemeral port, which is what a test wants.
 */
export const DEFAULT_PORT = null;

/** The largest body the endpoint will read, so a peer cannot exhaust memory. */
export const MAX_BODY_BYTES = 8 * 1024 * 1024;

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Read a request body, bounded. Answers `null` when the cap is exceeded. */
function readBody(request, { maxBytes = MAX_BODY_BYTES } = {}) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let stopped = false;

    request.on('data', (piece) => {
      if (stopped) return;
      size += piece.length;
      if (size > maxBytes) {
        stopped = true;
        resolve({ ok: false, code: 'TOO_LARGE' });
        return;
      }
      chunks.push(piece);
    });
    request.on('end', () => {
      if (stopped) return;
      resolve({ ok: true, text: Buffer.concat(chunks).toString('utf-8') });
    });
    request.on('error', () => {
      if (stopped) return;
      stopped = true;
      resolve({ ok: false, code: 'READ_FAILED' });
    });
  });
}

/** Write one JSON answer, with the CORS headers a browser holder needs (§4.4). */
function sendJson(response, status, payload) {
  const body = payload === undefined ? '' : `${JSON.stringify(payload, null, 2)}\n`;
  const headers = {
    'content-type': MEDIA_TYPE,
    'content-length': Buffer.byteLength(body),
    ...corsHeaders(),
  };
  response.writeHead(status, headers);
  response.end(body);
}

/**
 * Merge the holder's answers onto the agent's outstanding queries (`noodles.md` §6).
 *
 * The agent's own list is the spine: a query it asked stays in the reply until the holder
 * answers it, and the holder's answer is what carries `state` and `content`. A query the
 * agent never asked is not adopted — the reply is the agent's voice, and the holder speaks
 * by answering, not by adding asks of its own.
 *
 * @param {object[]} asked the queries the agent has outstanding, from its own outbox
 * @param {object[]} answered the queries as the holder last sent them back
 * @returns {object[]} the agent's queries, each carrying the holder's answer when there is one
 */
function mergeQueryAnswers(asked, answered) {
  const byId = new Map(
    (Array.isArray(answered) ? answered : [])
      .filter((entry) => isObject(entry) && entry.id)
      .map((entry) => [String(entry.id), entry]),
  );
  return (Array.isArray(asked) ? asked : []).map((query) => {
    const answer = byId.get(String(query.id));
    if (!answer) return query;
    // The answer's state and content win; the ask itself (kind, uri, deliver, why) is the
    // agent's, and a holder that echoed it back differently does not get to rewrite it.
    return {
      ...query,
      ...(answer.state ? { state: answer.state } : {}),
      ...(isObject(answer.content) ? { content: answer.content } : {}),
      ...(typeof answer.detail === 'string' && answer.detail.trim() ? { detail: answer.detail.trim() } : {}),
    };
  });
}

/** `204` carries no body at all — that is what makes it "nothing to add". */
function sendNoContent(response) {
  response.writeHead(STATUS.NO_CONTENT, corsHeaders());
  response.end();
}

/**
 * Write one asset's bytes, with the CORS headers a browser view needs (`noodles.md` §5.1).
 *
 * The `Content-Type` comes from the asset's `kind` when that kind is a media type, so a
 * `<img src>` renders rather than downloads; anything else is served as an opaque download.
 */
function sendBytes(response, bytes, kind) {
  const type = /^[a-z]+\/[\w.+-]+$/i.test(String(kind ?? '')) ? kind : 'application/octet-stream';
  response.writeHead(STATUS.OK, {
    'content-type': type,
    'content-length': bytes.length,
    ...corsHeaders(),
  });
  response.end(bytes);
}

/**
 * Build the endpoint.
 *
 * Every seam is injected, so the whole exchange is provable without a socket, a provider
 * or a session on disk:
 *
 *  - `loadSession(id)` reads a stored conversation back (the real one is
 *    `utils/session-store.js#loadSession`);
 *  - `inject(prompt, { sessionId })` hands a new user message to the running
 *    conversation and answers whether it was taken;
 *  - `isWorking(sessionId)` reports whether a turn is in flight for that session;
 *  - `lastError(sessionId)` reports the last turn's failure, if there was one;
 *  - `authorize(request)` decides whether the caller may speak to this endpoint (§9).
 */
export function createNudelblaseEndpoint({
  loadSession,
  inject = null,
  isWorking = () => false,
  lastError = () => null,
  authorize = () => ({ ok: true }),
  log = () => {},
  maxBodyBytes = MAX_BODY_BYTES,
  // The board, on disk, between this process and the bubble it spawns
  // (`utils/nudelblase-store.js`). Injected so the exchange is provable without a filesystem.
  writeBoard = null,
  readOutbox = () => ({ assets: [], query: [] }),
  clearOutbox = null,
  // The inbox half (`noodles.md` §6.3): consumes a query the holder answered. Injected so the
  // consumption is provable without a filesystem, like the store above.
  collectAnswers = null,
  // What the agent is doing right now, for `state.detail` (`utils/nudelblase-activity`).
  // Injected so the exchange is provable without a filesystem, like the store above.
  readActivity = null,
  // Where a published asset's bytes are, for the byte route (`noodles.md` §5.1). Injected so
  // the route is provable without a filesystem, like the store above.
  serveAsset = null,
} = {}) {
  if (typeof loadSession !== 'function') {
    throw new TypeError('createNudelblaseEndpoint needs a loadSession(id) function.');
  }

  /** The messages a stored session currently holds, or `[]` when there is none. */
  const currentMessages = (sessionId) => {
    try {
      const session = loadSession(sessionId);
      return chunksToMessages(session?.chunks ?? []);
    } catch (error) {
      // A session that does not exist yet is the ordinary first-poll case, not a failure:
      // the holder is asking about a conversation nobody has started.
      if (error?.code === 'NOT_FOUND') return [];
      log(`[Nudelblase] could not read session ${sessionId}: ${error?.message ?? error}`);
      return [];
    }
  };

  /**
   * One nudelblase in, one reply out.
   *
   * The reply is computed from the session, never from the request alone: the holder's
   * own copy is used only to decide what it is *missing*, which is what makes the answer
   * idempotent and lets a stateless agent do progressive work.
   */
  const answerOne = (object, headerValue) => {
    const validation = validateNudelblase(object);
    if (!validation.ok) {
      return { status: STATUS.BAD_REQUEST, body: { error: 'INVALID_NUDELBLASE', detail: describeResult(validation) } };
    }

    const resolved = resolveSessionId(object, headerValue);
    if (!resolved.ok) {
      return { status: STATUS.BAD_REQUEST, body: { error: resolved.code } };
    }
    const sessionId = resolved.id;

    // The board is recorded **before** the prompt is handed over, so the bubble reads the
    // board as it was on the turn that started — not as it was when the process booted. This
    // is what stops an agent asked "what assets are in the nudelblase?" from going to look in
    // the project folder: the answer is on disk, and `read_nudelblase` reads it.
    if (typeof writeBoard === 'function') {
      try {
        writeBoard(sessionId, object);
      } catch (error) {
        log(`[Nudelblase] could not record the board for ${sessionId}: ${error?.message ?? error}`);
      }
    }

    const stored = currentMessages(sessionId);
    const holderMessages = object.conversation?.messages ?? [];

    // A prompt the session has not seen is new work; one it has seen is a repeat, and a
    // repeat must not start the same turn twice (`noodles.md` §3.3).
    const fresh = newUserMessages(object, stored);
    let injected = 0;
    for (const message of fresh) {
      if (typeof inject !== 'function') break;
      const taken = inject(message.text, { sessionId, messageId: message.id });
      if (taken) injected += 1;
    }

    // The reply carries what the holder lacks. After an injection the session has not
    // moved yet — the turn is only now starting — so the answer is the state, not prose.
    const missing = messagesMissingFrom(holderMessages, currentMessages(sessionId));
    const working = Boolean(isWorking(sessionId)) || injected > 0;
    const error = lastError(sessionId);

    // Assets the agent produced, delivered on the poll that follows the turn that made them.
    // Only when no turn is in flight: an asset is finished work, and handing one over
    // mid-turn would deliver a file the agent is still writing.
    let produced = [];
    let queries = [];
    try {
      const outbox = readOutbox(sessionId) ?? {};
      // Assets are **delivery**: handed over once, and only when no turn is in flight, because
      // an asset is finished work and mid-turn would deliver a file still being written.
      if (!working) produced = outbox.assets ?? [];
      // Queries are **state**: they ride every poll until the holder answers them, so the
      // holder can always see what the agent is waiting for (`noodles.md` §6). Clearing them
      // with the assets would lose an ask the agent has not been answered on.
      queries = mergeQueryAnswers(outbox.query ?? [], object.query ?? []);
    } catch (err) {
      log(`[Nudelblase] could not read the outbox for ${sessionId}: ${err?.message ?? err}`);
    }

    // The inbox half (`noodles.md` §6.1, §6.3). A query the holder answered is consumed here:
    // the bytes are written into the session folder and a **reference** is injected, never the
    // payload — a large file injected whole would be re-sent on every later model call.
    // Deterministic: no model call, because the holder already decided what to send.
    let answered = { saved: [], messages: [] };
    if (typeof collectAnswers === 'function') {
      try {
        answered = collectAnswers(sessionId, { queries }) ?? answered;
      } catch (err) {
        log(`[Nudelblase] could not collect the answers for ${sessionId}: ${err?.message ?? err}`);
      }
    }
    for (const entry of answered.messages ?? []) {
      if (typeof inject !== 'function') break;
      // A stable id derived from the query, so a poll that repeats the same answer does not
      // inject the same note twice (`noodles.md` §3.3).
      const taken = inject(entry.text, { sessionId, messageId: `inbox_${entry.queryId}` });
      if (taken) injected += 1;
    }

    // What the agent is doing, not merely that it is busy (`docs/protocol/nudelblase-activity`).
    // Read only while a turn is in flight: the record is transient, and a leftover line would
    // describe work that already ended.
    let activity = null;
    let activitySince = null;
    if (working && typeof readActivity === 'function') {
      try {
        const record = readActivity(sessionId);
        activity = record?.detail ?? null;
        // `since` is when the *current* activity began, and the record's own timestamp is
        // exactly that: the moment it was written (`noodles.md` §2).
        activitySince = record?.at ?? null;
      } catch (err) {
        log(`[Nudelblase] could not read the activity for ${sessionId}: ${err?.message ?? err}`);
      }
    }

    // The state is reported only when it **changed**. A phase is a fact about now, so
    // sending it on every poll would make every reply non-empty and `204` unreachable —
    // and a reply that is never empty is a reply that cannot be idempotent
    // (`noodles.md` §3.2, §3.3).
    const nextState = stateFromSession({ working, error, since: activitySince, detail: activity });
    const stateChanged = (object.state?.phase ?? 'unknown') !== nextState.phase
      || (object.state?.detail ?? null) !== (nextState.detail ?? null);

    const reply = buildReply(object.id, {
      messages: missing,
      assets: produced,
      ...(queries.length ? { query: queries } : {}),
      ...(stateChanged ? { state: nextState } : {}),
    });

    if (replyIsEmpty(reply)) return { status: STATUS.NO_CONTENT };
    const check = validateReply(reply);
    if (!check.ok) {
      // The agent validates before it answers (`noodles.md` §11). A defect here is the
      // endpoint's own bug, so it is reported rather than shipped to a board.
      log(`[Nudelblase] refusing to send an invalid reply: ${describeResult(check)}`);
      return { status: STATUS.BAD_REQUEST, body: { error: 'INVALID_REPLY', detail: describeResult(check) } };
    }
    // The assets are the holder's now, so the outbox is emptied: re-delivering them would be
    // harmless (assets merge by id) but would keep every later poll non-empty and `204`
    // unreachable (`noodles.md` §3.2).
    if (produced.length && typeof clearOutbox === 'function') {
      try {
        clearOutbox(sessionId);
      } catch (err) {
        log(`[Nudelblase] could not clear the outbox for ${sessionId}: ${err?.message ?? err}`);
      }
    }
    return { status: STATUS.OK, body: reply };
  };

  /** A batch in, a batch out, same length and order (§3.4). */
  const answerBatch = (objects, headerValue) => objects.map((object) => {
    if (!isObject(object)) return { status: STATUS.BAD_REQUEST, body: { error: 'INVALID_NUDELBLASE' } };
    const answer = answerOne(object, headerValue);
    if (answer.status === STATUS.NO_CONTENT) return { id: object.id, status: STATUS.NO_CONTENT };
    if (answer.status !== STATUS.OK) return { id: object.id, status: answer.status, ...answer.body };
    return answer.body;
  });

  const handler = async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');

    // The preflight is answered before anything else, because a browser holder cannot
    // send the real request until it has been (`noodles.md` §4.4). The holder's own
    // `Access-Control-Request-Headers` is reflected, so a board sending a header of its
    // own (not just the protocol's three) is not blocked before the request is made.
    // Only the preflight needs it: `Access-Control-Allow-Headers` is a preflight-only
    // directive, and the reply itself needs no more than the allow-origin it already has.
    if (request.method === 'OPTIONS') {
      const requested = request.headers['access-control-request-headers'];
      response.writeHead(STATUS.NO_CONTENT, corsHeaders('*', requested));
      response.end();
      return;
    }

    if (request.method === 'GET' && url.pathname === '/health') {
      sendJson(response, STATUS.OK, { ok: true, protocol: 'nudelblase' });
      return;
    }

    // The agent's byte route (`noodles.md` §5.1): `GET /asset/<session>/<id>` returns the
    // bytes an asset's `uri` promises. Without it an asset the agent published is a name the
    // holder can see and cannot fetch — the route is the other half of `attach_asset`.
    //
    // The session is in the path because the store is per-session, and the id is the asset's
    // own: the route is what `attach_asset` puts in `uri`, so the two must agree exactly.
    if (request.method === 'GET' && url.pathname.startsWith('/asset/')) {
      const [, , sessionId, assetId] = url.pathname.split('/');
      if (!sessionId || !assetId) {
        sendJson(response, STATUS.NOT_FOUND, { error: 'NOT_FOUND' });
        return;
      }
      let found = null;
      try {
        found = typeof serveAsset === 'function' ? serveAsset(sessionId, assetId) : null;
      } catch (error) {
        // A store that cannot be read is a missing asset, not a crash: the holder is told
        // `404` and reports it unreachable (`noodles.md` §5), which is the honest answer.
        log(`[Nudelblase] could not serve asset ${assetId}: ${error?.message ?? error}`);
      }
      if (!found?.bytes) {
        sendJson(response, STATUS.NOT_FOUND, { error: 'NOT_FOUND' });
        return;
      }
      sendBytes(response, found.bytes, found.kind);
      return;
    }

    if (request.method !== 'POST') {
      sendJson(response, STATUS.METHOD_NOT_ALLOWED, { error: 'METHOD_NOT_ALLOWED' });
      return;
    }

    const auth = authorize(request) ?? { ok: true };
    if (!auth.ok) {
      // 401 and 403 are told apart on purpose: "who are you" and "not you" are different
      // answers, and a peer that conflates them cannot tell a bad token from a bad peer.
      sendJson(response, auth.code === 'FORBIDDEN' ? STATUS.FORBIDDEN : STATUS.UNAUTHORIZED,
        { error: auth.code ?? 'UNAUTHORIZED' });
      return;
    }

    const contentType = String(request.headers['content-type'] ?? '');
    if (contentType && !contentType.toLowerCase().includes('json')) {
      sendJson(response, STATUS.UNSUPPORTED_MEDIA_TYPE, { error: 'UNSUPPORTED_MEDIA_TYPE' });
      return;
    }

    const body = await readBody(request, { maxBodyBytes });
    if (!body.ok) {
      sendJson(response, body.code === 'TOO_LARGE' ? STATUS.PAYLOAD_TOO_LARGE : STATUS.BAD_REQUEST,
        { error: body.code });
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(body.text);
    } catch (error) {
      sendJson(response, STATUS.BAD_REQUEST, { error: 'INVALID_JSON', detail: error.message });
      return;
    }

    const headerValue = request.headers[SESSION_HEADER] ?? null;

    if (isBatch(parsed)) {
      sendJson(response, STATUS.OK, answerBatch(parsed, headerValue));
      return;
    }

    if (!isObject(parsed)) {
      sendJson(response, STATUS.BAD_REQUEST, { error: 'INVALID_NUDELBLASE' });
      return;
    }

    const answer = answerOne(parsed, headerValue);
    if (answer.status === STATUS.NO_CONTENT) sendNoContent(response);
    else sendJson(response, answer.status, answer.body);
  };

  return {
    handler,
    answerOne,
    answerBatch,
    /**
     * Start listening. `port` of `0` (the default) leaves the endpoint off, so a session
     * that never asked for one never opens a socket.
     */
    listen({ port = DEFAULT_PORT, host = '127.0.0.1' } = {}) {
      if (port === null || port === undefined) return null;
      const server = http.createServer((request, response) => {
        handler(request, response).catch((error) => {
          log(`[Nudelblase] request failed: ${error?.message ?? error}`);
          if (!response.headersSent) sendJson(response, STATUS.BAD_REQUEST, { error: 'INTERNAL' });
          else response.end();
        });
      });
      server.listen(port, host, () => {
        log(`[Nudelblase] endpoint listening on http://${host}:${port}`);
      });
      return server;
    },
  };
}

/** Merge a reply into a held object — re-exported so a holder built here needs one import. */
export { mergeReply };
