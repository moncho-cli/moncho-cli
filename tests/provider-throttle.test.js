import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  parseRetryAfter,
  retryDelayMs,
  createProviderThrottle,
} from '../utils/provider-throttle.js';

/**
 * The shared provider throttle (docs/runtime/provider-throttle).
 *
 * Two properties matter and each has its own shape of proof: the *pure* backoff is driven
 * on literals, and the *stateful* governor is driven on an injected clock and an injected
 * random, so nothing here sleeps and nothing flakes.
 */

// ---------------------------------------------------------------------------
// parseRetryAfter: the provider's own answer
// ---------------------------------------------------------------------------

test('a numeric Retry-After is read as seconds, and an HTTP-date as a wait from now', () => {
  assert.equal(parseRetryAfter('30'), 30000);
  assert.equal(parseRetryAfter('0'), 0);
  assert.equal(parseRetryAfter('  12  '), 12000);

  const now = Date.parse('2026-01-01T00:00:00Z');
  assert.equal(parseRetryAfter('Thu, 01 Jan 2026 00:00:20 GMT', now), 20000);
  // A date already in the past is a wait of zero, never a negative one.
  assert.equal(parseRetryAfter('Thu, 01 Jan 2026 00:00:00 GMT', now + 5000), 0);
});

test('a Retry-After that is neither a number nor a date is not a reason', () => {
  assert.equal(parseRetryAfter(undefined), null);
  assert.equal(parseRetryAfter(''), null);
  assert.equal(parseRetryAfter('soon'), null);
  assert.equal(parseRetryAfter('12.5'), null);
});

// ---------------------------------------------------------------------------
// retryDelayMs: pure backoff
// ---------------------------------------------------------------------------

test('without a Retry-After the wait is exponential and capped', () => {
  const options = { baseMs: 1000, maxMs: 8000, jitter: 0 };
  assert.equal(retryDelayMs({ attempt: 1, ...options }), 1000);
  assert.equal(retryDelayMs({ attempt: 2, ...options }), 2000);
  assert.equal(retryDelayMs({ attempt: 3, ...options }), 4000);
  assert.equal(retryDelayMs({ attempt: 4, ...options }), 8000);
  // The cap holds however far the attempt counter climbs.
  assert.equal(retryDelayMs({ attempt: 9, ...options }), 8000);
});

test('the provider Retry-After wins over the computed backoff, and is capped too', () => {
  const options = { baseMs: 1000, maxMs: 8000, jitter: 0 };
  assert.equal(retryDelayMs({ attempt: 5, retryAfterMs: 3000, ...options }), 3000);
  // A hostile header cannot stall a turn past the ceiling.
  assert.equal(retryDelayMs({ attempt: 1, retryAfterMs: 600000, ...options }), 8000);
});

test('jitter stays within its band, never past the ceiling, and can be turned off', () => {
  const options = { baseMs: 1000, maxMs: 60000 };
  // Below the cap the band is unchanged: the largest draw adds the whole jitter share.
  assert.equal(retryDelayMs({ attempt: 1, ...options, jitter: 0.5, random: () => 1 }), 1500);
  // The smallest draw adds nothing.
  assert.equal(retryDelayMs({ attempt: 1, ...options, jitter: 0.5, random: () => 0 }), 1000);
  // No jitter is a deterministic wait.
  assert.equal(retryDelayMs({ attempt: 2, ...options, jitter: 0, random: () => 1 }), 2000);

  // Below the ceiling the band is untouched: `attempt: 5` is `16000` capped (2^4 * 1000),
  // so the largest draw adds half of it and lands on 24000, not on the ceiling.
  assert.equal(retryDelayMs({ attempt: 5, ...options, jitter: 0.5, random: () => 1 }), 24000);
  // Where the exponential has already reached the ceiling the total is clamped to it:
  // without the clamp this would have returned 90000 — a 50% overshoot of the stated bound.
  assert.equal(retryDelayMs({ attempt: 7, ...options, jitter: 0.5, random: () => 1 }), 60000);
  assert.equal(retryDelayMs({ attempt: 9, ...options, jitter: 0.5, random: () => 1 }), 60000);
});

test('the whole wait is bounded, however far the attempt counter and the draw climb', () => {
  const ceiling = 4000;
  // Every attempt, at the largest draw, stays under the ceiling the knob names.
  for (const attempt of [1, 2, 3, 4, 10, 50]) {
    for (const random of [() => 0, () => 0.5, () => 1]) {
      const wait = retryDelayMs({ attempt, baseMs: 1000, maxMs: ceiling, jitter: 1, random });
      assert.ok(wait <= ceiling, `attempt ${attempt} returned ${wait}, past the ${ceiling} ceiling`);
    }
  }
});

test('PROVIDER_RETRY_JITTER=0 means no jitter through the env var, not just the argument', async () => {
  // The knob can express "off": `toRatio` rejects a 0, so this is where a deliberate 0
  // must survive the parse. A blank or junk value still falls back to the default.
  for (const [raw, expected] of [['0', 0], ['0%', 0], ['', 0.5], ['loose', 0.5], ['-1', 0.5]]) {
    process.env.PROVIDER_RETRY_JITTER = raw;
    const { PROVIDER_RETRY_JITTER } = await import(
      `../config/constants.js?jitter=${encodeURIComponent(raw)}`
    );
    assert.equal(PROVIDER_RETRY_JITTER, expected, `PROVIDER_RETRY_JITTER=${JSON.stringify(raw)}`);
  }
  delete process.env.PROVIDER_RETRY_JITTER;
});
// ---------------------------------------------------------------------------
// createProviderThrottle: concurrency and rate
// ---------------------------------------------------------------------------

/** A clock the test moves by hand, with a seeded random so jitter is not exercised here. */
function fixedClock() {
  let at = 0;
  return { now: () => at, advance: (ms) => { at += ms; } };
}

test('the in-flight cap is never exceeded, and a released slot lets the next caller in', async () => {
  const throttle = createProviderThrottle({ maxInflight: 2, requestsPerMinute: 1000, now: () => 0 });

  const a = await throttle.acquire();
  const b = await throttle.acquire();
  assert.equal(throttle.stats().inflight, 2);

  // A third caller waits: settled only once a slot is freed.
  let admitted = false;
  const c = throttle.acquire().then((release) => { admitted = true; return release; });
  await Promise.resolve();
  assert.equal(admitted, false, 'the third call must wait behind the cap');

  a();
  const cRelease = await c;
  assert.equal(admitted, true);
  assert.equal(throttle.stats().inflight, 2, 'still at the cap: b and c hold the slots');

  b();
  cRelease();
  assert.equal(throttle.stats().inflight, 0);
});

test('the rate bucket admits a burst, then makes the next caller wait for a refill', async () => {
  const clock = fixedClock();
  // The in-flight cap is out of the way on purpose: this case is about the *rate* bound
  // alone, and the default cap would block the burst long before the bucket ran dry.
  const throttle = createProviderThrottle({ maxInflight: 1000, requestsPerMinute: 60, now: clock.now });

  // A minute of calls is the bucket's capacity; all of them start at once.
  const releases = [];
  for (let i = 0; i < 60; i++) releases.push(await throttle.acquire());
  assert.equal(throttle.stats().inflight, 60);
  assert.equal(throttle.stats().waitMs > 0, true, 'the bucket is empty');

  // The bucket refills at one call per second.
  clock.advance(1000);
  assert.equal(throttle.stats().waitMs, 0, 'a second of refill is one token');
  const next = await throttle.acquire();
  assert.equal(throttle.stats().inflight, 61);

  for (const release of releases) release();
  next();
});

test('a caller that aborts while queued rejects and never leaks its slot', async () => {
  const clock = fixedClock();
  const throttle = createProviderThrottle({ maxInflight: 1, requestsPerMinute: 1000, now: clock.now });

  const held = await throttle.acquire();
  const controller = new AbortController();
  const queued = throttle.acquire(controller.signal);
  controller.abort(new Error('cancelled by the user'));

  await assert.rejects(queued, /cancelled by the user/);
  // The queued waiter took no token: the count is unchanged and the next caller gets in
  // as soon as the held slot is released.
  assert.equal(throttle.stats().inflight, 1);
  held();
  const next = await throttle.acquire();
  assert.equal(throttle.stats().inflight, 1);
  next();
});

test('release is idempotent, so a finally and a pre-backoff call can both run', () => {
  const throttle = createProviderThrottle({ maxInflight: 1, requestsPerMinute: 1000, now: () => 0 });
  const release = throttle.acquire();
  return release.then((free) => {
    free();
    free();
    assert.equal(throttle.stats().inflight, 0);
  });
});

test('an already-aborted signal refuses before taking any slot', async () => {
  const throttle = createProviderThrottle({ maxInflight: 1, requestsPerMinute: 1000, now: () => 0 });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(throttle.acquire(controller.signal), (error) => error.name === 'AbortError');
  assert.equal(throttle.stats().inflight, 0);
});
