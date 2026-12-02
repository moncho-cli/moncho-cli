# One shared provider throttle

A single conversation calls the model one call at a time, and nothing had to bound that.
The moment a turn can run several **sub-agents** at once (`docs/context/subagents`), the
calls fan out — and a provider answers a fan-out with `429 Too Many Requests`, or, worse,
bans the key.

The bound is therefore the **provider's**, not one agent's. One object holds it, every
provider call goes through it, and it lives in `utils/provider-throttle.js`.

## Three limits, because a provider says no in three ways

They are enforced together before a call starts and released together after it ends, so a
caller has one operation to reason about.

| Limit | Knob | Why it is separate |
| --- | --- | --- |
| **Concurrency** | `MAX_INFLIGHT_PROVIDER_CALLS` | A provider can allow 60 requests a minute and still refuse 20 open at one instant. |
| **Rate** | `PROVIDER_REQUESTS_PER_MINUTE` | A token bucket holds one minute of calls and refills at that rate; a call that finds it empty waits rather than failing. |
| **Backoff** | `PROVIDER_RETRY_*` | How long to wait after a failure — jittered, and aware of the provider's own answer. |

## `Retry-After` first, our guess second

`parseRetryAfter()` reads both documented header shapes:

- a **numeric** count of seconds (`Retry-After: 30`);
- an **HTTP-date** (`Retry-After: Wed, 21 Oct 2026 07:28:00 GMT`), read as a wait from now,
  floored at zero so a date already in the past is "retry now" and never a negative wait.

Anything else — a date-shaped string with no letters, which `Date.parse` would happily read
as a year — answers `null`. A header we cannot understand is **no reason to wait**, which is
the honest answer rather than a guess.

`retryDelayMs()` is pure, and the order is the rule:

1. the provider's own `Retry-After` wins when present — it is the one authority on how long
   that provider wants to be left alone, and it is capped too, so a hostile or mistaken
   header cannot stall a turn for an hour;
2. otherwise an **exponential** wait (`base * 2^(attempt-1)`) capped at
   `PROVIDER_RETRY_MAX_MS`, so a long outage does not leave the user on an ever-growing
   delay;
3. plus **jitter** of up to `PROVIDER_RETRY_JITTER` of the computed wait, so N callers that
   failed together spread out instead of colliding again — the thundering herd this module
   exists to prevent.

`PROVIDER_RETRY_MAX_MS` is the ceiling on the **whole** wait, jitter included: the jittered
wait is clamped at it, so no branch ever exceeds it. The band below the cap is unchanged —
at a small attempt the wait is still the exponential plus its jitter share — and the clamp
bites only where adding the jitter would have overshot the very bound the knob promises.
Setting `PROVIDER_RETRY_JITTER=0` turns jitter off entirely and leaves a deterministic wait.

Every clock and random source is injected (`createProviderThrottle({ now, random })` and
`retryDelayMs()` take them as arguments), so the whole module is provable without sleeping
or flaking.

## One slot, owed and returned

`acquire(signal)` waits for a slot and resolves to the `release` the caller must invoke; it
rejects **only** with the caller's own abort reason when the signal fires while queued. A
cancelled task never leaks a slot, and `release()` is idempotent — so a `finally` and a
pre-backoff call can both run it without double-returning.

`providerThrottle` is the **process-wide singleton**: two conversations in one process
queue behind one another rather than each getting their own allowance. `api/ollama.js` uses
it by default and accepts an injected one (`throttle`), so a suite drives the retry path
without sharing state with any other test.
