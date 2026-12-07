import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

/**
 * What the agent is told when it serves a board (`docs/agent/nudelblase-context`).
 *
 * The agent prompt is written for a person at a keyboard, so an agent driven through the
 * nudelblase endpoint narrates its own bookkeeping into a bubble whose reader cannot see a
 * transcript and does not know what a session is. `utils/nudelblase-context.js` renders one
 * `system` message that says who is reading; this suite proves the wording, the flag, and the
 * two properties that make it safe: it is never a window chunk, and it is byte-identical on
 * every call so the request prefix stays cache-stable.
 */

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-nudelblase-context-'));
process.chdir(root);
process.env.CONTEXT_MAX_LENGTH = '100000';

const requests = [];
let answers = [];

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    const request = JSON.parse(body);
    requests.push(request);
    const next = answers.shift() || { content: 'done' };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: next }] }));
  });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
process.env.OPENAI_BASE_URL = `http://127.0.0.1:${port}/api/chat`;

const {
  NUDELBLASE_MARKER,
  BUBBLE_ENV,
  formatNudelblaseBlock,
  nudelblaseBlockMessage,
} = await import('../utils/nudelblase-context.js');
const { ConversationManager } = await import('../app/conversation-manager.js');

test.after(() => {
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
});

/** The agent requests of the stub server, in send order. */
const agentRequests = () => requests.filter(
  (request) => !request.messages.some((m) => /context-compaction component/.test(m.content || '')),
);

/** The nudelblase block carried by a request, or null. */
const blockOf = (request) => request.messages.find(
  (m) => m.role === 'system' && (m.content || '').startsWith(NUDELBLASE_MARKER),
) || null;

function createManager(options = {}) {
  return new ConversationManager(() => {}, () => [], () => null, { log: () => {}, ...options });
}

test('the block asks for few, short messages and names the three it wants', () => {
  const block = formatNudelblaseBlock();

  assert.ok(block.startsWith(NUDELBLASE_MARKER), 'the block is recognisable by its marker');
  assert.match(block, /few, short messages/, 'the rule is stated');
  // The three messages, in the order the bubble reads them.
  assert.match(block, /one opening line/);
  assert.match(block, /one or two status lines/);
  assert.match(block, /one final line/);
  assert.match(block, /status light, not a diary/, 'and why: the bubble is not a transcript');
});

test('the block forbids talking about the session, its folder and the container', () => {
  const block = formatNudelblaseBlock();

  assert.match(block, /Never talk about yourself/);
  for (const forbidden of ['session', 'task\\.md', 'implementation_plan\\.md', 'container']) {
    assert.match(block, new RegExp(forbidden), `${forbidden} is named as forbidden`);
  }
  assert.match(block, /does not know any of that exists/, 'and the reason is the reader');
});

test('the block tells the agent the board cares about assets, not a transcript', () => {
  const block = formatNudelblaseBlock();

  assert.match(block, /board cares about assets/);
  assert.match(block, /Attach what you make/, 'produce an asset rather than describe it');
  assert.match(block, /Read the assets you were handed/, 'and read what was handed over');
});

test('the block says the holder is reached only through the query, never by fetching its uri', () => {
  // The live failure this pins: an agent given an asset whose `uri` was the holder's own route
  // tried `web_fetch` on it, then `run_bash`, then went looking for a port — a whole turn spent
  // on a route that was never ours to call. The query channel is the only door, and the block
  // has to say so before the agent reaches for a network tool.
  const block = formatNudelblaseBlock();

  assert.match(block, /query_holder/, 'it names the one tool that reaches the holder');
  assert.match(block, /never fetch it yourself/, 'and forbids reaching for it directly');
  assert.match(block, /not part of the protocol/, 'saying why, so the rule is not arbitrary');
});

test('without the bubble flag there is no block, so a terminal session is unchanged', () => {
  delete process.env[BUBBLE_ENV];
  assert.equal(nudelblaseBlockMessage(), null);
  // An explicit override is how a test states the case without the environment.
  assert.equal(nudelblaseBlockMessage({ enabled: false }), null);
});

test('the flag is what decides, and a blank value reads as unset', () => {
  process.env[BUBBLE_ENV] = '   ';
  assert.equal(nudelblaseBlockMessage(), null, 'whitespace is not a flag');

  process.env[BUBBLE_ENV] = '1';
  const message = nudelblaseBlockMessage();
  assert.equal(message.role, 'system');
  assert.ok(message.content.startsWith(NUDELBLASE_MARKER));

  delete process.env[BUBBLE_ENV];
  assert.equal(nudelblaseBlockMessage({ enabled: true })?.role, 'system', 'the override wins');
});

test('the block is one system message, and it is byte-identical on every call', () => {
  const first = nudelblaseBlockMessage({ enabled: true });
  const second = nudelblaseBlockMessage({ enabled: true });

  assert.equal(first.content, second.content, 'a constant block keeps the prefix cacheable');
  assert.equal(formatNudelblaseBlock(), first.content, 'the renderer is the only source');
});

test('the block rides the agent request, after the prompt and before the conversation', async () => {
  requests.length = 0;
  answers = [{ content: 'first reply' }];
  process.env[BUBBLE_ENV] = '1';

  const manager = createManager();
  await manager.processInput('chart the revenue');

  const request = agentRequests().at(0);
  assert.equal(request.messages[0].role, 'system');
  assert.match(request.messages[0].content, /MONCHO-CLI/, 'the agent prompt stays first');
  const block = blockOf(request);
  assert.ok(block, 'the block is on the request');
  // It rides before the conversation, so the model reads who is listening before the work.
  const blockIndex = request.messages.indexOf(block);
  const firstUser = request.messages.findIndex((m) => m.role === 'user');
  assert.ok(blockIndex < firstUser, 'the block precedes the conversation');

  delete process.env[BUBBLE_ENV];
});

test('the block is never a window chunk, so the session record stays the conversation', async () => {
  requests.length = 0;
  answers = [{ content: 'first reply' }];
  process.env[BUBBLE_ENV] = '1';

  const manager = createManager();
  await manager.processInput('chart the revenue');

  const carried = manager.contextWindow.chunks
    .some((chunk) => typeof chunk.content === 'string' && chunk.content.startsWith(NUDELBLASE_MARKER));
  assert.equal(carried, false, 'host data must not enter the window the record snapshots');
  assert.equal(
    manager.contextWindow.journal.some((chunk) => String(chunk.content ?? '').startsWith(NUDELBLASE_MARKER)),
    false,
    'nor the uncompacted journal',
  );

  delete process.env[BUBBLE_ENV];
});
