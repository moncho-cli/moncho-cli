# Item-section sizing, measured

What a collapse gate has to decide, measured from the archived session records in
`agent/sessions/` and `agent/bubbles/` rather than assumed.

Probe: `agent/utils/item-section-sizes.js` (re-runnable; reads `context.json` records
and groups chunks by their stored `items` attribution, estimating tokens with the same
rule the harness compacts with — `utils/tokens.js#estimateMessageTokens`).

## Item sections

Only records that stored chunk attributions can be measured; the field is optional and
predates most of the archive, so the sample is small and this number should be re-read
once sessions recorded after the gate exists are available.

| metric | value |
| --- | --- |
| records scanned for sections | 12 |
| sections measured | 15 |
| section tokens p50 | 28.1k |
| section tokens p90 | 84.3k |
| section tokens max | 114.6k |
| smallest section | ≥ 2.00k (12 of 15 are at or above it) |

**The finding that matters:** no section in the sample is *small*. My working
assumption when proposing the gate was that trivial items would be collapsed for no
gain, and that the gate existed to skip those. The data shows the opposite — the
sections are large, and at 28.1k median a single solved item is a fifth of a 128k
budget. The gate's job is therefore not to filter trivia. It is to encode *when a large
section is still worth keeping*, which is a question about calls remaining, not size
alone.

Distinct sections collapse at similar rates: a gate at 16k would still collapse 60% of
them, at 32k about 47%. There is no threshold in the 2k–32k range that separates a
"trivial" population from a "worthwhile" one, because the population is not bimodal.

## Whole windows

| metric | value |
| --- | --- |
| records carrying chunks | 140 |
| window tokens p50 | 65.8k |
| window tokens p90 | 197.1k |
| window tokens max | 238.5k |

This corroborates the reported "~100k average context": the median archived window is
65.8k and the top decile is 197.1k, against a configured ceiling of 251k
(`.env:23`, `context.json` `stats.maxTokens`). The ceiling is set close to the largest
window ever recorded, which is why growth is never forced to stop early.

## What is not measurable from history

Cache hit rate. `sanitizeEntry` (`utils/usage-stats.js`) dropped unknown keys, so no
archived record holds a cached-token counter; the `usage` block in every stored record
carries only `requests`, `exactRequests`, `estimatedRequests`, `promptTokens`,
`completionTokens`, `totalTokens`, `thinkingMs`, `toolMs`. The per-kind and cached
counters added since are written only by sessions started after that change, so the
before/after comparison this measurement was meant to feed has to be gathered live from
the next sessions rather than reconstructed from the archive.

`/usage` now reports it per call kind (`utils/usage-stats.js#formatUsageRows`), which is
what those sessions will be read with.