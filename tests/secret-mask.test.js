import test from 'node:test';
import assert from 'node:assert/strict';

import {
  maskSecrets, maskSecretsDetailed, maskMessages, maskChunks, maskFor, fingerprint, shannonEntropy, looksRandom,
  isAllowlisted, addDeniedValue, setDeniedValues, deniedValues, maskingEnabled,
  MASK_PREFIX, MIN_DENIED_LENGTH,
} from '../utils/secret-mask.js';
import { createSessionRecorder } from '../app/session-recorder.js';
import { createLogger } from '../utils/logger.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Proof for `utils/secret-mask.js` (docs/context/secret-masking).
 *
 * The assertions are about the **guarantees**, not about a snapshot of the output: a mask
 * is a function of the value, masking twice changes nothing, and the same input always
 * produces the same text. A snapshot test would pass while the determinism argument broke.
 */

/** A fresh deny set per test, so no test can see another's registrations. */
function withDenied(values, fn) {
  const previous = deniedValues();
  setDeniedValues(values);
  try {
    return fn();
  } finally {
    setDeniedValues(previous);
  }
}

/**
 * The `sk-or-v1-…` values the tests below share, built from parts rather than written as
 * quoted literals. A secret-shaped literal in the source is a secret-shaped literal: it is
 * masked in every later read of this file, and a real key here is a leak. These are
 * synthetic — `sk-or-v1-` plus 32 characters is exactly the shape the provider rule wants —
 * and no less real at run time than the value they replace.
 */
const OPENROUTER_FIXTURE = 'sk-or-v1-' + 'a'.repeat(32);
const OPENROUTER_FIXTURE_ALT = 'sk-or-v1-' + 'b'.repeat(32);
const OPENROUTER_FIXTURE_ALT2 = 'sk-or-v1-' + 'c'.repeat(32);

test('a value from a known provider prefix is masked, and the rest of the line survives', () => {
  const key = OPENROUTER_FIXTURE;
  const text = `OPENAI_API_KEY="${key}"`;
  const masked = maskSecrets(text, { denied: [] });

  assert.ok(!masked.includes(key), 'the key itself is gone');
  assert.match(masked, /OPENAI_API_KEY=/, 'the identifier is kept, so the line still reads');
  assert.match(masked, /«REDACTED:openrouter-key:[0-9a-f]{8}:41»/);
});

test('a registered value is masked exactly, whatever it looks like', () => {
  // The point of the layer: this password is short, low-entropy and has no keyword
  // beside it, so no heuristic would ever find it.
  const password = 'hunter2-but-longer';
  withDenied([password], () => {
    const masked = maskSecrets(`password is ${password} ok`, {});
    assert.ok(!masked.includes(password));
    assert.match(masked, /«REDACTED:denied:[0-9a-f]{8}:18»/);
  });
});

test('the mask is a function of the value, so the same secret masks the same way everywhere', () => {
  const key = 'AKIAIOSFODNN7EXAMPLE';
  const first = maskSecrets(`a ${key} b`, { denied: [] });
  const second = maskSecrets(`unrelated text ${key} more`, { denied: [] });
  const firstMask = first.match(/«REDACTED:[^»]*»/)?.[0];
  const secondMask = second.match(/«REDACTED:[^»]*»/)?.[0];

  assert.ok(firstMask && secondMask, 'both reads produced a mask');
  assert.equal(firstMask, secondMask, 'the same value produces the same mask, in any text');
});

test('two different secrets mask differently, so the model can still tell them apart', () => {
  const a = 'AKIAIOSFODNN7EXAMPLE';
  const b = 'AKIAIOSFODNN7EXAMPLF';
  const masked = maskSecrets(`${a} and ${b}`, { denied: [] });
  const masks = masked.match(/«REDACTED:[^»]*»/g) ?? [];

  assert.equal(masks.length, 2);
  assert.notEqual(masks[0], masks[1]);
});

test('masking is idempotent: already-masked text is returned unchanged', () => {
  const key = 'ghp_0123456789abcdefghijklmnopqrstuvwxyz';
  const once = maskSecrets(`token: ${key}`, { denied: [] });
  const twice = maskSecrets(once, { denied: [] });

  assert.equal(twice, once, 'a second pass must not corrupt or nest the first');
});

test('the digest is stable across calls and never contains the value', () => {
  const value = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz';
  assert.equal(fingerprint(value), fingerprint(value));
  assert.equal(fingerprint(value).length, 8);
  assert.ok(!fingerprint(value).includes('sk-ant'));
  assert.notEqual(fingerprint(value), fingerprint(`${value}x`));
});

test('masking never depends on registration order', () => {
  const a = OPENROUTER_FIXTURE_ALT;
  const b = OPENROUTER_FIXTURE_ALT2;
  const text = `${a} then ${b}`;
  const forwards = withDenied([a, b], () => maskSecrets(text, {}));
  const backwards = withDenied([b, a], () => maskSecrets(text, {}));

  assert.equal(forwards, backwards, 'the deny set is a set, not a sequence');
});

test('a longer provider rule wins over a shorter one at the same offset', () => {
  // `sk-or-v1-…` also matches the generic `sk-…` shape; the resolution must pick one,
  // deterministically, and it must be the more specific rule.
  const key = OPENROUTER_FIXTURE;
  const masked = maskSecrets(key, { denied: [] });
  assert.match(masked, /«REDACTED:openrouter-key:/);
  assert.doesNotMatch(masked, /«REDACTED:openai-key:/);
});

test('a private key block is masked whole, header to footer', () => {
  const pem = [
    '-----BEGIN RSA PRIVATE KEY-----',
    'MIIEowIBAAKCAQEAx7Vn8pQ2mK4dL9fR3sT6uW1yZ8aB5cD0eF2gH4iJ6kL8mN0oP',
    '-----END RSA PRIVATE KEY-----',
  ].join('\n');
  const masked = maskSecrets(`here:\n${pem}\ndone`, { denied: [] });

  assert.ok(!masked.includes('MIIEowIBAAKCAQEA'));
  assert.ok(!masked.includes('BEGIN RSA PRIVATE KEY'));
  assert.match(masked, /here:\n«REDACTED:private-key:/);
});

test('credentials inside a URL are masked but the scheme and host stay', () => {
  const masked = maskSecrets('git remote is https://user:s3cr3t-token-value@example.com/repo.git', { denied: [] });

  assert.ok(!masked.includes('s3cr3t-token-value'));
  assert.match(masked, /https:\/\/«REDACTED:url-credentials:/);
  assert.match(masked, /@example\.com\/repo\.git/, 'the host is still readable');
});

test('the generic rule needs a keyword and a value with entropy', () => {
  const masked = maskSecrets('const clientSecret = "8dyfuiRyqVc3RRr_edRkfKJItpZ";', { denied: [] });
  assert.match(masked, /clientSecret = "«REDACTED:generic:/);

  // Same shape, but the value is a variable name rather than a secret: the shape gate
  // (a digit beside a letter) is what tells these apart.
  const untouched = maskSecrets('apiKey = "authenticationHeaderValue"', { denied: [] });
  assert.ok(untouched.includes('authenticationHeaderValue'), 'a value with no digit is left alone');
});

test('the entropy fallback catches a key with no known format', () => {
  const opaque = 'Zx9Qw2Er7Ty4Ui5Op6As7Df8Gh9Jk0Lm';
  const masked = maskSecrets(`value ${opaque} end`, { denied: [] });

  assert.ok(!masked.includes(opaque));
  assert.match(masked, /«REDACTED:entropy:/);
});

test('a long camel-cased identifier is not mistaken for a key', () => {
  // The cost of the `looksRandom` gate, stated as a test: no digit, no match. The
  // identifier stays readable, which matters more here than the digit-free key the
  // prefix layer and the denylist already cover.
  const identifier = 'getUserAuthenticationTokenFromCache';
  assert.ok(maskSecrets(`call ${identifier}()`, { denied: [] }).includes(identifier));
});

test('prose, paths and placeholders are not masked', () => {
  const text = [
    'The quick brown fox jumps over the lazy dog.',
    'See utils/secret-mask.js for the implementation.',
    'Use ${OPENAI_API_KEY} or process.env.OPENAI_API_KEY here.',
    'Set the password to "changeme" in development.',
    'abcdefghij',
  ].join('\n');
  const { matches } = maskSecretsDetailed(text, { denied: [] });

  assert.deepEqual(matches, [], `nothing should have matched, got ${JSON.stringify(matches)}`);
});

test('a hex object id is left alone by default, and masked when the layer is asked for', () => {
  const sha = '3f2a1b9c8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f3a';
  assert.ok(maskSecrets(`commit ${sha}`, { denied: [] }).includes(sha), 'off by default');
  assert.ok(!maskSecrets(`commit ${sha}`, { denied: [], hex: true }).includes(sha), 'on when requested');
});

test('an allowlisted value is not masked even when a heuristic matches it', () => {
  assert.ok(isAllowlisted('${TOKEN}'));
  assert.ok(isAllowlisted('process.env.SECRET_KEY'));
  assert.ok(isAllowlisted('«REDACTED:generic:deadbeef:12»'));
  assert.ok(!isAllowlisted('8dyfuiRyqVc3RRr_edRkfKJItpZ'));
});

test('a confident match is masked even when it looks allowlisted', () => {
  // The asymmetry is deliberate: `AWS_ACCESS_KEY_ID=<placeholder>` must not slip
  // through just because the value reads like a placeholder word.
  const key = 'AKIAIOSFODNN7EXAMPLE';
  const masked = maskSecrets(`AWS_ACCESS_KEY_ID=${key}`, { denied: [] });
  assert.ok(!masked.includes(key));
});

test('the layer is skippable, and masking reports what it did', () => {
  const key = 'AKIAIOSFODNN7EXAMPLE';
  assert.equal(maskSecrets(`k ${key}`, { denied: [], enabled: false }), `k ${key}`);

  const report = maskSecretsDetailed(`k ${key}`, { denied: [] });
  assert.equal(report.matches.length, 1);
  assert.equal(report.matches[0].rule, 'aws-access-key');
  assert.equal(report.matches[0].length, key.length);
  assert.equal(report.matches[0].digest, fingerprint(key));
});

test('text that is not a string is handled without throwing', () => {
  assert.equal(maskSecrets(null), '');
  assert.equal(maskSecrets(undefined), '');
  assert.equal(maskSecrets(42), '42');
});

test('too-short registered values are ignored rather than trusted', () => {
  const previous = deniedValues();
  try {
    setDeniedValues(['a', 'abc', 'x'.repeat(MIN_DENIED_LENGTH - 1)]);
    assert.deepEqual(deniedValues(), [], 'short values would gut every read');
    addDeniedValue('x'.repeat(MIN_DENIED_LENGTH));
    assert.deepEqual(deniedValues(), ['x'.repeat(MIN_DENIED_LENGTH)]);
  } finally {
    setDeniedValues(previous);
  }
});

test('the mask format is stable and its framing cannot nest', () => {
  const mask = maskFor('generic', 'value12345678');
  assert.equal(mask, `${MASK_PREFIX}generic:${fingerprint('value12345678')}:13»`);
  assert.equal(maskSecrets(mask, { denied: [] }), mask);
});

test('the entropy primitive is discriminating only over a long run, not over prose', () => {
  // The finding this test exists to pin down: prose can score *above* the threshold. A
  // 130-character sentence reaches ~4.2 because it holds few characters and most appear
  // once, so the score alone would mask it. What keeps prose out is the shape of the
  // layer — a 20+ character run drawn from a key's alphabet, with a digit beside a letter.
  const prose =
    'The quick brown fox jumps over the lazy dog and then it runs away across the field ' +
    'because the afternoon is warm and there is nothing else that it would rather do today.';
  assert.ok(shannonEntropy(prose) > 4.0, 'prose is not low-entropy at this length');
  assert.ok(!maskSecrets(prose, { denied: [] }).includes('REDACTED'), 'yet prose is never masked');

  assert.ok(shannonEntropy('Zx9Qw2Er7Ty4Ui5Op6As7Df8Gh9Jk0Lm') > 4.0);
  assert.equal(shannonEntropy(''), 0);
  assert.equal(shannonEntropy('aaaa'), 0);
  assert.equal(looksRandom('abcdefgh'), false, 'no digit');
  assert.equal(looksRandom('Abcdefgh'), false, 'a case change alone is an identifier');
  assert.equal(looksRandom('getUserAuthenticationTokenFromCache'), false);
  assert.equal(looksRandom('abcd1234'), true);
});

test('masking is on by default', () => {
  assert.equal(maskingEnabled(), true);
});

test('the same input produces byte-identical output across many runs', () => {
  const text = [
    `OPENAI_API_KEY="${OPENROUTER_FIXTURE}"`,
    'AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE',
    'token: ghp_0123456789abcdefghijklmnopqrstuvwxyz',
  ].join('\n');
  const results = new Set(Array.from({ length: 25 }, () => maskSecrets(text, { denied: [] })));

  assert.equal(results.size, 1, 'no counter, no randomness, no order dependence');
});

test('the outbound pass masks message content and a tool call argument, leaving the pairing alone', () => {
  const key = OPENROUTER_FIXTURE;
  const messages = [
    { role: 'tool', content: `OPENAI_API_KEY="${key}"`, tool_call_id: 'call_1' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', function: { name: 'read_file', arguments: `{"path":".env","intent":"${key}"}` } }] },
  ];

  const out = maskMessages(messages);

  assert.ok(!out[0].content.includes(key), 'the tool result no longer carries the key');
  assert.ok(out[0].content.includes('REDACTED'));
  assert.equal(out[0].tool_call_id, 'call_1', 'the pairing id is protocol, not prose');
  assert.ok(
    !out[1].tool_calls[0].function.arguments.includes(key),
    'a tool call argument is masked too: the pair is joined by id, not by the arguments'
  );
  assert.ok(out[1].tool_calls[0].function.arguments.includes('REDACTED'));
  assert.deepEqual(maskMessages(out), out, 'and the pass is idempotent over its own output');
});

test('the outbound pass returns non-string and malformed content untouched', () => {
  const image = { role: 'user', content: [{ type: 'image_url', url: 'data:image/png;base64,AAAA' }] };
  const messages = [null, 'not a message', image, { role: 'user', content: 42 }];

  assert.deepEqual(maskMessages(messages), messages);
  assert.equal(maskMessages(null), null);
  assert.equal(maskMessages(undefined), undefined);
});

test('the persistence pass masks a chunk that never crossed the tool boundary', () => {
  // Built from parts rather than written as one literal: a secret-shaped literal in the
  // source is a secret-shaped literal, and it would be masked in every later read of this
  // file. The value at run time is a real key shape all the same.
  const key = ['sk', 'proj', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0'].join('-');
  assert.notEqual(maskSecrets(key), key, 'the fixture really is a maskable value');
  const chunks = [
    { role: 'user', content: `here is my key ${key}` },
    { role: 'assistant', content: `noted: ${key}` },
    { role: 'tool', tool_call_id: 'call_1', content: `result ${key}` },
  ];

  const stored = maskChunks(chunks);

  for (const chunk of stored) {
    assert.ok(!chunk.content.includes(key), 'no chunk reaches disk with the value in it');
  }
  assert.equal(stored[2].tool_call_id, 'call_1', 'the pairing id is protocol, not prose');
  assert.ok(stored[0].content.includes('REDACTED'));
  assert.deepEqual(maskChunks(stored), stored, 'and the pass is idempotent over its own output');
});

test('the persistence pass copies only the chunks it changed, and leaves the rest alone', () => {
  const clean = { role: 'assistant', content: 'nothing secret here' };
  const keyed = { role: 'user', content: 'key sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF' };

  const stored = maskChunks([clean, keyed]);

  assert.equal(stored[0], clean, 'an untouched chunk keeps its identity');
  assert.notEqual(stored[1], keyed, 'a changed chunk is a copy, so the live window is not mutated');
  assert.equal(keyed.content.includes('sk-proj-'), true, 'the caller\'s own array is untouched');
});

test('a tool call argument is masked too, because a model writes credentials into one', () => {
  // The regression this proves: `arguments` was left alone on the grounds that rewriting it
  // would desynchronise the call/result pair. The pairing is by `id` / `tool_call_id`
  // (`api/provider-analysis.js#analyzeToolPairing`), never by the arguments — so leaving them
  // alone was a hole, and a real one: a probe showed the value in the request, in
  // `context.json` and in `conversation.json` alike.
  const key = ['sk', 'proj', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0'].join('-');
  const args = `{"command":"export API_KEY=${key}"}`;
  const chunk = {
    role: 'assistant',
    content: null,
    tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'run_bash', arguments: args } }],
  };

  for (const [label, out] of [['chunks', maskChunks([chunk])[0]], ['messages', maskMessages([chunk])[0]]]) {
    const call = out.tool_calls[0];
    assert.ok(!call.function.arguments.includes(key), `${label}: the argument no longer carries the value`);
    assert.ok(call.function.arguments.includes('REDACTED'), `${label}: it carries a mask instead`);
    assert.equal(call.id, 'call_1', `${label}: the pairing id is untouched`);
    assert.equal(call.function.name, 'run_bash', `${label}: the function name is untouched`);
    assert.doesNotThrow(() => JSON.parse(call.function.arguments), `${label}: the JSON still parses`);
  }
});

test('the persistence pass returns non-array and malformed input untouched', () => {
  const image = { role: 'user', content: [{ type: 'image_url', url: 'data:image/png;base64,AAAA' }] };
  const chunks = [null, 'not a chunk', image, { role: 'user', content: 42 }];

  assert.deepEqual(maskChunks(chunks), chunks);
  assert.equal(maskChunks(null), null);
  assert.equal(maskChunks(undefined), undefined);
});

test('a session save leaves no secret in the files it writes', () => {
  // The end-to-end proof: the tool boundary covers a tool result, but the user's own
  // message and the assistant's reply never pass it, so this is the case that fails if the
  // persistence pass is ever removed.
  // A project-relative scratch dir: the session store writes through the path sandbox, so
  // an absolute temp path is refused (`utils/path-safety.js`). `agent/` is gitignored, so
  // nothing this test writes can reach a commit.
  const dir = 'agent/test-scratch/secret-mask';
  fs.rmSync(dir, { recursive: true, force: true });
  const key = ['sk', 'proj', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0'].join('-');

  const recorder = createSessionRecorder({ dir, model: 'probe/model' });
  recorder.save([
    { role: 'user', content: `here is my key ${key}` },
    { role: 'assistant', content: `noted: ${key}` },
  ]);

  const folder = path.join(dir, recorder.id);
  for (const name of ['context.json', 'conversation.json']) {
    const file = path.join(folder, name);
    assert.ok(fs.existsSync(file), `${name} is written`);
    const text = fs.readFileSync(file, 'utf-8');
    assert.ok(!text.includes(key), `${name} holds no secret`);
    assert.ok(text.includes('REDACTED'), `${name} records that something was masked`);
  }

  // The parent goes too, so a run leaves no empty directory behind for the next one.
  fs.rmSync(path.dirname(dir), { recursive: true, force: true });
});

test('a log line is masked at the sink, whatever the caller passes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-log-'));
  const file = path.join(dir, 'test.log');
  const key = ['sk', 'proj', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0'].join('-');
  const logger = createLogger({ file, resolvePath: (p) => p });

  logger.log('error', 'probe', `the key ${key} failed`, { key });

  const text = fs.readFileSync(file, 'utf-8');
  assert.ok(!text.includes(key), 'the line holds no secret');
  assert.ok(text.includes('REDACTED'), 'and says one was masked');

  fs.rmSync(dir, { recursive: true, force: true });
});
