import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  addedTextOfCall,
  resetSecretWriteAdvice,
  secretWriteRefusal,
} from '../utils/secret-write-guard.js';
import { setDeniedValues, deniedValues } from '../utils/secret-mask.js';
import { execute as writeFile } from '../tools/write_file.js';
import { execute as editFile } from '../tools/edit_file.js';

/**
 * Proof for `utils/secret-write-guard.js` (docs/context/secret-write-gate).
 *
 * The defect this closes is not a refusal that was missing from the *read* path — masking
 * already guards what leaves for the provider — but that nothing guarded what landed on
 * **disk**: a real `sk-or-v1-…` fixture in the mask suite was committed and pushed, and a
 * credential in a public history is past undoing. The cases here fix the three decisions the
 * gate rests on (only a tracked file, only the bytes a call adds, only a *confident* match),
 * the two enforcement levels, and the fact that a refusal is what actually reaches the file.
 */

/** A provider-shaped key, built from parts so this suite is not itself a secret literal. */
const KEY = ['sk', 'or', 'v1', 'a'.repeat(32)].join('-');
/** A tracked file: its write would reach a commit, which is the whole question. */
const TRACKED = 'tests/secret-mask.test.js';
/** A gitignored path: the agent's own state, which could never reach a commit. */
const IGNORED = 'agent/scratch/gate-probe.js';
/** A root path git does not ignore and that does not exist yet. */
const SCRATCH = 'secret-gate-scratch.js';

test.beforeEach(() => resetSecretWriteAdvice());
test.after(() => {
  fs.rmSync(SCRATCH, { force: true });
  setDeniedValues(deniedValues());
});

test('a confident credential into a tracked file is refused, and a registered value too', () => {
  const refusal = secretWriteRefusal({
    tool: 'write_file',
    path: TRACKED,
    added: [`const key = '${KEY}';`],
    level: 'block',
  });

  assert.equal(refusal.code, 'SECRET_IN_TRACKED_FILE');
  assert.equal(refusal.level, 'block');
  assert.equal(refusal.path, TRACKED);
  assert.deepEqual(refusal.findings.map((f) => f.rule), ['openrouter-key']);
  assert.ok(!JSON.stringify(refusal).includes(KEY), 'the refusal names the rule, never the value');

  // A value the workspace registered as its own is a finding with no shape at all.
  const previous = deniedValues();
  try {
    setDeniedValues(['an-opaque-workspace-secret-value']);
    const registered = secretWriteRefusal({
      tool: 'write_file',
      path: TRACKED,
      added: ['const t = "an-opaque-workspace-secret-value";'],
      level: 'block',
    });
    assert.equal(registered.code, 'SECRET_IN_TRACKED_FILE', 'a registered secret counts');
  } finally {
    setDeniedValues(previous);
  }
});

test('the advice level warns once and lets the re-send through', () => {
  const call = {
    tool: 'write_file',
    path: TRACKED,
    added: [`const key = '${KEY}';`],
    level: 'advice',
  };

  const first = secretWriteRefusal(call);
  assert.equal(first.code, 'SECRET_IN_TRACKED_FILE', 'the first attempt is refused');
  assert.equal(first.level, 'advice');
  assert.match(first.guidance, /send the write again/, 'the model is told the re-send will go through');

  assert.equal(secretWriteRefusal(call), null, 'the very next attempt, whatever it carries, is accepted');
});

test('the block level refuses the write however many times it is sent', () => {
  const call = { tool: 'write_file', path: TRACKED, added: [`k=${KEY}`], level: 'block' };

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const refusal = secretWriteRefusal(call);
    assert.equal(refusal?.code, 'SECRET_IN_TRACKED_FILE', `attempt ${attempt} is refused`);
  }
});

test('off checks nothing, so the write goes through as before', () => {
  assert.equal(
    secretWriteRefusal({ tool: 'write_file', path: TRACKED, added: [KEY], level: 'off' }),
    null,
  );
});

test('a gitignored path is never gated, because it could not reach a commit', () => {
  const refusal = secretWriteRefusal({
    tool: 'write_file',
    path: IGNORED,
    added: [`const key = '${KEY}';`],
    level: 'block',
  });

  assert.equal(refusal, null, "the agent's own state holds credentials-shaped text legitimately");
});

test('only the bytes a call adds are scanned, so an existing fixture stays editable', () => {
  // The mask suite already holds fixtures; an edit that does not touch them must not be
  // refused just because the file it lands in contains one.
  assert.deepEqual(
    addedTextOfCall('edit_file', { search: 'OPENROUTER_FIXTURE', replace: 'cleanName' }),
    ['cleanName'],
  );
  assert.equal(
    secretWriteRefusal({
      tool: 'edit_file',
      path: TRACKED,
      added: addedTextOfCall('edit_file', { search: `'${KEY}'`, replace: 'OPENROUTER_FIXTURE' }),
      level: 'block',
    }),
    null,
    'removing a secret adds none',
  );

  // Every shape a call can add bytes through is accounted for.
  assert.deepEqual(addedTextOfCall('write_file', { content: 'x' }), ['x']);
  assert.deepEqual(
    addedTextOfCall('edit_file', { edits: [{ replace: 'b' }, { replace: 'd' }] }),
    ['b', 'd'],
  );
  assert.deepEqual(
    addedTextOfCall('edit_file', { patchStr: '--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new\n context' }),
    ['new'],
    'a pasted diff contributes its added lines, never its framing headers',
  );
});

test('the entropy heuristic alone is not a finding, only a confident shape is', () => {
  // High entropy, no provider prefix, no keyword beside it: the layer that matches is the
  // fallback, and a heuristic that happened to fire is not a reason to overrule a caller.
  const opaque = 'Zx9Qw2Er7Ty4Ui5Op6As7Df8Gh9Jk0Lm';
  assert.equal(
    secretWriteRefusal({ tool: 'write_file', path: TRACKED, added: [`const x = '${opaque}';`], level: 'block' }),
    null,
  );
});

test('write_file refuses before the bytes land, and there is no file left behind', async () => {
  process.env.SECRET_WRITE_LEVEL = 'block';
  try {
    const raw = await writeFile({ path: SCRATCH, content: `export const KEY = '${KEY}';`, intent: 'probe' });
    const result = JSON.parse(raw);

    assert.equal(result.status, 'error');
    assert.equal(result.code, 'SECRET_IN_TRACKED_FILE');
    assert.equal(fs.existsSync(SCRATCH), false, 'nothing was written');
  } finally {
    delete process.env.SECRET_WRITE_LEVEL;
  }
});

test('edit_file refuses a replace that carries a credential into a tracked file', async () => {
  process.env.SECRET_WRITE_LEVEL = 'block';
  try {
    const before = fs.readFileSync(TRACKED, 'utf-8');
    const raw = await editFile({
      path: TRACKED,
      search: 'const key =',
      replace: `const key = '${KEY}';`,
      intent: 'probe',
    });
    const result = JSON.parse(raw);

    assert.equal(result.status, 'error');
    assert.equal(result.code, 'SECRET_IN_TRACKED_FILE');
    assert.equal(fs.readFileSync(TRACKED, 'utf-8'), before, 'the tracked file is untouched');
  } finally {
    delete process.env.SECRET_WRITE_LEVEL;
  }
});
