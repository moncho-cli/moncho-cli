import {
  MAX_INFLIGHT_PROVIDER_CALLS,
  PROVIDER_REQUESTS_PER_MINUTE,
  PROVIDER_RETRY_BASE_MS,
  PROVIDER_RETRY_MAX_MS,
  PROVIDER_RETRY_JITTER,
} from '../config/constants.js';

/**
 * The shared provider throttle (`docs/runtime/provider-throttle`).
 *
 * A single conversation calls the model one call at a time, so nothing here was needed
 * while that was the only shape. The moment a turn can run several sub-agents at once,
 * the calls fan out and the provider answers **429 Too Many Requests** — or, worse,
 * bans the key. The bound is therefore the *provider's*, not one agent's, and it lives
 * in one object every caller goes through.
 *
 * Three separate things are bounded here, because they are three different ways a
 * provider says no:
 *
 *  - **concurrency** — how many calls are open at once (`MAX_INFLIGHT_PROVIDER_CALLS`).
 *    A provider can allow 60 requests a minute and still refuse 20 open at one instant.
 *  - **rate** — how many calls are *started* per minute (`PROVIDER_REQUESTS_PER_MINUTE`),
 *    as a token bucket: a call that finds it empty waits rather than failing.
 *  - **backoff** — how long to wait after a failure. Jittered (so several agents that
 *    failed together do not retry together, which is the thundering herd this module
 *    exists to prevent) and `Retry-After`-aware (the provider's own answer wins over our
 *    guess).
 *
 * Every clock and every random source is **injected**, so the whole module is provable
 * without sleeping or flaking: `createProviderThrottle({ now, random })` and the pure
 * `retryDelayMs()` take them as arguments.
 *
 * Nothing here throws on its own. `acquire()` waits, and rejects only when the caller's
 * own `AbortSignal` fires — a cancelled task must never be left holding a slot.
 */

/** A numeric `Retry-After` value, in milliseconds, or `null` when there is none to read. */
export function parseRetryAfter(value, now = Date.now()) {
  const raw = String(value ?? '').trim();
  if (raw === '') return null;

  // The documented shape is *seconds*, and providers in the wild sometimes send a
  // rounded-up zero, which means "retry now" rather than "retry after nothing".
  if (/^\d+$/.test(raw)) {
    const seconds = Number.parseInt(raw, 10);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
  }

  // The other documented shape is an HTTP-date; a date already in the past is a wait of
  // zero, never a negative one. The letter guard matters: `Date.parse` happily reads
  // `12.5` as a date in the year 12, which would answer a nonsense header with "retry
  // now" instead of "no answer to read".
  if (!/[A-Za-z]{3}/.test(raw)) return null;
  const at = Date.parse(raw);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, at - now);
}

/**
 * How long to wait before the next attempt, in milliseconds.
 *
 * Pure, so every rule below is provable on literals. The order is the rule:
 *
 *  1. the provider's own **`Retry-After`** wins when it is present — it is the one
 *     authority on how long that provider wants to be left alone;
 *  2. otherwise an **exponential** wait (`base * 2^(attempt-1)`), capped at `maxMs`, so a
 *     long outage does not leave the user waiting on an ever-growing delay;
 *  3. plus **jitter** of up to `jitter` of the computed wait, so N callers that failed
 *     together spread out instead of colliding again.
 *
 * The `Retry-After` is capped too: a hostile or mistaken header must not stall a turn for
 * an hour.
 *
 * **`maxMs` is a ceiling on the whole wait, every branch included.** The jittered wait is
 * clamped at it, so the value returned never exceeds `maxMs` — which is what makes the knob
 * a bound a user can rely on rather than a floor under the jitter. The band below the cap is
 * unchanged (at a small attempt the wait is still `capped * (1 + jitter * draw)`); the clamp
 * bites only where adding the jitter would have overshot the ceiling.
 *
 * @param {object} [options]
 * @param {number} [options.attempt] the 1-based attempt that just failed
 * @param {number} [options.baseMs] the first backoff
 * @param {number} [options.maxMs] the ceiling, applied to every branch
 * @param {number|null} [options.retryAfterMs] the provider's own answer, in ms
 * @param {number} [options.jitter] the fraction of the wait to add at most (0–1)
 * @param {() => number} [options.random] the random source (injected for tests)
 * @returns {number} the wait, in whole milliseconds
 */
export function retryDelayMs({
  attempt = 1,
  baseMs = PROVIDER_RETRY_BASE_MS,
  maxMs = PROVIDER_RETRY_MAX_MS,
  retryAfterMs = null,
  jitter = PROVIDER_RETRY_JITTER,
  random = Math.random,
} = {}) {
  const ceiling = Number.isFinite(maxMs) && maxMs > 0 ? maxMs : PROVIDER_RETRY_MAX_MS;

  if (Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    return Math.min(Math.floor(retryAfterMs), ceiling);
  }

  const base = Number.isFinite(baseMs) && baseMs > 0 ? baseMs : PROVIDER_RETRY_BASE_MS;
  const exponent = Math.max(0, Math.floor(Number.isFinite(attempt) ? attempt : 1) - 1);
  const capped = Math.min(base * (2 ** exponent), ceiling);

  const share = Number.isFinite(jitter) && jitter > 0 ? Math.min(jitter, 1) : 0;
  if (share === 0) return Math.floor(capped);
  const draw = typeof random === 'function' ? random() : 0;
  const bounded = Number.isFinite(draw) ? Math.min(Math.max(draw, 0), 1) : 0;
  // The jittered wait is computed exactly as it always was — `capped` plus up to `share` of
  // itself — and the **total** is then clamped at the ceiling. So the band below the cap is
  // byte-for-byte the old one (at a small attempt the two rules agree), and the only place
  // they differ is the top of the range, where adding on top would have overshot the very
  // bound the knob promises.
  const jittered = capped + capped * share * bounded;
  return Math.floor(Math.min(jittered, ceiling));
}

/** Reject with the abort reason, or `null` while the caller has not cancelled. */
function abortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const error = new Error('The provider call was aborted while queued.');
  error.name = 'AbortError';
  return error;
}

/**
 * One shared throttle: an in-flight semaphore and a token-bucket rate governor.
 *
 * The two bounds are checked together before a call starts and released together after
 * it ends, so a caller has one operation to reason about — `acquire()` returns the
 * `release` it owes, and the slot is returned exactly once however the call ends.
 *
 * @param {object} [options]
 * @param {number} [options.maxInflight] how many calls may be open at once
 * @param {number} [options.requestsPerMinute] how many may be started per minute
 * @param {() => number} [options.now] the clock (injected for tests)
 * @returns {{acquire: Function, release: Function, stats: Function}}
 */
export function createProviderThrottle({
  maxInflight = MAX_INFLIGHT_PROVIDER_CALLS,
  requestsPerMinute = PROVIDER_REQUESTS_PER_MINUTE,
  now = () => Date.now(),
} = {}) {
  const limit = Number.isFinite(maxInflight) && maxInflight > 0 ? Math.floor(maxInflight) : 1;
  const capacity = Number.isFinite(requestsPerMinute) && requestsPerMinute > 0 ? requestsPerMinute : 1;
  // The bucket holds one minute of calls and refills at that rate.
  const refillPerMs = capacity / 60000;
  let tokens = capacity;
  let lastRefill = now();
  let inflight = 0;
  const queue = [];

  function refillTokens() {
    const at = now();
    const elapsed = Math.max(0, at - lastRefill);
    if (elapsed <= 0) return;
    tokens = Math.min(capacity, tokens + elapsed * refillPerMs);
    lastRefill = at;
  }

  /** The first queued waiter that could proceed now, pumping the queue in order. */
  function pump() {
    refillTokens();
    while (queue.length > 0) {
      const waiter = queue[0];
      if (waiter.cancelled) { queue.shift(); continue; }
      if (inflight >= limit || tokens < 1) break;
      queue.shift();
      inflight += 1;
      tokens -= 1;
      waiter.settle();
    }
  }

  /** How long, in ms, until a token is available — 0 when one is available now. */
  function waitForToken() {
    refillTokens();
    if (tokens >= 1) return 0;
    const missing = 1 - tokens;
    return Math.ceil(missing / refillPerMs);
  }

  /**
   * Wait for a slot, then take it.
   *
   * Resolves to the `release` the caller must invoke. Rejects with the caller's own
   * abort reason when the signal fires while queued — and, crucially, **does not leak a
   * token or a queue entry** when it does.
   */
  function acquire(signal = null) {
    if (signal?.aborted) return Promise.reject(abortError(signal));

    refillTokens();
    if (inflight < limit && tokens >= 1) {
      inflight += 1;
      tokens -= 1;
      return Promise.resolve(makeRelease());
    }

    return new Promise((resolve, reject) => {
      const waiter = {
        cancelled: false,
        settle: () => resolve(makeRelease()),
      };
      queue.push(waiter);

      if (signal) {
        const onAbort = () => {
          if (waiter.cancelled) return;
          waiter.cancelled = true;
          reject(abortError(signal));
          // The entry is left in the queue and skipped on the next pump, so removing it
          // here cannot disturb the order the other waiters are settled in.
        };
        // `{ once: true }` so a long-lived signal does not accumulate listeners.
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  function makeRelease() {
    let released = false;
    return function release() {
      if (released) return;
      released = true;
      inflight = Math.max(0, inflight - 1);
      pump();
    };
  }

  /** The live counts, for the status line and the tests. */
  function stats() {
    refillTokens();
    return {
      inflight,
      maxInflight: limit,
      tokens: Math.floor(tokens * 1000) / 1000,
      capacity,
      queued: queue.filter((waiter) => !waiter.cancelled).length,
      waitMs: waitForToken(),
    };
  }

  return { acquire, release: makeRelease, stats };
}

/**
 * The process-wide throttle every provider call shares.
 *
 * A module-level singleton on purpose: the limit belongs to the **provider**, so two
 * conversations in one process must queue behind one another, not each get their own
 * allowance. `api/ollama.js` uses this by default and accepts an injected one, so a
 * test can drive the retry path without sharing state with any other suite.
 */
export const providerThrottle = createProviderThrottle();
