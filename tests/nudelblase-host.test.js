import test from 'node:test';
import assert from 'node:assert/strict';

import { createNudelblaseHost } from '../app/nudelblase-host.js';
import { PROTOCOL_VERSION } from '../utils/nudelblase/protocol.js';

/**
 * The nudelblase host: the endpoint bound to a **live** session.
 *
 * The endpoint's own suite (`tests/nudelblase-endpoint.test.js`) proves the exchange over
 * injected seams. This suite proves the other half — that the seams a running process
 * supplies behave: a prompt reaches the front end, a prompt for a session this process
 * does not hold is refused, a turn in flight reads as `working`, and a failed turn is
 * reported once and cleared by the next turn that lands.
 */

/** A front end that records what was submitted, standing in for `app/tui.js`. */
function fakeTui() {
  const submitted = [];
  return {
    submitted,
    promptInput: { submit: (text) => submitted.push(text) },
  };
}

/** A session recorder stand-in: one held session and a store to read from. */
function fakeSessions(id = 'sess-1') {
  return { id };
}

const user = (text) => ({ role: 'user', content: text });
const agent = (text) => ({ role: 'assistant', content: text });

/** A stored session as `loadStoredSession()` answers one. */
function stored(chunks = []) {
  return { chunks };
}

/** A minimal valid nudelblase naming a session. */
function node(id, messages = []) {
  return {
    id,
    version: PROTOCOL_VERSION,
    type: 'group',
    x: 0,
    y: 0,
    width: 320,
    height: 220,
    conversation: { messages },
    config: { agentUri: 'http://127.0.0.1:9001/', pollMs: 3000, autoPoll: true },
  };
}

test('the host injects a prompt for the session it holds, through the front end', () => {
  const tui = fakeTui();
  const host = createNudelblaseHost({
    sessions: fakeSessions('sess-1'),
    tui,
    loadSession: () => stored([user('hello'), agent('hi')]),
  });

  const answer = host.endpoint.answerOne(
    node('sess-1', [{ id: 'm1', role: 'user', text: 'do the thing' }]),
    null,
  );

  assert.equal(answer.status, 200);
  assert.deepEqual(tui.submitted, ['do the thing'], 'the prompt reached the front end');
  assert.equal(answer.body.state.phase, 'working', 'and the reply says the turn is running');
});

test('a prompt for a bubble this process does not hold is given its own process, not queued here', () => {
  // The bubble is not this process's session, so it must not be queued into the held
  // conversation — but it is no longer refused either: it gets its own process, which claims
  // the id itself (`app/bubble-runner.js`). The runner is injected so no process is started.
  const tui = fakeTui();
  const spawned = [];
  const host = createNudelblaseHost({
    sessions: fakeSessions('sess-1'),
    tui,
    loadSession: () => stored([]),
    bubbles: {
      run: (id, text) => { spawned.push([id, text]); return true; },
      isWorking: () => false,
      lastError: () => null,
      stop: () => {},
    },
  });

  host.endpoint.answerOne(
    node('other-session', [{ id: 'm1', role: 'user', text: 'do the thing' }]),
    null,
  );

  assert.deepEqual(tui.submitted, [], 'nothing was submitted into the held conversation');
  assert.deepEqual(spawned, [['other-session', 'do the thing']], 'the bubble got its own turn');
});

test('the same prompt is injected once, even before the store has recorded it', () => {
  const tui = fakeTui();
  const host = createNudelblaseHost({
    sessions: fakeSessions('sess-1'),
    tui,
    // The store lags: it never shows the injected prompt, which is the window a repeat
    // would otherwise slip through and start the same turn twice.
    loadSession: () => stored([]),
  });

  const request = node('sess-1', [{ id: 'm1', role: 'user', text: 'do the thing' }]);
  host.endpoint.answerOne(request, null);
  host.endpoint.answerOne(request, null);

  assert.deepEqual(tui.submitted, ['do the thing'], 'the second poll started no second turn');
});

test('a turn in flight reads as working, and an idle session as idle', () => {
  const host = createNudelblaseHost({
    sessions: fakeSessions('sess-1'),
    tui: fakeTui(),
    abortManager: { hasActiveTask: true },
    loadSession: () => stored([agent('done')]),
  });

  assert.equal(host.endpoint.answerOne(node('sess-1'), null).body.state.phase, 'working');

  const idle = createNudelblaseHost({
    sessions: fakeSessions('sess-1'),
    tui: fakeTui(),
    abortManager: { hasActiveTask: false },
    loadSession: () => stored([agent('done')]),
  });
  assert.equal(idle.endpoint.answerOne(node('sess-1'), null).body.state.phase, 'idle');
});

test('a failed turn is reported as an error phase, and a landed turn clears it', () => {
  const host = createNudelblaseHost({
    sessions: fakeSessions('sess-1'),
    tui: fakeTui(),
    loadSession: () => stored([agent('done')]),
  });

  host.noteTurnError(new Error('the provider refused the request'));
  const failed = host.endpoint.answerOne(node('sess-1'), null);
  assert.equal(failed.body.state.phase, 'error');
  assert.match(failed.body.state.detail, /provider refused/);

  host.noteTurnLanded();
  const recovered = host.endpoint.answerOne(node('sess-1'), null);
  assert.equal(recovered.body.state.phase, 'idle', 'the failure is no longer the state');
});

test('a session this process does not hold is never reported as working here', () => {
  const host = createNudelblaseHost({
    sessions: fakeSessions('sess-1'),
    tui: fakeTui(),
    abortManager: { hasActiveTask: true },
    loadSession: () => stored([agent('done')]),
  });

  const other = host.endpoint.answerOne(node('other-session'), null);
  assert.equal(other.body.state.phase, 'idle', 'another session is not working in this process');
});

test('the endpoint requires the token when one is set, and tells 401 from 403', async () => {
  const host = createNudelblaseHost({
    sessions: fakeSessions('sess-1'),
    tui: fakeTui(),
    token: 'sekret',
    loadSession: () => stored([]),
  });

  /** Drive the real handler with a request and capture the status it answered. */
  const post = async (authorization) => {
    const request = {
      method: 'POST',
      url: '/',
      headers: {
        'content-type': 'application/json',
        ...(authorization === undefined ? {} : { authorization }),
      },
      on(event, handler) {
        if (event === 'data') handler(Buffer.from(JSON.stringify(node('sess-1'))));
        if (event === 'end') handler();
        return this;
      },
    };
    let status = null;
    const response = {
      writeHead(code) { status = code; return this; },
      end() {},
    };
    await host.handler(request, response);
    return status;
  };

  assert.equal(await post(undefined), 401, 'no token is unauthenticated');
  assert.equal(await post('Bearer wrong'), 403, 'a wrong token is authenticated and not allowed');
  assert.equal(await post('Bearer sekret'), 200, 'the right token is let through');
});

test('the host exposes the handler and never listens unless a port was asked for', () => {
  const host = createNudelblaseHost({
    sessions: fakeSessions('sess-1'),
    tui: fakeTui(),
    loadSession: () => stored([]),
  });

  assert.equal(typeof host.handler, 'function');
  assert.equal(host.listen(), null, 'no port means no socket');
  assert.equal(host.server, null);
});

test('the host binds loopback unless an interface is asked for, and the one it is given when it is', async () => {
  // Loopback is the default, so an endpoint nobody meant to expose stays off the network —
  // and a published port alone therefore reaches nothing (`docs/runtime/published-ports`).
  const loopback = createNudelblaseHost({
    sessions: fakeSessions('sess-1'),
    tui: fakeTui(),
    port: 0,
    loadSession: () => stored([]),
  });
  const first = loopback.listen();
  await new Promise((resolve) => first.once('listening', resolve));
  try {
    assert.equal(first.address().address, '127.0.0.1');
  } finally {
    await new Promise((resolve) => first.close(resolve));
  }

  // The interface the host is given is the one the endpoint binds, which is what a published
  // port needs on the container side.
  const exposed = createNudelblaseHost({
    sessions: fakeSessions('sess-1'),
    tui: fakeTui(),
    port: 0,
    host: '0.0.0.0',
    loadSession: () => stored([]),
  });
  const second = exposed.listen();
  await new Promise((resolve) => second.once('listening', resolve));
  try {
    assert.equal(second.address().address, '0.0.0.0');
  } finally {
    await new Promise((resolve) => second.close(resolve));
  }
});

test('reset() forgets what was injected, so a resumed conversation is not deduped against it', () => {
  const tui = fakeTui();
  const host = createNudelblaseHost({
    sessions: fakeSessions('sess-1'),
    tui,
    loadSession: () => stored([]),
  });

  const request = node('sess-1', [{ id: 'm1', role: 'user', text: 'do the thing' }]);
  host.endpoint.answerOne(request, null);
  host.reset();
  host.endpoint.answerOne(request, null);

  assert.deepEqual(tui.submitted, ['do the thing', 'do the thing'], 'the prompt is injectable again');
});
