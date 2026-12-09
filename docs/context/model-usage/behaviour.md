# Context — token usage per model

The status-bar meter answers *how full is the window right now*. It is a view, not
a record: the number moves as the conversation grows and dies with the process.
The question a user actually asks of a long-running agent is a different one —
**how much did each model consume?** — and answering it needs an accounting table
that outlives the turn. This spec fixes that table; the implementation is linked
below.

## What is counted, and against which model

- The unit of account is the **provider call**, not the chunk. One turn with two
  tool calls is **two** calls: the answer that asked for them and the answer that
  followed their results. The results cost nothing themselves — they are only
  *sent* with the next call. A compaction that fires mid-turn is a call too, and
  it is counted like any other.
- A call is recorded against the **model that answered it**, keyed by the same
  label the status bar shows (`config/constants.js#describeModel`). A model that
  was never used has no entry rather than a row of zeroes.
- An unnamed model still counts, under the placeholder key
  (`utils/usage-stats.js#UNKNOWN_MODEL`): a dropped count would silently
  under-report the session.

## Exact versus estimated

| What the provider did | How the call is counted |
| --------------------- | ----------------------- |
| reported `usage` counters | `exactRequests` + its own numbers |
| reported nothing | `estimatedRequests` + the measured prompt and answered text |

- The provider spellings are normalised in **one** place
  (`api/ollama.js#normalizeUsage`): OpenAI's `usage.prompt_tokens` /
  `completion_tokens` / `total_tokens`, and Ollama's flat `prompt_eval_count` /
  `eval_count` with the total summed when absent.
- A response with no counters normalises to **null**, never to zero. That
  distinction is the whole point: the accounting layer must know whether a number
  is a reading or a guess.
- The fallback reuses the window's characters-per-token rule
  (`utils/tokens.js#estimateTextTokens`), so an estimate stays comparable with the
  meter instead of being a second, unrelated unit.
- A row therefore always adds up: `requests === exactRequests + estimatedRequests`.
  Two models can be compared on their exact counts alone; mixing the two kinds
  silently is what the split exists to prevent.

## The table

One entry per model, holding `requests`, `exactRequests`, `estimatedRequests`,
`promptTokens`, `completionTokens` and `totalTokens`.
`utils/usage-stats.js#normalizeModelUsage` is the single normaliser every reader
and writer goes through:

- counters are clamped to non-negative integers, so a hand-edited file or an
  older schema cannot produce a negative total;
- an entry under an empty name is **dropped**, not merged into someone else's
  model;
- a malformed entry becomes zeroes instead of throwing — a broken table must never
  cost the user their session.

### Working time on the same entry

The same entry also carries `thinkingMs` and `toolMs`: how long that model spent
thinking and how long the tool calls it asked for spent resolving
(`docs/context/working-time`). They are a **different unit** from the counters, so
they are written by a different function:

- `applyCall()` never touches the time, and `applyTime()` never touches the tokens.
  A call retried twice is one request but three thinking spans, and both facts have
  to survive;
- `createUsageMeter().recordTime(model, span)` is the second mutator, and a model
  that never worked simply reports zero — which is why a table written before the
  counter existed keeps exactly the row it always had;
- `formatUsageRow()` appends `· working <dur> (thinking <dur>, tools <dur>)`
  **only when some time was worked**, so `/usage` gained a suffix rather than a
  column of zeroes.

`createUsageMeter()` is the live object the loop records into. `table()` returns a
**copy**, so a caller can store a snapshot without it changing under its hands,
and `replace()` installs a stored table as the live one, which is what a resume
needs: the session file is the accounting record of that conversation, so
resuming **continues** the counts instead of starting a second set beside them.

## Persistence

- The session file carries the table as `usage`
  (`utils/session-store.js#serializeSession`), next to `stats` and the chunks, so
  the conversation and what it cost travel together.
- `parseSession()` normalises the block on read and tolerates its **absence**: a
  session written before the table existed still loads and resumes
  (`docs/runtime/session-store`). `sessionUsage()` is the accessor a resume uses.
- `main.js` saves the table with every turn, so `/usage` survives a restart of the
  process, and a resumed session reports the whole conversation, not just the part
  since it was reopened.

## The cache share

A prompt is not billed as one number. The provider discounts the part of it that
repeats an earlier request, so the same 100k window can cost a tenth of another
one — and a row that reported only `promptTokens` could not tell them apart. That
is why every call carries two figures:

- `cachedPromptTokens` is the share the provider **served from its prompt cache**;
- it is **part of** `promptTokens`, never added beside it. The provider bills the
  whole prompt and discounts the cached part, so summing the two would count the
  window twice. The direct share is the remainder.
- A provider contradicts itself when it reports more cached tokens than prompt
  tokens; the figure is clamped to the prompt, because a row showing 120% cached
  is worse than one showing 100%.
- A provider that reports nothing is a **measured zero**, not an unknown: it
  served none of the prompt from cache. An *estimate* also reports zero, because
  claiming a hit on a call nobody reported would be a guess dressed as a reading.
- `cacheHitRate()` reports the share as a percentage, and `null` when there was no
  prompt at all — a fresh session reads differently from one that measured nothing.

The rate is stated **inside the prompt field** of a row
(`prompt 1.00k (90.0% cached)`) rather than as a new column, so a row from a
provider that reports no cache keeps the shape it always had.

## How the calls were spent

The same token is not worth the same in every call. A main-turn call appends to
the session's own prefix, so what it adds is re-sent with every later request; a
compaction summary or a subagent's work happens in a request that touches no
session prefix at all and can never hit its cache. Counting them together hides
exactly the difference the table exists to show.

- Every call is charged to one of `CALL_KINDS` (`utils/usage-stats.js`):
  `main`, `subagent` or `compaction`. A call that names none is a **main** turn,
  which is what keeps every caller predating the index behaving as before.
- An unrecognised kind falls back to the default instead of inventing a slot, so
  a typo cannot grow the table into a shape the schema does not know.
- A subagent's calls are metered against the **session's own table and the
  answering model**, charged to `subagent`. The child reaches the provider
  directly rather than through the conversation manager, so without this seam a
  fan-out cost nothing the session could see — and a measurement that cannot see
  it would report `investigate` as free.
- `formatKindRows()` prints one line per kind that saw traffic, and nothing for a
  kind the record never charged: a session that used no subagent gains no lines.

## Reporting

`/usage` (`app/commands.js#usageCommand`) prints one line per model, alphabetical
so two runs can be compared line by line, with the exact/estimated split spelled
out, then a line per call kind, and a total when more than one model was used. An
empty table says so instead of printing a table of zeros. The status bar keeps
showing the *window*: the two views answer different questions and neither
replaces the other.

## See also

- Implementation: `api/ollama.js`, `utils/usage-stats.js`,
  `app/conversation-manager.js`, `utils/session-store.js`,
  `app/session-recorder.js`, `app/commands.js`, `main.js`
- The live meter: `docs/context/usage-refresh`, `docs/context/token-accounting`
- Where the numbers are stored: `docs/runtime/session-store`
- The command surface: `docs/interface/commands`
- Proof: `tests/model-usage.test.js`