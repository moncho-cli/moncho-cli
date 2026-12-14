import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  REPEAT_FAILURE_THRESHOLD,
  callKey,
  argsWithoutIntent,
  formatRepeatFailureWarning,
  createRepeatFailureGuard,
} from '../app/repeat-failure.js';
import { handleToolBatch } from '../app/tool-batch.js';
import { detectCompactionRequest } from '../app/compaction-request.js';
import { parseToolChunk, toolResultFailed } from '../app/tool-call-format.js';

/**
 * The repeat-failure guard (`docs/agent/repeat-failure`).
 *
 * The failure this proves against is the one the read-before-edit rule describes: a model
 * that gets `SEARCH_NOT_FOUND` and sends the identical call again. Two halves are proved
 * here — the pure identity/counter and the wiring that injects the warning into the failed
 * call's own stored `tool` chunk.
 */

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-repeat-failure-'));
process.chdir(root);

/** One OpenAI-shaped tool call, the way a provider answers. */
const call = (id, name, args) => ({
  id,
  type: 'function',
  function: { name, arguments: JSON.stringify(args) },
});

test('callKey names the tool and its arguments, and ignores the model intent', () => {
  assert.equal(callKey({ name: 'read_file', args: { path: 'a.txt' } }), 'read_file({"path":"a.txt"})');
  assert.equal(callKey({ name: '', args: {} }), null, 'a call with no name has no identity');

  // `intent` is the model's own commentary: two attempts at the same call reword it, so
  // counting it would mean a genuine repeat never matched.
  assert.equal(
    callKey({ name: 'edit_file', args: { path: 'a.txt', search: 'x', intent: 'try again' } }),
    callKey({ name: 'edit_file', args: { path: 'a.txt', search: 'x', intent: 'the same edit, read the file now' } }),
    'the intent is not part of the identity',
  );
  assert.deepEqual(argsWithoutIntent({ path: 'a.txt', intent: 'x' }), { path: 'a.txt' });
});

test('two objects with the same members in a different key order are one identity', () => {
  const a = callKey({ name: 'edit_file', args: { path: 'a.txt', search: 'x', replace: 'y' } });
  const b = callKey({ name: 'edit_file', args: { replace: 'y', search: 'x', path: 'a.txt' } });
  assert.equal(a, b, 'key order is not part of the call');
});

test('a single changed byte makes it a different call, so it does not count', () => {
  const guard = createRepeatFailureGuard();
  const first = { name: 'edit_file', args: { path: 'a.txt', search: 'one' } };
  const changed = { name: 'edit_file', args: { path: 'a.txt', search: 'one!' } };

  assert.equal(guard.observe({ ...first, isError: true }), null, 'first failure is not yet a repeat');
  assert.equal(
    guard.observe({ ...changed, isError: true }),
    null,
    'a changed search is a genuine second attempt, not a verbatim retry',
  );
  assert.equal(guard.countOf(first), 1, 'the changed call started a streak of its own');
});

test('a retry whose search differs only in whitespace is the same identity for edit_file', () => {
  const guard = createRepeatFailureGuard();
  const first = { name: 'edit_file', args: { path: 'a.txt', search: 'const a = 1;', replace: 'const a = 2;' } };
  const nudged = { name: 'edit_file', args: { path: 'a.txt', search: '  const a = 1;  ', replace: 'const a = 2;' } };

  assert.equal(callKey(first), callKey(nudged), 're-indenting the search is not a new attempt');
  assert.equal(guard.observe({ ...first, isError: true }), null, 'first failure is not yet a repeat');
  const second = guard.observe({ ...nudged, isError: true });
  assert.ok(second, 'the whitespace nudge still earns the warning');
  assert.equal(second.count, 2);
});

test('a different replace, or a search with different text, is still a different call', () => {
  const guard = createRepeatFailureGuard();
  const first = { name: 'edit_file', args: { path: 'a.txt', search: 'const a = 1;', replace: 'const a = 2;' } };
  const otherReplace = { name: 'edit_file', args: { path: 'a.txt', search: 'const a = 1;', replace: 'const a = 3;' } };
  const otherText = { name: 'edit_file', args: { path: 'a.txt', search: 'const b = 1;', replace: 'const a = 2;' } };

  assert.notEqual(callKey(first), callKey(otherReplace), 'the replace is the intent of the call');
  assert.notEqual(callKey(first), callKey(otherText), 'different text is a genuine second attempt');

  assert.equal(guard.observe({ ...first, isError: true }), null);
  assert.equal(guard.observe({ ...otherReplace, isError: true }), null, 'a different replace starts its own streak');
  assert.equal(guard.countOf(first), 1, 'and does not advance the first call\'s count');
});

test('the guard warns on the second consecutive identical failure, and every one after', () => {
  assert.equal(REPEAT_FAILURE_THRESHOLD, 2, 'the feedback names two');
  const guard = createRepeatFailureGuard();
  const failing = { name: 'edit_file', args: { path: 'a.txt', search: 'x', replace: 'y' } };

  assert.equal(guard.observe({ ...failing, isError: true }), null, 'the first failure is not yet a repeat');
  const second = guard.observe({ ...failing, isError: true });
  assert.ok(second, 'the second identical failure earns the warning');
  assert.equal(second.count, 2);
  assert.match(second.warning, /STOP/);

  const third = guard.observe({ ...failing, isError: true });
  assert.equal(third.count, 3, 'it keeps warning while the model keeps repeating');
});

test('a success breaks the streak, so a fixed call does not warn on a later attempt', () => {
  const guard = createRepeatFailureGuard();
  const target = { name: 'read_file', args: { path: 'a.txt' } };

  assert.equal(guard.observe({ ...target, isError: true }), null);
  assert.equal(guard.observe({ ...target, isError: false }), null, 'the success drops the streak');
  assert.equal(guard.countOf(target), 0);
  assert.equal(guard.observe({ ...target, isError: true }), null, 'a fresh streak starts at one again');
});

test('the warning itself names the tool, the count and the read-before-edit fix', () => {
  const warning = formatRepeatFailureWarning({ name: 'edit_file', count: 2 });
  assert.match(warning, /edit_file/);
  assert.match(warning, /FAILED 2 TIMES/);
  assert.match(warning, /READ THE FILE'S OWN LINES FIRST/);
  assert.match(warning, /RE-INDENTING OR RE-SPACING THE SEARCH IS NOT A NEW ATTEMPT/, 'the nudge loop is named as not a new attempt');
  // All caps is the point: the message it competes with was already skimmed once. The
  // tool names are kept verbatim — they are identifiers, not prose — so the check is that
  // no other word is lower case.
  const stripped = warning.replace(/edit_file/g, 'TOOL').replace(/read_file/g, 'READER');
  for (const word of stripped.split(/\s+/)) {
    assert.equal(word, word.toUpperCase(), `the warning word ${JSON.stringify(word)} is not upper case`);
  }
});

/** A batch with one call and the given tool map; the guard is the one under test. */
async function runBatch({ toolFunctions, repeatGuard, calls }) {
  const chunks = [];
  await handleToolBatch({
    toolCalls: calls,
    toolFunctions,
    window: { add: (chunk) => chunks.push(chunk), currentItem: null },
    repeatGuard,
  });
  return chunks;
}

test('a not-wired guard leaves the stored result exactly as it was', async () => {
  const failing = async () => JSON.stringify({ status: 'error', code: 'SEARCH_NOT_FOUND', message: 'nope' });
  const args = { path: 'a.txt', search: 'x', intent: 'the edit' };
  const chunks = await runBatch({
    toolFunctions: { edit_file: failing },
    repeatGuard: null,
    calls: [call('c1', 'edit_file', args)],
  });

  const body = parseToolChunk(chunks.at(-1).content).body;
  assert.equal(body, JSON.stringify({ status: 'error', code: 'SEARCH_NOT_FOUND', message: 'nope' }));
  assert.doesNotMatch(body, /repeat_failure/, 'no guard means no injected warning');
});

test('the second identical failure in two different batches carries the all-caps warning', async () => {
  const guard = createRepeatFailureGuard();
  const failing = async () => JSON.stringify({ status: 'error', code: 'SEARCH_NOT_FOUND', message: 'nope' });
  const args = { path: 'a.txt', search: 'x', replace: 'y', intent: 'the edit' };

  // Two batches, exactly as two assistant messages produce: the guard must survive across
  // them, which is the whole reason it is host state rather than a per-batch counter.
  const first = await runBatch({ toolFunctions: { edit_file: failing }, repeatGuard: guard, calls: [call('c1', 'edit_file', args)] });
  assert.doesNotMatch(parseToolChunk(first.at(-1).content).body, /repeat_failure/, 'the first failure is ordinary');

  const second = await runBatch({ toolFunctions: { edit_file: failing }, repeatGuard: guard, calls: [call('c2', 'edit_file', args)] });
  const body = parseToolChunk(second.at(-1).content).body;

  const parsed = JSON.parse(body);
  assert.equal(parsed.status, 'error', 'the failure is still a failure');
  assert.equal(parsed.repeat_failure.count, 2);
  assert.match(parsed.repeat_failure.warning, /STOP/);
  assert.equal(toolResultFailed(body), true, 'toolResultFailed() still reads it as a failed call');
});

test('a JSON failure keeps its status and gains repeat_failure, so it stays machine-readable', async () => {
  const guard = createRepeatFailureGuard();
  const failing = async () => JSON.stringify({ status: 'error', code: 'SEARCH_NOT_FOUND', message: 'nope' });
  const args = { path: 'b.txt', search: 'q', intent: 'edit b' };
  await runBatch({ toolFunctions: { edit_file: failing }, repeatGuard: guard, calls: [call('c1', 'edit_file', args)] });
  const chunks = await runBatch({ toolFunctions: { edit_file: failing }, repeatGuard: guard, calls: [call('c2', 'edit_file', args)] });

  const parsed = JSON.parse(parseToolChunk(chunks.at(-1).content).body);
  assert.equal(parsed.code, 'SEARCH_NOT_FOUND', 'the tool\'s own fields survive');
  assert.equal(parsed.status, 'error');
  assert.ok(parsed.repeat_failure, 'and the warning rides on the same JSON object');
});

test('a compaction request is never wrapped by the repeat warning', async () => {
  const guard = createRepeatFailureGuard();
  const request = JSON.stringify({ status: 'requested', code: 'COMPACTION_REQUESTED', defer: true });
  const tool = async () => request;
  const args = { reason: 'over-budget', intent: 'ask for a compaction' };

  // The control payload is an instruction, and it is never a failure, so it neither earns
  // a streak nor is ever wrapped: it reaches the loop exactly as the tool wrote it.
  await runBatch({ toolFunctions: { compact_context: tool }, repeatGuard: guard, calls: [call('c1', 'compact_context', args)] });
  const chunks = await runBatch({ toolFunctions: { compact_context: tool }, repeatGuard: guard, calls: [call('c2', 'compact_context', args)] });

  const body = parseToolChunk(chunks.at(-1).content).body;
  assert.equal(body, request, 'the request is left exactly as it is');
  assert.equal(detectCompactionRequest(body), true, 'so the loop still sees it as a request');
});