import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  capModelResult,
  normalizeModelResultCap,
  formatResultCapHint,
  RESULT_PREVIEW_CHARS,
  RESULT_CAPTURE_FIELD,
} from '../utils/result-cap.js';
import { MODEL_RESULT_MAX_CHARS, MODEL_RESULT_MAX_CHARS_DEFAULT } from '../config/constants.js';
import { getCapture, clearCaptures, captureStats } from '../utils/capture-store.js';
import { execute as readCaptureExecute } from '../tools/read_capture.js';
import { handleToolBatch } from '../app/tool-batch.js';
import { parseToolChunk } from '../app/tool-call-format.js';

/**
 * The bound on one tool result as the **model** receives it
 * (`docs/context/tool-result-cap`).
 *
 * A result becomes a `tool` chunk that is re-sent on every later call, so one enormous
 * answer costs the session for the rest of the conversation. These cases prove the pure
 * bound (the ceiling, the two body shapes, the handle), the failure directions that keep
 * the bytes rather than lose them, and the wiring: the *stored* chunk is bounded while the
 * tool's own return value — the reader's copy — is untouched, and the whole body is still
 * reachable through `read_capture`.
 */

process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-result-cap-')));

/** One assistant `tool_calls` entry, in the shape the batch receives. */
const call = (id, name, args) => ({
  id,
  type: 'function',
  function: { name, arguments: JSON.stringify(args) },
});

/** A capture sink that behaves like the store: monotonic handles, the text kept. */
function fakeStore() {
  const held = new Map();
  let next = 1;
  return {
    held,
    capture: ({ text }) => {
      const entry = { id: next++, text };
      held.set(entry.id, entry);
      return entry;
    },
  };
}

// ---------------------------------------------------------------------------
// The pure bound
// ---------------------------------------------------------------------------

test('normalizeModelResultCap keeps a positive integer and turns the off spellings off', () => {
  // The constant is the configured ceiling when the variable names a usable one, and the
  // default when it is unset or unusable — the same rule `normalizeModelResultCap` applies
  // to a value handed to it. Asserting equality with the default would fail for anyone who
  // configured the ceiling, which is a supported thing to do.
  assert.equal(
    MODEL_RESULT_MAX_CHARS,
    normalizeModelResultCap(process.env.MODEL_RESULT_MAX_CHARS, MODEL_RESULT_MAX_CHARS_DEFAULT),
    'MODEL_RESULT_MAX_CHARS is the configured ceiling, or the default when the variable is unusable'
  );
  assert.equal(MODEL_RESULT_MAX_CHARS_DEFAULT, 100000, 'the shipped default');

  assert.equal(normalizeModelResultCap(undefined, 500), 500, 'unset falls back');
  assert.equal(normalizeModelResultCap('', 500), 500);
  assert.equal(normalizeModelResultCap('abc', 500), 500, 'junk falls back rather than removing the bound');
  assert.equal(normalizeModelResultCap('2500'), 2500);
  assert.equal(normalizeModelResultCap('12.9'), 12, 'a fractional ceiling is truncated, not rejected');

  for (const off of ['0', 'off', 'none', 'unlimited', 'OFF']) {
    assert.equal(normalizeModelResultCap(off, 500), null, `${off} removes the bound`);
  }
});

test('a result under the ceiling is returned byte-for-byte, and nothing is captured', () => {
  const store = fakeStore();
  const outcome = capModelResult('a short result', { maxChars: 1000, capture: store.capture });

  assert.equal(outcome.capped, false);
  assert.equal(outcome.text, 'a short result');
  assert.equal(outcome.capture, null);
  assert.equal(store.held.size, 0, 'a result that fits is never held in memory');
});

test('no ceiling returns the whole result, whatever its size', () => {
  const store = fakeStore();
  const big = 'x'.repeat(5000);
  const outcome = capModelResult(big, { maxChars: null, capture: store.capture });

  assert.equal(outcome.capped, false);
  assert.equal(outcome.text, big);
  assert.equal(store.held.size, 0);
});

test('a bulky result is capped and the whole body is kept behind a capture handle', () => {
  const store = fakeStore();
  const big = `head\n${'y'.repeat(5000)}\ntail`;
  const outcome = capModelResult(big, { maxChars: 1000, capture: store.capture });

  assert.equal(outcome.capped, true);
  assert.ok(Number.isInteger(outcome.capture) && outcome.capture > 0, 'a handle the model can page');
  assert.ok(outcome.shownChars < outcome.originalChars, 'the model really sees less');
  assert.equal(outcome.originalChars, big.length);
  assert.equal(store.held.get(outcome.capture).text, big, 'the whole body is what stayed in memory');
  assert.ok(outcome.text.includes(String(outcome.capture)), 'the capped body names the handle to reach it');
});

test('a capped document carries a preview, a dropped-count marker and the hint', () => {
  const store = fakeStore();
  const big = 'line one\n' + 'z'.repeat(4000);
  const outcome = capModelResult(big, { maxChars: 500, capture: store.capture });

  assert.ok(outcome.text.startsWith('line one'), 'the head of the result is still readable');
  const preview = big.slice(0, RESULT_PREVIEW_CHARS);
  assert.ok(outcome.text.includes(preview), 'the preview is the head, verbatim');
  assert.match(outcome.text, /\[\d+ chars after — truncating, see the capture\]/);
  assert.ok(outcome.text.includes(formatResultCapHint(outcome.capture)), 'it says how to page the rest');
});

test('a capped JSON result keeps its verdict and gains the truncation fields', () => {
  const store = fakeStore();
  const big = JSON.stringify({ status: 'error', code: 'TOO_BIG', message: 'm', payload: 'q'.repeat(8000) });
  const outcome = capModelResult(big, { maxChars: 800, capture: store.capture });

  const parsed = JSON.parse(outcome.text);
  assert.equal(parsed.status, 'error', 'the failure is still machine-readable');
  assert.equal(parsed.code, 'TOO_BIG');
  assert.equal(parsed.truncated, true);
  assert.ok(Number.isInteger(parsed[RESULT_CAPTURE_FIELD]), 'the envelope names the handle');
  assert.ok(parsed.preview.length > 0);
  assert.ok(parsed.preview.length <= RESULT_PREVIEW_CHARS);
});

test('with nowhere to hold the body the whole result is returned, never a truncated loss', () => {
  const big = 'w'.repeat(5000);
  const noStore = capModelResult(big, { maxChars: 100, capture: null });
  assert.equal(noStore.capped, false, 'a bound that would lose the bytes is worse than no bound');
  assert.equal(noStore.text, big);
  assert.equal(noStore.reason, 'no-capture-store');

  const throwing = capModelResult(big, { maxChars: 100, capture: () => { throw new Error('store down'); } });
  assert.equal(throwing.capped, false);
  assert.equal(throwing.text, big);
  assert.equal(throwing.reason, 'capture-failed');

  const useless = capModelResult(big, { maxChars: 100, capture: () => null });
  assert.equal(useless.capped, false);
  assert.equal(useless.text, big);
});

// ---------------------------------------------------------------------------
// The wiring: the stored chunk is bounded, the tool's own value is not
// ---------------------------------------------------------------------------

test('the batch bounds the stored chunk while the tool result value stays whole', async () => {
  clearCaptures();
  const big = JSON.stringify({ status: 'success', path: 'rows.txt', padding: 'v'.repeat(9000) });
  const toolFunctions = {
    // A recording tool: its own return value is captured so the case can prove it was
    // handed on untouched, whatever the batch stored for the model.
    big_tool: async () => big,
  };

  const seen = [];
  const window = { add: (chunk) => { seen.push(chunk); return chunk; } };
  await handleToolBatch({
    toolCalls: [call('b', 'big_tool', { intent: 'ask for something huge' })],
    window,
    toolFunctions,
    log: () => {},
    notify: () => {},
    resultCap: 800,
  });

  const stored = parseToolChunk(seen.find((chunk) => chunk.role === 'tool').content);
  assert.ok(stored.body.length < big.length, 'the chunk the model receives is bounded');
  const parsed = JSON.parse(stored.body);
  assert.equal(parsed.truncated, true);

  const held = getCapture(parsed[RESULT_CAPTURE_FIELD]);
  assert.ok(held, 'the whole body is behind a live capture');
  assert.equal(held.text, big, 'and it is byte-for-byte the tool result');
});

test('the capped body can be paged back whole with read_capture', async () => {
  clearCaptures();
  const lines = Array.from({ length: 60 }, (_, i) => `row ${i + 1} ${'d'.repeat(120)}`);
  const big = lines.join('\n');
  const window = { add: () => {} };

  await handleToolBatch({
    toolCalls: [call('c', 'rows_tool', { intent: 'read all the rows' })],
    window,
    toolFunctions: { rows_tool: async () => big },
    log: () => {},
    notify: () => {},
    resultCap: 2000,
  });

  const handle = captureStats().ids.at(-1);
  assert.ok(Number.isInteger(handle), 'the capped result took a capture handle');

  const paged = await readCaptureExecute({ capture: handle, offset: 0, limit: 3, intent: 'page the head' });
  assert.match(paged, /^\s*1\s+row 1 /m, 'the capture pages the same numbered lines read_capture always serves');
  const scanned = await readCaptureExecute({ capture: handle, pattern: 'row 60 ', intent: 'find the last row' });
  assert.match(scanned, /row 60 /, 'and a scan reaches the whole body the model never saw');
});

test('a compaction request is never capped, because it is an instruction rather than a result', async () => {
  clearCaptures();
  // The marker the loop reads (`detectCompactionRequest`) must survive un-masked and un-capped:
  // a JSON result carrying the request code and the defer flag, padded past the ceiling.
  const marker = JSON.stringify({ status: 'success', code: 'COMPACTION_REQUESTED', defer: true, padding: 'k'.repeat(9000) });
  const seen = [];
  const window = { add: (chunk) => { seen.push(chunk); return chunk; } };

  await handleToolBatch({
    toolCalls: [call('d', 'compact_context', { intent: 'ask for a compaction' })],
    window,
    toolFunctions: { compact_context: async () => marker },
    log: () => {},
    notify: () => {},
    resultCap: 500,
  });

  const stored = parseToolChunk(seen.find((chunk) => chunk.role === 'tool').content);
  assert.equal(stored.body, marker, 'the control payload is handed over exactly as it was');
  assert.equal(captureStats().ids.length, 0, 'and it was never handed to the capture store');
});

test('a small result rides the batch unbounded, so an ordinary answer is unchanged', async () => {
  clearCaptures();
  const seen = [];
  const window = { add: (chunk) => { seen.push(chunk); return chunk; } };

  await handleToolBatch({
    toolCalls: [call('e', 'small_tool', { intent: 'ask for a small answer' })],
    window,
    toolFunctions: { small_tool: async () => JSON.stringify({ status: 'success', message: 'done' }) },
    log: () => {},
    notify: () => {},
    resultCap: 4000,
  });

  const stored = parseToolChunk(seen.find((chunk) => chunk.role === 'tool').content);
  assert.deepEqual(JSON.parse(stored.body), { status: 'success', message: 'done' });
  assert.equal(captureStats().ids.length, 0, 'nothing was held for a result that fits');
});
