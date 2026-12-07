import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PROTOCOL_CONFIG_KEYS,
  PROTOCOL_VERSION,
  REPLY_RESERVED_KEYS,
  createNudelblase,
  normalizeNudelblase,
  normalizeRequest,
} from '../utils/nudelblase/model.js';
import { isCompatible, parseVersion, versionMajor } from '../utils/nudelblase/protocol.js';
import { mergeReply, replyIsEmpty } from '../utils/nudelblase/exchange.js';
import {
  validateAssets,
  validateNudelblase,
  validateReply,
  validateRequests,
} from '../utils/nudelblase/validate.js';

/**
 * The nudelblase protocol core (`noodles.md`): the object's shape, the version rule, the
 * idempotent merge, and the conformance suite an agent runs before it answers.
 */

const object = (overrides = {}) => createNudelblase({
  id: 'nud_test',
  agentUri: 'https://agent.example/nudelblase',
  ...overrides,
});

test('a fetch request keeps the upload route it names, so the holder can fulfil it', () => {
  // `noodles.md` §6.1: a `fetch` is fulfilled either by the holder adding an asset or by
  // POSTing the bytes to the `uploadUri` the request carries. A normaliser that dropped the
  // member would leave the holder with a route it was told about and cannot see.
  const request = normalizeRequest({
    id: 'r1',
    kind: 'fetch',
    uri: 'remote://board.example/photo.png',
    uploadUri: 'https://agent.example/asset/nud_test/r1',
    why: 'the photo the user attached',
    state: 'requested',
  });

  assert.equal(request.uploadUri, 'https://agent.example/asset/nud_test/r1');
  assert.equal(request.uri, 'remote://board.example/photo.png');
  // Absent is absent: a request that names no route is not given an empty one.
  assert.equal(normalizeRequest({ id: 'r2', kind: 'fetch', uri: 'x' }).uploadUri, undefined);
});

test('a fetch request without a uri is refused, and the upload route does not stand in for it', () => {
  // The `uri` is what the agent asked for; `uploadUri` is only where the answer may be
  // delivered. A request naming one and not the other is still incomplete (§6).
  const check = validateRequests([{ id: 'r1', kind: 'fetch', state: 'requested' }]);
  assert.equal(check.ok, false);
    assert.ok(check.issues.some((i) => i.code === 'MISSING_URI'));
  });

test('a nudelblase is a JSON Canvas group node carrying the four protocol members', () => {
  const node = object({ label: 'Chart room', x: -120, y: 480 });
  assert.equal(node.type, 'group');
  assert.equal(node.id, 'nud_test');
  assert.equal(node.version, PROTOCOL_VERSION);
  assert.equal(node.x, -120);
  assert.equal(node.y, 480);
  assert.deepEqual(node.conversation.messages, []);
  assert.deepEqual(node.assets, []);
  assert.equal(node.state.phase, 'idle');
  assert.equal(node.config.agentUri, 'https://agent.example/nudelblase');
});

test('normalizeNudelblase refuses a document with no id, because every merge keys on identity', () => {
  assert.throws(() => normalizeNudelblase({ conversation: { messages: [] } }), /must carry an id/);
  assert.throws(() => normalizeNudelblase('not an object'), /must be a JSON object/);
});

test('a missing assets array reads as an empty one, so a lenient reader never fails', () => {
  const node = normalizeNudelblase({ id: 'nud_x', conversation: { messages: [] }, config: {} });
  assert.deepEqual(node.assets, []);
  assert.deepEqual(node.conversation.messages, []);
});

test('a message role outside the three-word vocabulary is mapped, never passed through', () => {
  const node = normalizeNudelblase({
    id: 'nud_x',
    conversation: { messages: [{ id: 'm1', role: 'assistant', text: 'hi' }] },
    config: {},
  });
  assert.equal(node.conversation.messages[0].role, 'agent');
});

test('an asset keeps its protocol members and gathers its presentation members into view', () => {
  const node = normalizeNudelblase({
    id: 'nud_x',
    conversation: { messages: [] },
    assets: [{ id: 'a1', kind: 'image', uri: 'https://board.example/a1', source: 'agent', angle: 0, distance: 210 }],
    config: {},
  });
  const [asset] = node.assets;
  assert.equal(asset.kind, 'image');
  assert.equal(asset.source, 'agent');
  assert.deepEqual(asset.view, { angle: 0, distance: 210 });
});

test('while the major is 0 compatibility is decided on major.minor, so a pre-1.0 minor bump breaks', () => {
  // The protocol is concept work, so the minor is the breaking axis (`noodles.md` §10).
  assert.equal(isCompatible('0.1.0').ok, true, 'the version this build speaks');
  assert.equal(isCompatible('0.1.9').ok, true, 'a patch bump is additive');
  assert.equal(isCompatible('0.2.0').ok, false, 'a minor bump may break a peer');
  assert.equal(isCompatible('0.2.0').code, 'MINOR_MISMATCH');
  assert.equal(isCompatible('1.0.0').ok, false, 'a different major is a different protocol');
  assert.equal(isCompatible('1.0.0').code, 'MAJOR_MISMATCH');
});

test('from 1.0.0 on compatibility is decided on the major alone', () => {
  // Once stable, a minor or patch bump is additive and an older peer ignores it.
  assert.equal(isCompatible('1.0.0', '1.0.0').ok, true);
  assert.equal(isCompatible('1.9.4', '1.0.0').ok, true, 'a minor bump is additive past 1.0');
  assert.equal(isCompatible('2.0.0', '1.0.0').ok, false);
  assert.equal(isCompatible('2.0.0', '1.0.0').code, 'MAJOR_MISMATCH');
});

test('an unversioned document is accepted and stamped, and an unreadable one is refused', () => {
  assert.equal(isCompatible(undefined).ok, true);
  assert.equal(isCompatible(undefined).stamp, true);
  assert.equal(isCompatible(null).stamp, true);
  assert.equal(isCompatible('  ').stamp, true);
  assert.equal(isCompatible('v2').ok, false);
  assert.equal(isCompatible('v2').code, 'UNREADABLE_VERSION');
  assert.equal(isCompatible('v2').stamp, false);
});

test('parseVersion reads the three numbers and refuses anything else', () => {
  assert.deepEqual(parseVersion('1.2.3'), { major: 1, minor: 2, patch: 3, text: '1.2.3' });
  assert.equal(parseVersion('nope'), null);
  assert.equal(parseVersion(''), null);
  assert.equal(versionMajor('1.2.3'), 1);
});

test('a reply is a patch, and merging it appends only what the holder lacks', () => {
  const held = object({ messages: [{ id: 'm1', role: 'user', text: 'chart the revenue' }] });
  const reply = {
    id: 'nud_test',
    conversation: { messages: [{ id: 'm2', role: 'agent', text: 'working on it' }] },
    state: { phase: 'working' },
  };
  const merged = mergeReply(held, reply);
  assert.equal(merged.changed, true);
  assert.equal(merged.applied.messages, 1);
  assert.equal(merged.object.conversation.messages.length, 2);
  assert.equal(merged.object.state.phase, 'working');
});

test('merging is idempotent: the same reply twice changes nothing the second time', () => {
  const held = object();
  const reply = {
    id: 'nud_test',
    conversation: { messages: [{ id: 'm2', role: 'agent', text: 'working on it' }] },
  };
  const once = mergeReply(held, reply);
  const twice = mergeReply(once.object, reply);
  assert.equal(once.object.conversation.messages.length, 1);
  assert.equal(twice.object.conversation.messages.length, 1, 'the repeat must not append again');
  assert.equal(twice.applied.messages, 0);
});

test('an asset is keyed by id, so a changed asset replaces the one it names', () => {
  const held = object({ assets: [{ id: 'a1', kind: 'image', uri: 'https://board.example/old', source: 'agent' }] });
  const merged = mergeReply(held, { id: 'nud_test', assets: [{ id: 'a1', kind: 'image', uri: 'https://board.example/new', source: 'agent' }] });
  assert.equal(merged.object.assets.length, 1);
  assert.equal(merged.object.assets[0].uri, 'https://board.example/new');
});

test('a reply cannot move or renumber the node: the holder stays sovereign', () => {
  const held = object({ x: 10, y: 20, label: 'Chart room' });
  const merged = mergeReply(held, { id: 'nud_other', x: 999, y: 999, label: 'Renamed', width: 1 });
  assert.equal(merged.object.id, 'nud_test');
  assert.equal(merged.object.x, 10);
  assert.equal(merged.object.y, 20);
  assert.equal(merged.object.label, 'Chart room');
  assert.deepEqual(merged.ignored.sort(), ['label', 'width', 'x', 'y']);
});

test('a reply cannot set the branch relation, which is fixed at creation', () => {
  const held = object({ branchOf: 'nud_parent' });
  const merged = mergeReply(held, { id: 'nud_test', config: { branchOf: 'nud_other', pollMs: 5000 } });
  assert.equal(merged.object.config.branchOf, 'nud_parent');
  assert.equal(merged.object.config.pollMs, 5000);
});

test('a reply carrying nothing is empty, so the honest answer is 204', () => {
  assert.equal(replyIsEmpty({ id: 'nud_test' }), true);
  assert.equal(replyIsEmpty({ id: 'nud_test', state: { phase: 'idle' } }), false);
  assert.equal(replyIsEmpty({ id: 'nud_test', conversation: { messages: [{ id: 'm1', role: 'agent', text: 'hi' }] } }), false);
});

test('validateNudelblase accepts a whole object and refuses a wrong node type', () => {
  assert.equal(validateNudelblase(object()).ok, true);
  const wrong = validateNudelblase({ ...object(), type: 'text' });
  assert.equal(wrong.ok, false);
  assert.ok(wrong.errors.some((entry) => entry.code === 'WRONG_TYPE'));
});

test('validateNudelblase refuses a major mismatch rather than guessing', () => {
  const result = validateNudelblase({ ...object(), version: '2.0.0' });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((entry) => entry.code === 'MAJOR_MISMATCH'));
});

test('validateReply refuses a reserved key and warns about a non-protocol config key', () => {
  // `id` is carried by a reply — it names the node — so it is not a reserved key.
  assert.equal(validateReply({ id: 'nud_test' }).ok, true);
  const reserved = validateReply({ id: 'nud_test', x: 5 });
  assert.equal(reserved.ok, false);
  assert.ok(reserved.errors.some((entry) => entry.code === 'RESERVED_KEY'));
  assert.equal(validateReply({ id: 'nud_test', config: { branchOf: 'nud_x' } }).ok, false);
  const viewKey = validateReply({ id: 'nud_test', config: { radius: 210 } });
  assert.equal(viewKey.ok, true);
  assert.ok(viewKey.warnings.some((entry) => entry.code === 'NON_PROTOCOL_CONFIG'));
});

test('a blob: uri is a warning, not a refusal, and a localhost uri is flagged', () => {
  const blob = validateAssets([{ id: 'a1', kind: 'image', uri: 'blob:http://x/1', source: 'agent' }]);
  assert.equal(blob.ok, true);
  assert.ok(blob.warnings.some((entry) => entry.code === 'UNFETCHABLE_URI'));
  const local = validateAssets([{ id: 'a1', kind: 'image', uri: 'http://localhost:9001/a.svg', source: 'agent' }]);
  assert.ok(local.warnings.some((entry) => entry.code === 'LOCALHOST_URI'));
});

test('a large inline data: uri is flagged as worth masking, and a small one is not', () => {
  const big = validateAssets([{
    id: 'a1', kind: 'application/json', source: 'agent',
    uri: `data:application/json;base64,${'A'.repeat(5000)}`,
  }]);
  assert.equal(big.ok, true, 'inline is legal, not an error');
  assert.ok(big.warnings.some((entry) => entry.code === 'INLINE_ASSET'), 'a payload that travels every poll is flagged');

  const small = validateAssets([{ id: 'a1', kind: 'text', uri: 'data:text/plain;base64,QUJD', source: 'agent' }]);
  assert.equal(small.warnings.some((entry) => entry.code === 'INLINE_ASSET'), false, 'a small inline value is fine');
});

test('a sha256: uri that disagrees with the sha256 member is flagged, and one that agrees is not', () => {
  const digest = 'a'.repeat(64);
  const agree = validateAssets([{ id: 'a1', kind: 'text', uri: `sha256:${digest}`, sha256: digest, source: 'agent' }]);
  assert.equal(agree.warnings.some((entry) => entry.code === 'DIGEST_MISMATCH'), false);

  const disagree = validateAssets([{ id: 'a1', kind: 'text', uri: `sha256:${digest}`, sha256: 'b'.repeat(64), source: 'agent' }]);
  assert.ok(disagree.warnings.some((entry) => entry.code === 'DIGEST_MISMATCH'), 'unverifiable bytes are named');
});

test('a duplicate id is reported as a warning, because merging keys on it', () => {
  const result = validateNudelblase({
    ...object(),
    conversation: { messages: [{ id: 'm1', role: 'user', text: 'a' }, { id: 'm1', role: 'agent', text: 'b' }] },
  });
  assert.equal(result.ok, true);
  assert.ok(result.warnings.some((entry) => entry.code === 'DUPLICATE_ID'));
});

test('the protocol config keys are the four a peer must honour, and branchOf is one', () => {
  assert.deepEqual(PROTOCOL_CONFIG_KEYS, ['agentUri', 'pollMs', 'autoPoll', 'branchOf']);
  assert.ok(REPLY_RESERVED_KEYS.includes('x'));
  assert.equal(REPLY_RESERVED_KEYS.includes('id'), false, 'a reply names the node it answers');
});
