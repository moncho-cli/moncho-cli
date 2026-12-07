import test from 'node:test';
import assert from 'node:assert/strict';

import { createNudelblaseEndpoint } from '../app/nudelblase-endpoint.js';
import { createNudelblase } from '../utils/nudelblase/model.js';
import {
  chunksToMessages,
  messagesMissingFrom,
  newUserMessages,
  resolveSessionId,
  stateFromSession,
} from '../app/nudelblase-bridge.js';

/**
 * The moncho nudelblase endpoint (`noodles.md` §3, §11) and the bridge beneath it: a
 * polling view over a stored session plus an injection point, proved over a real socket.
 */

const chunk = (role, content, extra = {}) => ({ role, content, ...extra });

/** A stub session store: one session, held in memory, in the real record shape. */
function stubStore(chunks = []) {
  const sessions = new Map([['nud_test', { id: 'nud_test', chunks }]]);
  return {
    sessions,
    loadSession: (id) => {
      const found = sessions.get(id);
      if (!found) {
        const error = new Error(`No session stored at ${id}.`);
        error.code = 'NOT_FOUND';
        throw error;
      }
      return found;
    },
  };
}

const object = (messages = []) => createNudelblase({
  id: 'nud_test',
  agentUri: 'https://agent.example/nudelblase',
  messages,
});

test('the bridge maps a stored chunk list to protocol messages, skipping tool results', () => {
  const messages = chunksToMessages([
    chunk('user', 'chart the revenue'),
    chunk('assistant', 'working on it'),
    chunk('tool', '{"ok":true}', { tool_call_id: 'c1' }),
    chunk('system', 'summary', { compacted: true }),
  ]);
  assert.equal(messages.length, 2);
  assert.deepEqual(messages.map((message) => message.role), ['user', 'agent']);
  assert.equal(messages[0].text, 'chart the revenue');
});

test('a message id is derived from the chunk, so the same chunk always yields the same id', () => {
  const once = chunksToMessages([chunk('user', 'hello')]);
  const twice = chunksToMessages([chunk('user', 'hello')]);
  assert.equal(once[0].id, twice[0].id);
  const repeated = chunksToMessages([chunk('user', 'hello'), chunk('user', 'hello')]);
  assert.notEqual(repeated[0].id, repeated[1].id, 'a genuine repeat still gets its own id');
});

test('messagesMissingFrom answers exactly what the holder lacks', () => {
  const current = chunksToMessages([chunk('user', 'a'), chunk('assistant', 'b')]);
  const missing = messagesMissingFrom([current[0]], current);
  assert.equal(missing.length, 1);
  assert.equal(missing[0].text, 'b');
  assert.equal(messagesMissingFrom(current, current).length, 0);
});

test('newUserMessages is empty for a prompt the session has already seen', () => {
  const current = chunksToMessages([chunk('user', 'chart the revenue')]);
  const held = object(current);
  assert.equal(newUserMessages(held, current).length, 0);
});

test('resolveSessionId prefers the header, falls back to the id, and refuses an escape', () => {
  assert.equal(resolveSessionId(object(), 'sess-1').id, 'sess-1');
  assert.equal(resolveSessionId(object(), 'sess-1').source, 'header');
  assert.equal(resolveSessionId(object(), null).id, 'nud_test');
  assert.equal(resolveSessionId(object(), '../../etc/passwd').ok, false);
  assert.equal(resolveSessionId(object(), '../../etc/passwd').code, 'UNSAFE_SESSION_ID');
});

test('stateFromSession reports the working, idle and error phases of the agent', () => {
  assert.equal(stateFromSession({ working: true }).phase, 'working');
  assert.equal(stateFromSession({ working: false }).phase, 'idle');
  const failed = stateFromSession({ error: 'provider refused' });
  assert.equal(failed.phase, 'error');
  assert.equal(failed.detail, 'provider refused');
});

test('a poll for a session the holder is already up to date on answers 204', async () => {
  const store = stubStore([chunk('user', 'chart the revenue')]);
  const endpoint = createNudelblaseEndpoint({ loadSession: store.loadSession, log: () => {} });
  const answer = endpoint.answerOne(object(chunksToMessages(store.sessions.get('nud_test').chunks)), null);
  assert.equal(answer.status, 204);
});

test('a poll answers with the messages the holder is missing, and no state it already has', () => {
  const store = stubStore([chunk('user', 'chart the revenue'), chunk('assistant', 'working on it')]);
  const endpoint = createNudelblaseEndpoint({ loadSession: store.loadSession, log: () => {} });
  const answer = endpoint.answerOne(object([]), null);
  assert.equal(answer.status, 200);
  assert.equal(answer.body.conversation.messages.length, 2);
  assert.equal(answer.body.state, undefined, 'the holder already reported idle, so nothing changed');
});

test('a state that changed is reported, so a board learns the bubble is working', () => {
  const store = stubStore([chunk('user', 'chart the revenue')]);
  const endpoint = createNudelblaseEndpoint({
    loadSession: store.loadSession,
    isWorking: () => true,
    log: () => {},
  });
  const held = object(chunksToMessages(store.sessions.get('nud_test').chunks));
  const answer = endpoint.answerOne(held, null);
  assert.equal(answer.status, 200);
  assert.equal(answer.body.state.phase, 'working');
});

test('a failed turn is reported as an error phase, with the reason in prose', () => {
  const store = stubStore([]);
  const endpoint = createNudelblaseEndpoint({
    loadSession: store.loadSession,
    lastError: () => 'provider refused the request',
    log: () => {},
  });
  const answer = endpoint.answerOne(object([]), null);
  assert.equal(answer.body.state.phase, 'error');
  assert.equal(answer.body.state.detail, 'provider refused the request');
});

test('a new user message is injected into the session and the reply says working', () => {
  const store = stubStore([]);
  const injected = [];
  const endpoint = createNudelblaseEndpoint({
    loadSession: store.loadSession,
    inject: (text, meta) => { injected.push({ text, ...meta }); return true; },
    log: () => {},
  });
  const answer = endpoint.answerOne(object([{ id: 'm1', role: 'user', text: 'do the thing' }]), null);
  assert.equal(injected.length, 1);
  assert.equal(injected[0].text, 'do the thing');
  assert.equal(injected[0].sessionId, 'nud_test');
  assert.equal(answer.status, 200);
  assert.equal(answer.body.state.phase, 'working');
});

test('a repeated prompt is not injected twice, so a re-poll starts no second turn', () => {
  const store = stubStore([chunk('user', 'do the thing')]);
  let calls = 0;
  const endpoint = createNudelblaseEndpoint({
    loadSession: store.loadSession,
    inject: () => { calls += 1; return true; },
    log: () => {},
  });
  endpoint.answerOne(object(chunksToMessages(store.sessions.get('nud_test').chunks)), null);
  assert.equal(calls, 0, 'the session already holds this prompt');
});

test('an invalid document is refused with 400 rather than merged', () => {
  const store = stubStore([]);
  const endpoint = createNudelblaseEndpoint({ loadSession: store.loadSession, log: () => {} });
  const answer = endpoint.answerOne({ conversation: { messages: [] } }, null);
  assert.equal(answer.status, 400);
  assert.equal(answer.body.error, 'INVALID_NUDELBLASE');
});

test('a batch is answered in the same length and order, with per-entry 204 markers', () => {
  const store = stubStore([chunk('user', 'a')]);
  const endpoint = createNudelblaseEndpoint({ loadSession: store.loadSession, log: () => {} });
  const upToDate = object(chunksToMessages(store.sessions.get('nud_test').chunks));
  const fresh = createNudelblase({ id: 'nud_other', agentUri: 'https://a.example', messages: [] });
  const answers = endpoint.answerBatch([upToDate, fresh], null);
  assert.equal(answers.length, 2);
  assert.equal(answers[0].status, 204);
  assert.equal(answers[1].id, 'nud_other');
});

test('the endpoint answers a real POST over a socket, and 204 carries no body', async () => {
  const store = stubStore([chunk('user', 'chart the revenue')]);
  const endpoint = createNudelblaseEndpoint({ loadSession: store.loadSession, log: () => {} });
  const server = endpoint.listen({ port: 0, host: '127.0.0.1' });
  assert.ok(server, 'a port of 0 asks for an ephemeral port, not for the endpoint to be off');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();

  try {
    const upToDate = object(chunksToMessages(store.sessions.get('nud_test').chunks));
    const noChange = await fetch(`http://127.0.0.1:${port}/nudelblase`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(upToDate),
    });
    assert.equal(noChange.status, 204);
    assert.equal(await noChange.text(), '');

    const fresh = await fetch(`http://127.0.0.1:${port}/nudelblase`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(object([])),
    });
    assert.equal(fresh.status, 200);
    const body = await fresh.json();
    assert.equal(body.conversation.messages.length, 1);
    assert.equal(body.conversation.messages[0].text, 'chart the revenue');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('every reply a browser reads carries the CORS header, errors included', async () => {
  // The preflight below proves a browser may *send* the POST. This proves it can *read* the
  // answer: without `Access-Control-Allow-Origin` on the reply itself the request succeeds
  // and the browser discards the body, and on an error path a missing header turns a
  // readable 401 into an opaque network failure (`noodles.md` §3, §4.4).
  const store = stubStore([chunk('user', 'chart the revenue')]);
  const endpoint = createNudelblaseEndpoint({
    loadSession: store.loadSession,
    authorize: (request) => (request.headers.authorization === 'Bearer good'
      ? { ok: true }
      : { ok: false, code: 'UNAUTHORIZED' }),
    log: () => {},
  });
  const server = endpoint.listen({ port: 0, host: '127.0.0.1' });
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();

  const post = (headers = {}) => fetch(`http://127.0.0.1:${port}/nudelblase`, {
    method: 'POST',
    headers: { origin: 'https://board.example', 'content-type': 'application/json', ...headers },
    body: JSON.stringify(object([])),
  });

  try {
    // A 200 the browser must be able to read.
    const ok = await post({ authorization: 'Bearer good' });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('access-control-allow-origin'), '*');

    // And the error path: the status a browser can act on, not an opaque failure.
    const refused = await post();
    assert.equal(refused.status, 401);
    assert.equal(refused.headers.get('access-control-allow-origin'), '*');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('the preflight is answered, so a browser holder can POST cross-origin', async () => {
  const store = stubStore([]);
  const endpoint = createNudelblaseEndpoint({ loadSession: store.loadSession, log: () => {} });
  const server = endpoint.listen({ port: 0, host: '127.0.0.1' });
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();

  try {
    const preflight = await fetch(`http://127.0.0.1:${port}/nudelblase`, { method: 'OPTIONS' });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
    assert.match(preflight.headers.get('access-control-allow-headers'), /x-nudelblase-session/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('the preflight reflects a holder header of its own, so the browser is not blocked', async () => {
  // The case that found this: a board sent `x-nudelblase-id`, which is not one of the
  // protocol's three headers. A fixed allow-list does not merely refuse it — the browser
  // blocks the request *before sending it*, so the holder sees a CORS failure with no
  // status and the agent logs nothing, because nothing arrived. `noodles.md` §3 asks for
  // permissive CORS with §9 as the access control, so the preflight reflects what was
  // asked for on top of the protocol's floor.
  const store = stubStore([]);
  const endpoint = createNudelblaseEndpoint({ loadSession: store.loadSession, log: () => {} });
  const server = endpoint.listen({ port: 0, host: '127.0.0.1' });
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();

  try {
    const preflight = await fetch(`http://127.0.0.1:${port}/nudelblase`, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://board.example',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type, authorization, x-nudelblase-id',
      },
    });
    assert.equal(preflight.status, 204);
    const allowed = preflight.headers.get('access-control-allow-headers');
    assert.match(allowed, /x-nudelblase-id/, 'the holder\'s own header must be allowed');
    // The protocol's floor is still there, whether or not the holder asked for it.
    assert.match(allowed, /content-type/);
    assert.match(allowed, /authorization/);
    assert.match(allowed, /x-nudelblase-session/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('an unauthorized caller is refused with 401, and a forbidden one with 403', async () => {
  // The store holds a chunk so the authorized call has something to answer with: an
  // empty session and an empty holder would be the honest 204, which proves nothing here.
  const store = stubStore([chunk('user', 'chart the revenue')]);
  const endpoint = createNudelblaseEndpoint({
    loadSession: store.loadSession,
    authorize: (request) => {
      const header = String(request.headers.authorization ?? '');
      if (!header) return { ok: false, code: 'UNAUTHORIZED' };
      if (header !== 'Bearer good') return { ok: false, code: 'FORBIDDEN' };
      return { ok: true };
    },
    log: () => {},
  });
  const server = endpoint.listen({ port: 0, host: '127.0.0.1' });
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const post = (headers) => fetch(`http://127.0.0.1:${port}/nudelblase`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(object([])),
  });

  try {
    assert.equal((await post({})).status, 401);
    assert.equal((await post({ authorization: 'Bearer bad' })).status, 403);
    assert.equal((await post({ authorization: 'Bearer good' })).status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('a GET to the exchange is refused, and the health route answers', async () => {
  const store = stubStore([]);
  const endpoint = createNudelblaseEndpoint({ loadSession: store.loadSession, log: () => {} });
  const server = endpoint.listen({ port: 0, host: '127.0.0.1' });
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();

  try {
    assert.equal((await fetch(`http://127.0.0.1:${port}/nudelblase`)).status, 405);
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).protocol, 'nudelblase');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('the endpoint does not listen at all unless a port is asked for', () => {
  const store = stubStore([]);
  const endpoint = createNudelblaseEndpoint({ loadSession: store.loadSession, log: () => {} });
  assert.equal(endpoint.listen({ port: null }), null);
  assert.equal(endpoint.listen(), null);
});

test('the endpoint binds loopback unless an interface is asked for', async () => {
  const store = stubStore([]);
  const endpoint = createNudelblaseEndpoint({ loadSession: store.loadSession, log: () => {} });

  // The default is the safe one: a published port maps a host port to a container one, but
  // only a server bound beyond loopback is reachable through it (`docs/runtime/published-ports`).
  const loopback = endpoint.listen({ port: 0 });
  await new Promise((resolve) => loopback.once('listening', resolve));
  try {
    assert.equal(loopback.address().address, '127.0.0.1');
  } finally {
    await new Promise((resolve) => loopback.close(resolve));
  }

  // And the interface it is given is the one it binds, which is what makes a published port
  // reach the endpoint at all.
  const everywhere = endpoint.listen({ port: 0, host: '0.0.0.0' });
  await new Promise((resolve) => everywhere.once('listening', resolve));
  try {
    assert.equal(everywhere.address().address, '0.0.0.0');
  } finally {
    await new Promise((resolve) => everywhere.close(resolve));
  }
});
