import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

/**
 * **Session affinity**: naming a conversation to the provider
 * (`docs/runtime/provider-calls`, "Session affinity").
 *
 * A provider that caches a prompt prefix decides that cache by *conversation*, and a
 * gateway such as OpenRouter routes each request independently — so a stable per-session
 * key is what turns the cache into a hit rather than a lottery. It travels as the
 * `x-session-id` header: an unknown **header** is ignored by every provider that does not
 * define one, where an unknown body field can be refused outright by a strict
 * OpenAI-compatible endpoint. That inertness is exactly why the header is **on by
 * default** — carrying it costs a provider nothing that does not read it.
 *
 * These cases prove:
 *
 *  - the key is a **digest of the session folder**, fixed-length, stable, and different
 *    for two different conversations — and the folder itself never reaches the wire;
 *  - the header is **sent by default** and carries the key, and an explicit "no"
 *    (`MONCHO_SESSION_AFFINITY=0`) is the escape hatch that sends nothing;
 *  - the key is resolved from the **registered session**, so a sub-agent's calls are pinned
 *    to the child rather than the orchestrator;
 *  - a resumed conversation hashes to the key it had before.
 *
 * `config/constants.js` reads the provider variables at import, so `OPENAI_BASE_URL` is set
 * **before** the first app import; the affinity knob is read late (like
 * `chunkpactionEnabled()`), which is what lets these cases flip it per test.
 */

const requests = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    requests.push({ headers: req.headers, body });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();

process.env.OPENAI_BASE_URL = `http://127.0.0.1:${port}/v1/chat/completions`;
process.env.OPENAI_MODEL = 'stub-model';
process.env.MONCHO_USER_AGENT = 'moncho-test/1.0';
// Unset is the default, and the default is on — which is what most cases below exercise.
delete process.env.MONCHO_SESSION_AFFINITY;

const { callOllama, buildHeaders } = await import('../api/ollama.js');
const { sessionAffinityKey, SESSION_AFFINITY_KEY_LENGTH } = await import('../utils/session-format.js');
const { sessionAffinityEnabled } = await import('../config/constants.js');
const { sessionDir } = await import('../utils/session-store.js');
const { registerSession, clearSession } = await import('../utils/host.js');
const { runWithOwner, subAgentOwner } = await import('../utils/tracking-owner.js');
const ID = '2026-02-14T10-30-00-000Z';

/** One call through the real provider path, answering the headers it presented. */
async function headersOfOneCall() {
  await callOllama([{ role: 'user', content: 'hello' }], [], false, null);
  return requests.at(-1).headers;
}

/** Run `fn` with the knob set to `value` (or unset for `null`), then restore the environment. */
async function withKnob(value, fn) {
  const previous = process.env.MONCHO_SESSION_AFFINITY;
  if (value === null) delete process.env.MONCHO_SESSION_AFFINITY;
  else process.env.MONCHO_SESSION_AFFINITY = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.MONCHO_SESSION_AFFINITY;
    else process.env.MONCHO_SESSION_AFFINITY = previous;
  }
}

test('the affinity key is a fixed-length digest of the session folder', async () => {
  const key = sessionAffinityKey('agent/sessions/2026-02-14T10-30-00-000Z');

  assert.equal(key.length, SESSION_AFFINITY_KEY_LENGTH);
  assert.match(key, /^[0-9a-f]+$/, 'the key is hex, so it is safe in a header');
  // The folder never travels: no timestamp, no slash, no directory name survives in it.
  assert.ok(!key.includes('2026'), 'the start time must not leak');
  assert.ok(!key.includes('/'), 'no path separator survives');

  // Stable for one conversation, different for another.
  assert.equal(sessionAffinityKey('agent/sessions/2026-02-14T10-30-00-000Z'), key);
  assert.notEqual(sessionAffinityKey('agent/sessions/2026-02-15T00-00-00-000Z'), key);
  // Nothing to hash answers null rather than a digest of the empty string.
  assert.equal(sessionAffinityKey(''), null);
  assert.equal(sessionAffinityKey('   '), null);
  assert.equal(sessionAffinityKey(null), null);
  assert.equal(sessionAffinityKey(undefined), null);
});

test('the header is on by default and carries the digest of the registered session folder', async (t) => {
  t.after(() => clearSession());
  registerSession({ id: ID, dir: 'agent/sessions' });

  assert.equal(process.env.MONCHO_SESSION_AFFINITY, undefined, 'nothing configured for this case');
  assert.equal(sessionAffinityEnabled(), true, 'unset must read as on');
  const headers = await headersOfOneCall();
  assert.equal(headers['x-session-id'], sessionAffinityKey(sessionDir(ID, { dir: 'agent/sessions' })));
  assert.equal(headers['user-agent'], 'moncho-test/1.0', 'the other headers are untouched');
});

test('turning the knob off sends no header at all', async (t) => {
  t.after(() => clearSession());
  registerSession({ id: ID });

  const headers = await withKnob('0', () => headersOfOneCall());
  assert.ok(!('x-session-id' in headers), 'an explicit no sends nothing');
  assert.equal(headers['user-agent'], 'moncho-test/1.0', 'and leaves every other header in place');
});

test('a resumed conversation keeps the key it had before', async (t) => {
  t.after(() => clearSession());

  registerSession({ id: ID });
  const before = await headersOfOneCall();

  // A resume re-registers the conversation under the id it was stored with; the folder is
  // the same one, so the key is the same one and the provider's cache survives the resume.
  clearSession();
  registerSession({ id: ID });
  const after = await headersOfOneCall();

  assert.equal(after['x-session-id'], before['x-session-id']);
});

test('no session registered means no header, even by default', async (t) => {
  t.after(() => clearSession());
  clearSession();

  const headers = await withKnob(null, () => headersOfOneCall());
  assert.ok(!('x-session-id' in headers), 'a bare call names no conversation');
});

test('a sub-agent is pinned to its own conversation, not the orchestrator', async (t) => {
  t.after(() => clearSession());
  registerSession({ id: 'parent-session' });
  const owner = subAgentOwner({ parentId: 'parent-session', id: 'child-session' });

  const childHeaders = await runWithOwner(owner, () => headersOfOneCall());

  assert.equal(childHeaders['x-session-id'], sessionAffinityKey(owner.folder));
  assert.notEqual(
    childHeaders['x-session-id'],
    sessionAffinityKey(sessionDir('parent-session')),
    'a child must not be pinned to the orchestrator',
  );
});

test('a sub-agent provider call carries the child key, not the orchestrator key', async (t) => {
  t.after(() => clearSession());
  registerSession({ id: 'parent-session' });

  // The case above wraps the call in an owner by hand, which proves the *resolution* rule but
  // not the wiring. This one drives the real path — the service the `investigate` tool reaches
  // — so it fails if the runtime ever stops putting the child's owner around its provider
  // calls. That is the bug this exists for: only the tool dispatch used to be wrapped, so every
  // child's call carried the orchestrator's key and a fan-out shared one cache lane.
  const { createSubAgentService } = await import('../app/subagent-service.js');
  const service = createSubAgentService({
    callModel: (messages, tools, signal, options) =>
      callOllama(messages, tools, false, signal, { ...options, systemPrompt: false }),
    getTools: () => [],
  });

  await service.run({ questions: ['q?'], name: 'child-session' });

  const childHeaders = requests.at(-1).headers;
  assert.equal(childHeaders['x-session-id'], sessionAffinityKey(subAgentOwner({ parentId: 'parent-session', id: 'child-session' }).folder));
  assert.notEqual(
    childHeaders['x-session-id'],
    sessionAffinityKey(sessionDir('parent-session')),
    'the child is pinned to itself, never to the orchestrator it runs under',
  );
});

test('buildHeaders sends the key it is handed, and none when it is handed nothing', () => {
  assert.equal(buildHeaders('ua/1.0', 'abc123')['x-session-id'], 'abc123');
  assert.ok(!('x-session-id' in buildHeaders('ua/1.0')), 'no key, no header');
  assert.ok(!('x-session-id' in buildHeaders('ua/1.0', null)), 'an explicit null adds none');
  assert.ok(!('x-session-id' in buildHeaders(null, '')), 'an empty key adds none');
});

test('the knob is on unless it is explicitly turned off', () => {
  const previous = process.env.MONCHO_SESSION_AFFINITY;
  try {
    // Unset and anything unrecognised keep the documented default rather than the other
    // branch, so a typo cannot silently disable the header.
    for (const raw of [null, '', '   ', 'maybe', 'TRUE', '1', 'on', 'yes', 'y']) {
      if (raw === null) delete process.env.MONCHO_SESSION_AFFINITY;
      else process.env.MONCHO_SESSION_AFFINITY = raw;
      assert.equal(sessionAffinityEnabled(), true, `${JSON.stringify(raw)} must read as on`);
    }
    // Only a spelling that means "no" turns it off.
    for (const raw of ['0', 'false', 'off', 'no', 'n', ' OFF ']) {
      process.env.MONCHO_SESSION_AFFINITY = raw;
      assert.equal(sessionAffinityEnabled(), false, `${JSON.stringify(raw)} must read as off`);
    }
  } finally {
    if (previous === undefined) delete process.env.MONCHO_SESSION_AFFINITY;
    else process.env.MONCHO_SESSION_AFFINITY = previous;
  }
});

test.after(() => server.close());
