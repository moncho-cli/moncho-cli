import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  PULSE_LIMIT,
  PULSE_LIMIT_DEFAULT,
  PULSE_FAIL_LIMIT,
  PULSE_FAIL_LIMIT_DEFAULT,
} from '../config/constants.js';
import {
  PULSE_MARKER,
  PULSE_RESET_REASONS,
  createTaskPulse,
  formatPulseFailNotice,
  formatPulseLimitNotice,
  formatPulseText,
  formatPulseWrapUpMessage,
  normalizePulseFailLimit,
  normalizePulseLimit,
} from '../utils/task-pulse.js';

/**
 * The model-call pulse, as a pure value (task-backlog: "keep in the context an
 * incremental pulse on each model call, create a hard limit configurable defaulting
 * to 30, and instruct via prompt.md to honor this value. reset it to 0 after marking
 * an item as completed or running compaction"). The default was later raised to 128
 * (wrap-up) and 256 (failure), which is what the assertions below pin.
 *
 * This file is the counter on its own: the wording, the single crossing report and
 * the reasons a reset records. The **line is disabled right now** — a message
 * generated per call defeats provider prompt caching, which costs far more than the
 * pulse is worth — so the cases below pin the pause instead of the wording, and
 * re-enabling it has to be a deliberate change here. What the loop does with the
 * counter (ticking per agent call, never becoming a chunk, the two resets) is proved
 * against a stub provider in tests/call-pulse-loop.test.js.
 */

test('normalizePulseLimit defaults to 128 and refuses what is not a positive integer', () => {
  // The constant is read from the environment once, at import: a usable `PULSE_LIMIT` is
  // honoured and only an unusable one falls back — the same rule `normalizePulseLimit`
  // states for a value handed to it. Asserting equality with the default would fail for
  // anyone who configured the limit, which is a supported thing to do.
  assert.equal(
    PULSE_LIMIT,
    normalizePulseLimit(process.env.PULSE_LIMIT, PULSE_LIMIT_DEFAULT),
    'PULSE_LIMIT is the configured value, or the default when the variable is unusable'
  );
  assert.equal(PULSE_LIMIT_DEFAULT, 128, 'the raised default is the wrap-up limit');
  assert.equal(normalizePulseLimit(undefined), 128);
  assert.equal(normalizePulseLimit(''), 128);
  assert.equal(normalizePulseLimit('abc'), 128);
  assert.equal(normalizePulseLimit('0'), 128, '0 cannot disable the pulse');
  assert.equal(normalizePulseLimit('-5'), 128);
  assert.equal(normalizePulseLimit('7'), 7);
  assert.equal(normalizePulseLimit('7.9'), 7, 'a fractional limit is truncated, not rejected');
});

test('formatPulseText is disabled so a request carries no extra line', () => {
  // Disabled on purpose: a per-call message defeats provider prompt caching. The
  // counter keeps counting (proved below), so re-enabling the line is a change to
  // this one function.
  assert.equal(formatPulseText({ count: 4, limit: 30 }), '');
  assert.equal(formatPulseText({ count: 0, limit: 30 }), '');
  assert.equal(formatPulseText(), '');
  assert.equal(typeof PULSE_MARKER, 'string', 'the marker stays exported for the re-enable');
  assert.ok(PULSE_MARKER.length > 0);
});

test('formatPulseText stays disabled past the hard limit as well', () => {
  // The imperative wording of a past-limit call is part of the paused behaviour: no
  // count, however large, may put a line back into the request.
  assert.equal(formatPulseText({ count: 30, limit: 30 }), '');
  assert.equal(formatPulseText({ count: 31, limit: 30 }), '');
});

test('formatPulseLimitNotice says what happened and what to do about it', () => {
  const notice = formatPulseLimitNotice({ count: 31, limit: 30 });
  assert.match(notice, /passed its wrap-up limit: call 31 of 30/);
  assert.match(notice, /taking too long/);
  assert.match(notice, /complete the current task\.md item/i);
});

test('formatPulseWrapUpMessage tells the model itself it is over budget', () => {
  // The notice above is the overlay's line; this one is the model's copy, delivered as an
  // appended chunk by the turn loop (`app/turn-runner.js#injectPulseWarning`). It must read
  // as the host speaking rather than the user, name the action that refills the budget, and
  // name the consequence so the warning is a deadline rather than a fact.
  const message = formatPulseWrapUpMessage({ count: 31, limit: 30 });
  assert.match(message, /^\[host\]/, 'it is marked as the host, not the user');
  assert.match(message, /wrap-up limit was passed at call 31 of 30/);
  assert.match(message, /taking too long/i);
  assert.match(message, /update_task/, 'it names the reset the model can actually perform');
  assert.match(message, /post-mortem/, 'and names what happens if it is ignored');
  assert.notEqual(message, formatPulseLimitNotice({ count: 31, limit: 30 }), 'two audiences, two wordings');
});

test('normalizePulseFailLimit keeps the failure limit strictly above the wrap-up limit', () => {
  // Same rule as the wrap-up limit: the constant is the configured value when it is
  // usable, and the default when it is not.
  assert.equal(
    PULSE_FAIL_LIMIT,
    normalizePulseLimit(process.env.PULSE_FAIL_LIMIT, PULSE_FAIL_LIMIT_DEFAULT),
    'PULSE_FAIL_LIMIT is the configured value, or the default when the variable is unusable'
  );
  assert.equal(PULSE_FAIL_LIMIT_DEFAULT, 256, 'the failure limit defaults to 256');
  // The ordering is guaranteed where the pulse is *built*, not at module load: the constant
  // is the raw configuration, so what has to clear the wrap-up limit is the value
  // `createTaskPulse` ends up with. Comparing the constants would fail for a configuration
  // that set only `PULSE_LIMIT`, which the normaliser is there to absorb.
  assert.ok(
    normalizePulseFailLimit(PULSE_FAIL_LIMIT, PULSE_FAIL_LIMIT_DEFAULT, PULSE_LIMIT) > PULSE_LIMIT,
    'the failure limit a pulse is built with is above the wrap-up limit'
  );

  assert.equal(normalizePulseFailLimit(60, PULSE_FAIL_LIMIT_DEFAULT, 30), 60, 'a usable value is kept');
  assert.equal(normalizePulseFailLimit('abc'), 256, 'an unusable value falls back to the default');
  assert.equal(normalizePulseFailLimit('0'), 256, '0 cannot disable the failure limit');
  assert.equal(normalizePulseFailLimit('-5'), 256);
  // The two crossings must never coincide, so a value at or below the wrap-up limit is
  // lifted one call above it rather than trusted.
  assert.equal(normalizePulseFailLimit(10, 45, 30), 31, 'a value below the wrap-up limit is lifted above it');
  assert.equal(normalizePulseFailLimit(30, 45, 30), 31, 'a value equal to it is lifted too');
});

test('createTaskPulse reports the two crossings independently, each once', () => {
  const pulse = createTaskPulse({ limit: 2, failLimit: 4 });
  assert.equal(pulse.limit, 2);
  assert.equal(pulse.failLimit, 4);

  // Calls 1 and 2 are ordinary: neither limit is passed.
  assert.deepEqual([pulse.tick().crossed, pulse.tick().crossed], [false, false]);

  // Call 3 passes the wrap-up limit, not the failure one.
  const wrap = pulse.tick();
  assert.equal(wrap.crossed, true, 'the wrap-up crossing is news');
  assert.equal(wrap.failedCrossing, false, 'the failure limit is not reached yet');
  assert.equal(wrap.failed, false);

  // Call 4 is still only past the wrap-up limit: the failure crossing needs its own call.
  assert.equal(pulse.tick().crossed, false, 'the wrap-up notice must not repeat');

  // Call 5 passes the failure limit, exactly once.
  const fail = pulse.tick();
  assert.equal(fail.crossed, false, 'the wrap-up crossing is not re-announced');
  assert.equal(fail.failedCrossing, true, 'the failure crossing is news');
  assert.equal(fail.failed, true, 'and the snapshot says the stretch has failed');
  assert.equal(fail.failLimit, 4);
  assert.equal(fail.failRemaining, 0);
  assert.equal(pulse.tick().failedCrossing, false, 'the failure notice must not repeat either');

  // A reset arms both crossings again.
  pulse.reset('item-completed');
  assert.equal(pulse.count, 0);
  assert.equal(pulse.stats().failed, false);
  assert.equal(pulse.tick().crossed, false);
});

test('a configuration cannot put the failure limit at or below the wrap-up limit', () => {
  // The drift gate abandons an item, so a failure limit the model never saw a warning
  // before would take the item away without the wrap-up ever landing.
  const pulse = createTaskPulse({ limit: 30, failLimit: 10 });
  assert.ok(pulse.failLimit > pulse.limit, 'the failure limit is lifted above the wrap-up one');
  assert.equal(pulse.failLimit, 31);
});

test('formatPulseFailNotice says the item is being abandoned', () => {
  const notice = formatPulseFailNotice({ count: 46, limit: 45, wrapLimit: 30 });
  assert.match(notice, /passed its failure limit: call 46 of 45/);
  assert.match(notice, /abandoned/);
  assert.match(notice, /post-mortem/);
});

test('createTaskPulse counts calls, reports the first crossing once, and resets with a reason', () => {
  const pulse = createTaskPulse({ limit: 2 });
  assert.equal(pulse.limit, 2);
  assert.equal(pulse.count, 0);

  // The call is counted before it is sent, even though its line is not carried.
  const first = pulse.tick();
  assert.equal(first.count, 1);
  assert.equal(first.crossed, false);
  assert.equal(first.text, '', 'the tick report carries the disabled line, i.e. nothing');

  assert.equal(pulse.tick().crossed, false, 'reaching the limit is not yet crossing it');
  const crossing = pulse.tick();
  assert.equal(crossing.count, 3);
  assert.equal(crossing.over, true);
  assert.equal(crossing.crossed, true, 'the first call past the cap is news');

  assert.equal(pulse.tick().crossed, false, 'the notice must not repeat on every later call');
  const reset = pulse.reset('compaction');
  assert.equal(reset.count, 0, 'a reset puts the counter back to 0');
  assert.equal(reset.reason, 'compaction');
  assert.equal(reset.resets, 1);
  assert.equal(pulse.tick().crossed, false, 'the crossing is announced once per stretch of work');

  assert.deepEqual(
    [...PULSE_RESET_REASONS].sort(),
    ['compaction', 'drift-abandoned', 'item-completed', 'manual', 'start'],
    'the two resets the backlog names are first-class reasons, and so is an abandoned item'
  );
});

test('the pulse message is null while the line is disabled, so no empty system message is sent', () => {
  const pulse = createTaskPulse({ limit: 5 });
  pulse.tick();

  assert.equal(pulse.text(), '', 'there is no line to send');
  // An empty `system` message is *not* the same as no message: it is still a role
  // marker the provider bills and the prompt cache hashes. Returning null is what
  // lets ContextWindow.request() drop it with its own filter(Boolean).
  assert.equal(pulse.message(), null);
  assert.equal(pulse.count, 1, 'the call was counted anyway');
});

test('the shipped prompt carries the pulse behaviour, not the pulse machinery', () => {
  // The agent cannot read the count and cannot operate the counter, so naming either in
  // the prompt would be text spent for nothing. What the section keeps is the property
  // the limit protects: budget the calls by not wandering, and treat the crossing
  // notice as the signal to finish the item in flight.
  const prompt = fs.readFileSync(new URL('../config/prompt.md', import.meta.url), 'utf-8');

  for (const machinery of [/PULSE_LIMIT/, /\[pulse\]/, /prompt cache/, /provider prompt/]) {
    assert.doesNotMatch(prompt, machinery, `the prompt must not describe ${machinery}`);
  }
  assert.match(prompt, /cannot read the count/i, 'it says the count is unreadable, so the model stops guessing');
  assert.match(prompt, /budget is spent/i, 'and it names the notice as the signal to finish');
  assert.match(prompt, /update_task/, 'with the reset it can actually perform');
});
