# Read-only sub-agents

A tool result becomes a `tool` chunk, and that chunk is **re-sent on every later call** of
the conversation — so a turn that spends twenty greps and reads pays for those bytes again
and again, and can force a compaction that discards everything else. A **sub-agent** takes
that cost out of the parent's window: it gets its own window, works in it, and hands back
**exactly one summary**. The parent receives one `tool` chunk no matter how much the child
read.

The feature is therefore a *context-hygiene* mechanism that happens to also buy parallelism.
The fan-out is the visible part; the token saving is the substance.

## One child, one window, one answer

`runSubAgent()` (`app/subagent-runtime.js`) is the whole of it, and three properties make it
safe:

| Property | Why |
| --- | --- |
| **Its own window and pulse** | The child's chunks land in its own `ContextWindow`, and its budget is its own `createTaskPulse` bounded by `SUBAGENT_MAX_MODEL_CALLS` — so a child that loops cannot advance the parent's pulse or widen the parent's window. |
| **A read-only tool set** | `readOnlyToolset()` filters the parent's readers through `READ_ONLY_TOOLS`, then subtracts `SUBAGENT_DENY_TOOLS`. A child can investigate and can never write. |
| **An abort tree** | The child's signal is derived from the parent's, so one ESC cancels the orchestrator **and** every child. A cancelled child resolves a structured cancellation, never a rejection — an aborted fan-out still produces one result per child. |

### The child gets the full budget

`SUBAGENT_MAX_MODEL_CALLS` defaults to `PULSE_LIMIT_DEFAULT` — the **same** budget the main
agent gets for a whole item, not a small one of its own. A probe that reads a few files, greps
and answers is the easy case; the one that matters is the search that needs a dozen reads, and
stopping *that* at a dozen calls made the child answer "reached its model-call budget without a
final answer" where a few more calls would have finished it. The bound still exists and is
still the child's own — a child that loops is stopped by its own pulse and can never advance
the parent's — it is simply no longer tighter than the parent's.

### Two tools a child is never offered

`SUBAGENT_DENY_TOOLS` names them, and each is denied for its own reason:

- **`investigate`** — a child that could spawn a child turns one bounded probe into an
  unbounded tree. Nesting is an orchestrator decision, never a child's.
- **`compact_context`** — it reaches the *registered* window through `utils/host.js`, which is
  the parent's. A child calling it would shrink the conversation it exists to stay out of. The
  child's **own** window is still compacted when it outgrows its budget — the runtime does that
  itself (§ How much room a child gets), so denying the tool costs the child nothing.

The child's system prompt defaults to `''` — silence, **never Moncho's** — so a child does
not answer as the orchestrator. A profile supplies the real text (§ Profiles).

## How much room a child gets

A child exists to read broadly, so it needs real room — but its room is a **fraction of the
main window**, not a second full one. `SUBAGENT_CONTEXT_TOKENS` (`config/constants.js`) is
`SUBAGENT_CONTEXT_RATIO` (default `0.25`, a quarter) of `CONTEXT_MAX_LENGTH`, so one knob
keeps every child proportionate to whatever provider the install is on: shrink the main
window and each child shrinks with it.

The fraction is a **real bound** because the runtime enforces it. `ContextWindow.maxTokens`
only gates `needsCompaction()` — `request()` returns every chunk — so a size alone would be
cosmetic. Before each provider call `runSubAgent()` checks the child's own window and, when it
has outgrown its budget, compacts it. The child cannot do this itself: `compact_context` is
denied because it reaches the *parent's* window through the host registry, so the ending that
matters belongs to the runtime. The summariser call goes through the same `callModel` the
child uses (with `systemPrompt: false`, so it does not answer as an agent), which means it is
metered and throttled like any other call, and it does **not** count against the child's
`SUBAGENT_MAX_MODEL_CALLS` — the budget bounds *work*, not housekeeping. A failed compaction
is caught and logged: the child carries on with the window it has rather than losing its
answer to a summariser that never came back.

## A pinned row while it works, one chunk when it lands

The whole point is that a child's working stays out of the parent's window — which would
leave the conversation showing *nothing* while a fan-out reads and thinks. The pinned block
is the answer, and its shape follows the rule the rest of the window already keeps.

**A running child is host state, never a chunk.** `createSubAgentBlocks()`
(`app/subagent-block.js`) keeps one row per running child, keyed by agent id, exactly as the
chunk stamps, the item attributions and the journal provenance are kept *beside* the chunks
and never on them. The reason is the same and it is structural: a chunk is sent to the
provider verbatim, so a status row that *was* a chunk would put the child's working straight
back into the parent's request. `snapshot()` returns a view; nothing in the registry can
reach `request()`.

- **pinned to the bottom, rewritten with the latest message.** A child reports progress one
  message at a time and only the newest describes what it is doing *now*; keeping the history
  would make the row grow into the very transcript this avoids. `createSubAgentBar()`
  (`app/subagent-bar.js`) paints the pinned rows over the conversation's bottom edge, bounded
  at `maxRows`, floating so their appearance never reflows the layout below.
- **unpinned the moment it has a final response.** `settle()` marks the entry terminal and
  `snapshot()` drops it, which is the whole behaviour: *pinned until it answers, then one
  more chunk as usual.*
- **promoted into the ordinary shape.** `promoteSubAgentResult()` (`app/subagent-promote.js`)
  builds the chunk through `formatToolResultChunk()` — the same builder every other tool
  result uses — so the model reads a child's answer exactly as it reads a `read_file`. A
  failure, cancellation or exhausted budget still promotes exactly **one** chunk, marked, so
  the provider's call/result pairing stays balanced. The chunk is added *before* the pin is
  cleared, so the hand-over has no gap.

## The capture: what a child produced survives it

Everything above keeps a child's working *out* of the parent's window, which is right for the
context and wrong for **durability**: the parent's record holds nothing about a fan-out until
the child answers, so a crash, a killed process or a resumed session lost every child that had
not yet landed — including the ones that had already reached a finding.

`utils/subagent-capture.js` owns the shape of the file that closes that gap and
`utils/subagent-capture-store.js` owns where it lives. One child, one file, in the folder
`subAgentOwner()` already resolves for its tracking pair:

    agent/sessions/<parent>/subagents/<child>/capture.json

Three properties make it worth having:

- **it grows as the child works.** `createSubAgentCaptureWriter()` starts the file the moment
the child starts — so a child killed on its very first call is still findable, and a resumed
session can tell "asked and never answered" from "never asked" — and appends one step per
thing the child does: its process messages, the prose beside its calls, what each tool handed
back (with the call named), and the summary it finally returned. Every step is flushed as it
happens, and the file is rewritten whole from a record that only grows, so what a crash costs
is the step in flight and never the ones behind it.
- **it is a record, not a window.** Nothing in it is ever sent to a provider. It is the same
fact as the pinned block (`app/subagent-block.js`), written where a crash cannot take it —
which is also why every step is bounded at `SUBAGENT_CAPTURE_MAX_TEXT` with the cut stated: a
child that read a 40 KB blob must not write a transcript in disguise. The number of steps
needs no cap of its own, because a child's steps are already bounded by its own model-call
budget and the per-batch tool cap.
- **a settled capture says how it ended.** Every exit from the child loop — a final answer, an
exhausted budget, a cancellation, a failure — settles the file, so it never reads `running`
forever. An interrupted child is exactly the case the capture exists for, so that distinction
is the one it must not lose: a complete finding against a partial one.

Writing is **best effort and never fatal**: a capture is insurance, not the channel a child's
answer travels on, so a write that fails is logged and the child carries on. Failing the run
because a bookkeeping file could not be written would trade a certain answer for a possible
record of it. Reading is forgiving in the same spirit — a missing or unreadable file answers
`null`, never a throw, so a broken capture cannot block a resume.

## Recovering a fan-out that never finished

A capture is only worth having if a resumed session can *reach* it, and the crash that makes it
matter is exactly the one that makes the session unusable. The assistant chunk carrying an
`investigate` fan-out is stored **before** the batch dispatches (`app/tool-batch.js`), and the
autosave writes it on the leading edge (`app/session-autosave.js`) — so a crash mid-fan-out leaves
a stored history whose `tool_calls` have no matching `tool` results. The resume path restores that
verbatim, and a provider refuses such a history with a 400: **permanently**, because the history is
carried from call to call. The session is then dead *and* the captures the children wrote are
unreachable through it, which is backwards.

`app/subagent-recovery.js` is the repair. It is deliberately the pure half — the captures are read
through an injected reader, and nothing there writes or calls a provider — and three rules keep it
honest:

- **only a dangling `investigate` call is touched.** A history can be unbalanced for reasons that
have nothing to do with sub-agents (a compaction that split a batch, a hand-edited record), and
inventing a result for a `read_file` would be a lie about what the tool returned. The pairing is
read with `api/provider-analysis.js#analyzeToolPairing`, the same reader the provider diagnostic
uses, so "unanswered" means one thing in this codebase rather than two.
- **a child's own capture answers the call.** `subAgentCaptureOutcome()` reports the finding the
child had really reached — its summary, or the prose and tool results its steps recorded — never a
bare step count, which would tell the model that something happened without saying what. A call
whose children all landed is promoted as a success; one with a child that never finished is marked
`[error]` and still carries what the others produced. A capture that recorded no call id (written
before the field existed) is matched by position, last and never stealing a child from a call that
named it.
- **the repair is additive.** It appends `tool` chunks and never rewrites or drops an existing one,
so a history that was already well-formed is returned unchanged and a resumed conversation keeps
every byte it had. A dangling `tool_calls` chunk is by construction the *last* chunk of the history
(the results are what never arrived), so appending is where its results belong — and the three
index-aligned arrays follow through `window.add()` rather than through `replace()`.

The repair runs on the **restored window** (`app/session-open.js#recoverInterruptedFanOut`), because
the window is what the next call sends: closing the gap there is what makes the resume work, and it
leaves the record on disk untouched until the next save writes the repaired history. `main.js`
calls it after `--session` restores, and `/sessions` after its own restore, so both resume paths are
repaired. A capture that cannot be read is simply absent — a broken file must never block a resume.

## The seam the tool reaches

A tool is a plain function with JSON arguments, so `tools/investigate.js` cannot be handed
the parent's provider call. `createSubAgentService()` (`app/subagent-service.js`) is built
over those seams in `main.js` and registered with `registerSubAgentService()`; the tool reads
it at call time, exactly as `compact_context` reaches the live window. With nothing
registered the tool answers `NO_SUBAGENT_SERVICE` rather than half-starting a child.

The service owns the two things a spawn needs that outlive one call: the **pool** that bounds
the fan-out at `SUBAGENT_MAX_INFLIGHT`, and the **pinned blocks**. One call carries one
`question` or a `questions` array; the answers come back in question order, which is the order
the parent's chunks are stored in. `investigate` returns them as **one JSON body** — the
tool's return value is what the batch stores as the one `tool` chunk, so a fan-out's whole
result is one chunk.

## Profiles

`utils/subagent-profile.js` is the **PROFILE.md library** — the system prompt a child runs
under when a spawn names one (`investigate({ profile: 'investigator' })`). Two sources, in
order and never a third:

1. the **project's own** — `.moncho/profiles/<name>.md`, inside the gitignored state tree, so
   a team shapes its investigators without touching the shipped install;
2. the **shipped** set — `config/profiles/<name>.md`, a small generic starting point
   (`investigator`, `verifier`).

Three rules: **absence is silence** (a missing, empty or unreadable profile answers `''`, the
same contract `utils/project-rules.js` and `maintainerGuidance()` keep); **the name is
sanitised** to one path segment before it touches the filesystem, so "read me a profile"
never becomes "read me any file"; and **the text is bounded** at `MAX_PROFILE_CHARS`, with
the cut stated rather than silent.

## Per-agent tracking: the child's own checklist

A long child task runs the full `update_task` loop, and that is where the danger is.
`utils/host.js` holds **one** module-level `currentSession`, and `utils/tracking-store.js`
resolves every path through it — so a child's `update_task` would rewrite the orchestrator's
own `task.md`, and two children would clobber each other.

`utils/tracking-owner.js` fixes it with `AsyncLocalStorage`: the answer is **per async task**
rather than per process. The orchestrator's turn runs under its own owner, each child under
its own, and the store reads `currentOwner()`. A child's owner is resolved by
`subAgentOwner()` to `<dir>/<parentId>/subagents/<childId>` and carries the `subagent: {
parentId, profile }` marker, so its record is unmistakably a sub-agent's — nested under the
conversation it belongs to, never loose among the user's sessions.

The one rule that makes it safe is **fail closed**: a child that cannot find its own owner is
refused (`NO_SESSION`), never fallen back to the parent's pair. Silently writing into the
orchestrator's checklist is worse than a refused call, because it is invisible and it
corrupts the plan the session is driving itself from.

## Why the provider throttle comes first

A single conversation calls the model one at a time; the moment a turn fans out, a provider
answers with `429` — or bans the key. `utils/provider-throttle.js`
(`docs/runtime/provider-throttle`) is the shared bound every provider call passes through, so
this feature cannot turn a working single-call harness into one that rate-limits itself.
