import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createNudelblaseEndpoint } from '../app/nudelblase-endpoint.js';
import { NUDELBLASE_TOOLS, refusalForMode, toolsForMode } from '../app/mode-policy.js';
import { registerSession, clearSession } from '../utils/host.js';
import { createNudelblase } from '../utils/nudelblase/model.js';
import {
  appendAsset, boardPath, clearOutbox, outboxPath, readAssetBytes, readBoard, readOutbox, writeBoard,
} from '../utils/nudelblase-store.js';

/**
 * The board, and the tools that reach it (`docs/protocol/nudelblase-assets`).
 *
 * The failure this exists for is concrete. A board was asked "what assets are in the
 * nudelblase?" and the agent ran `ls -la` and `find . -iname "*asset*"` — because the project
 * folder was the only thing it had ever been told about. The board's assets hang off the
 * bubble, and the bubble is written to disk by the endpoint that received it.
 */

const DIR = `agent/sessions-test-assets-${process.pid}`;
const ID = 'nud_assets';

const board = (overrides = {}) => createNudelblase({
  id: ID,
  conversation: { messages: [{ id: 'm1', role: 'user', text: 'make me a chart' }] },
  assets: [{ id: 'a1', kind: 'image', uri: 'chart.svg', label: 'the chart' }],
  ...overrides,
});

/** The endpoint with the real store, pointed at the scratch folder. */
const endpoint = () => createNudelblaseEndpoint({
  loadSession: () => ({ chunks: [] }),
  inject: () => true,
  writeBoard: (id, object) => writeBoard(id, object, { dir: DIR }),
  readOutbox: (id) => readOutbox(id, { dir: DIR }),
  clearOutbox: (id) => clearOutbox(id, { dir: DIR }),
  serveAsset: (sessionId, assetId) => readAssetBytes(sessionId, assetId, { dir: DIR }),
});

test.before(() => {
  fs.rmSync(DIR, { recursive: true, force: true });
  registerSession({ id: ID, dir: DIR });
});

test.after(() => {
  clearSession();
  fs.rmSync(DIR, { recursive: true, force: true });
});

test('the board the holder sent is written on every poll, so the bubble reads it as it was', () => {
  const sent = board();
  endpoint().answerOne(sent, null);

  const stored = readBoard(ID, { dir: DIR });
  assert.equal(stored.id, ID);
  assert.equal(stored.assets.length, 1, 'the assets the holder sent are on disk');
  assert.equal(stored.assets[0].uri, 'chart.svg');
  assert.ok(stored.at, 'and the board says when it arrived');
});

test('read_nudelblase answers the board instead of the project folder, which is the whole point', async () => {
  writeBoard(ID, board(), { dir: DIR });
  const { execute } = await import('../tools/read_nudelblase.js');

  const result = JSON.parse(await execute({ intent: 'answer what is in the board' }));

  assert.equal(result.status, 'success');
  assert.equal(result.assets.length, 1);
  assert.equal(result.assets[0].label, 'the chart');
  assert.match(result.message, /1 asset/);
});

test('read_nudelblase says so plainly when the board holds no assets', async () => {
  writeBoard(ID, board({ assets: [] }), { dir: DIR });
  const { execute } = await import('../tools/read_nudelblase.js');

  const result = JSON.parse(await execute({ intent: 'check for assets' }));

  // "none" is an answer; a section simply left out reads as "not told", which is how an agent
  // ends up going to look for itself.
  assert.equal(result.status, 'success');
  assert.deepEqual(result.assets, []);
  assert.match(result.message, /no assets/);
});

test('read_nudelblase refuses with a code when no board has been received', async () => {
  writeBoard('nud_never', board({ id: 'nud_never' }), { dir: DIR });
  fs.rmSync(`${DIR}/nud_never`, { recursive: true, force: true });
  registerSession({ id: 'nud_never', dir: DIR });
  const { execute } = await import('../tools/read_nudelblase.js');

  const result = JSON.parse(await execute({ intent: 'read a board nobody sent' }));

  assert.equal(result.status, 'error');
  assert.equal(result.code, 'NO_BOARD');
  assert.ok(result.guidance, 'and it says what to do instead');
  registerSession({ id: ID, dir: DIR });
});

test('attach_asset appends to the outbox and the endpoint delivers it on the next poll', async () => {
  clearOutbox(ID, { dir: DIR });
  const { execute } = await import('../tools/attach_asset.js');

  const attached = JSON.parse(await execute({
    uri: 'report/chart.svg', kind: 'image', label: 'revenue', intent: 'hand over the chart',
  }));
  assert.equal(attached.status, 'success');
  assert.equal(attached.asset.source, 'agent', 'the agent is the one serving it');

  const reply = endpoint().answerOne(board({ assets: [] }), null);
  assert.equal(reply.status, 200);
  assert.equal(reply.body.assets.length, 1, 'the holder is handed the asset');
  assert.match(reply.body.assets[0].uri, /^\/asset\//, 'the holder is handed a route it can fetch');
});

test('a project path is published at the byte route, and the route serves the bytes', async () => {
  clearOutbox(ID, { dir: DIR });
  const { execute } = await import('../tools/attach_asset.js');
  fs.mkdirSync(`${DIR}/work`, { recursive: true });
  fs.writeFileSync(`${DIR}/work/chart.svg`, '<svg/>');

  // The holder cannot read the agent's tree, so the uri it is handed must be a route.
  const attached = JSON.parse(await execute({ uri: `${DIR}/work/chart.svg`, kind: 'image/svg+xml' }));
  assert.equal(attached.status, 'success');
  assert.match(attached.asset.uri, /^\/asset\//, 'the uri is the agent route, not a project path');

  // ...and that route really serves the bytes, which is what makes the asset reachable.
  const [, , sessionId, assetId] = attached.asset.uri.split('/');
  const served = readAssetBytes(sessionId, assetId, { dir: DIR });
  assert.ok(served, 'the route resolves');
  assert.equal(served.bytes.toString('utf-8'), '<svg/>');
  assert.equal(served.kind, 'image/svg+xml');
});

test('attaching the same file twice replaces rather than duplicating', async () => {
  clearOutbox(ID, { dir: DIR });
  const { execute } = await import('../tools/attach_asset.js');
  fs.mkdirSync(`${DIR}/work`, { recursive: true });
  fs.writeFileSync(`${DIR}/work/twice.svg`, '<svg/>');

  const first = JSON.parse(await execute({ uri: `${DIR}/work/twice.svg` }));
  const second = JSON.parse(await execute({ uri: `${DIR}/work/twice.svg` }));
  assert.equal(first.asset.id, second.asset.id, 'the id is derived from the path, so it is stable');
  assert.equal(readOutbox(ID, { dir: DIR }).assets.length, 1, 'so the board holds one asset');
});

test('a URL is passed through untouched, because the agent is not serving it', async () => {
  clearOutbox(ID, { dir: DIR });
  const { execute } = await import('../tools/attach_asset.js');

  const attached = JSON.parse(await execute({ uri: 'https://example.test/a.svg' }));
  assert.equal(attached.asset.uri, 'https://example.test/a.svg');
});

test('the endpoint answers GET on the asset route with the bytes, over a real socket', async () => {
  // The unit tests above call the store directly. This one goes through the socket, because
  // the failure it exists for was a browser that could see the asset and not fetch it.
  clearOutbox(ID, { dir: DIR });
  const { execute } = await import('../tools/attach_asset.js');
  fs.mkdirSync(`${DIR}/work`, { recursive: true });
  fs.writeFileSync(`${DIR}/work/served.svg`, '<svg>served</svg>');

  const attached = JSON.parse(await execute({ uri: `${DIR}/work/served.svg`, kind: 'image/svg+xml' }));
  const server = endpoint().listen({ port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const { port } = server.address();
    const response = await fetch(`http://127.0.0.1:${port}${attached.asset.uri}`);
    assert.equal(response.status, 200, 'the route serves the asset');
    assert.equal(response.headers.get('content-type'), 'image/svg+xml');
    assert.equal(await response.text(), '<svg>served</svg>');
    assert.equal(response.headers.get('access-control-allow-origin'), '*', 'a browser may read it');

    // A route that names nothing is a 404, which is what the holder reports as unreachable.
    const missing = await fetch(`http://127.0.0.1:${port}/asset/${ID}/nope`);
    assert.equal(missing.status, 404);
  } finally {
    server.close();
  }
});

test('an asset is keyed by id, so producing it twice replaces rather than duplicates', () => {
  clearOutbox(ID, { dir: DIR });
  appendAsset(ID, { id: 'a9', uri: 'one.svg' }, { dir: DIR });
  appendAsset(ID, { id: 'a9', uri: 'two.svg' }, { dir: DIR });

  const outbox = readOutbox(ID, { dir: DIR });
  assert.equal(outbox.assets.length, 1, 'the same id is one asset');
  assert.equal(outbox.assets[0].uri, 'two.svg', 'and the later one wins');
});

test('the outbox is emptied once delivered, so a later poll can still answer 204', () => {
  clearOutbox(ID, { dir: DIR });
  appendAsset(ID, { id: 'a10', uri: 'x.svg' }, { dir: DIR });

  const first = endpoint().answerOne(board({ assets: [] }), null);
  assert.equal(first.body.assets.length, 1);
  assert.deepEqual(readOutbox(ID, { dir: DIR }).assets, [], 'the holder has it now');

  // The second poll has nothing to add, which is what makes a repeated poll a no-op.
  const second = endpoint().answerOne(board({ assets: [] }), null);
  assert.equal(second.status, 204);
});

test('an asset is not delivered while a turn is in flight, because it is not finished work', () => {
  clearOutbox(ID, { dir: DIR });
  appendAsset(ID, { id: 'a11', uri: 'half.svg' }, { dir: DIR });

  const busy = createNudelblaseEndpoint({
    loadSession: () => ({ chunks: [] }),
    inject: () => true,
    isWorking: () => true,
    readOutbox: (id) => readOutbox(id, { dir: DIR }),
    clearOutbox: (id) => clearOutbox(id, { dir: DIR }),
  });

  const reply = busy.answerOne(board({ assets: [] }), null);
  assert.ok(!reply.body?.assets, 'a file the agent is still writing is not handed over');
  assert.equal(readOutbox(ID, { dir: DIR }).assets.length, 1, 'and it stays in the outbox');
});

test('the board tools are offered to a bubble and never to a terminal session', () => {
  const tools = [
    { type: 'function', function: { name: 'read_file' } },
    { type: 'function', function: { name: 'read_nudelblase' } },
    { type: 'function', function: { name: 'attach_asset' } },
    { type: 'function', function: { name: 'query_holder' } },
  ];

  // `main.js` filters by the flag; the set itself is what this proves is closed.
  const offered = tools.filter((tool) => NUDELBLASE_TOOLS.includes(tool.function.name));
  assert.deepEqual(offered.map((t) => t.function.name), ['read_nudelblase', 'attach_asset', 'query_holder']);
  assert.ok(!NUDELBLASE_TOOLS.includes('read_file'), 'a project reader is not a board tool');
});

test('the board tools are allowed in every mode, because they touch the board and not the project', () => {
  for (const name of NUDELBLASE_TOOLS) {
    for (const mode of ['chat', 'design', 'work']) {
      assert.equal(refusalForMode(mode, { name, args: { intent: 'x' } }), null, `${name} in ${mode}`);
    }
  }
  // And they reach the offered list in the read-only modes, which is where a bubble usually is.
  const list = [{ type: 'function', function: { name: 'attach_asset' } }];
  assert.deepEqual(toolsForMode('chat', list).map((t) => t.function.name), ['attach_asset']);
});

test('the store keeps the board inside the session folder, and refuses an id that could escape', () => {
  assert.equal(boardPath('abc', { dir: 'agent/sessions' }), 'agent/sessions/abc/nudelblase.json');
  assert.equal(outboxPath('abc', { dir: 'agent/sessions' }), 'agent/sessions/abc/nudelblase-out.json');
  for (const bad of ['../escape', 'a/b', 'a\\b', '']) {
    assert.throws(() => boardPath(bad, { dir: 'agent/sessions' }), `${JSON.stringify(bad)} must be refused`);
  }
});

test('the brief renders the assets, requests and state of the bubble, and says the board is not the project folder', async () => {
  const { formatNudelblaseBrief } = await import('../utils/nudelblase-brief.js');

  const text = formatNudelblaseBrief({
    id: ID,
    assets: [{ id: 'a1', kind: 'image', uri: 'chart.svg', label: 'the chart', source: 'holder' }],
    query: [{ id: 'q1', kind: 'fetch', state: 'requested', uri: 'data.csv' }],
    state: { phase: 'idle' },
  });

  assert.match(text, /chart\.svg/, 'the asset is named');
  assert.match(text, /data\.csv/, 'the request is named');
  assert.match(text, /idle/, 'the state is named');
  assert.match(text, /not\*\* the project folder/, 'and it says where the assets are not');
});

test('the brief is bounded, so a huge board cannot spend the window', async () => {
  const { formatNudelblaseBrief } = await import('../utils/nudelblase-brief.js');

  const assets = Array.from({ length: 200 }, (_, i) => ({ id: `a${i}`, uri: `f${i}.svg` }));
  const text = formatNudelblaseBrief({ id: ID, assets }, { maxChars: 500 });

  assert.ok(text.length < 700, 'the brief is bounded');
  assert.match(text, /larger than the 500 characters/, 'and it says what it left out');
});