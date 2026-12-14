# Agent — the repeat-failure guard

A model that gets a refusal and sends **the identical call again** has not read the refusal.
The read-before-edit rule states the fix (`config/prompt.md` §3.4): build the next call from
the bytes really on disk, never from memory or a paraphrase. This spec is the host half of
that rule — the moment the host stops trusting an instruction to be read and says it in the
one register that is hard to skim past. The implementation is `app/repeat-failure.js`.

## Identity is the name plus the arguments, `intent` excluded

`callKey()` is the whole notion of "the same call": the tool's name and its arguments,
canonicalised so two objects with the same members in a different key order are one identity
(`stableValue` sorts keys recursively). `intent` is **removed** before the key is built
(`argsWithoutIntent`), because it is the model's own commentary and is reworded between two
attempts at the same call — counting it would mean a genuine repeat never matched.

For `edit_file` the identity is one step looser, and deliberately so: every `search` member
(top-level or inside an `edits` array) has its whitespace runs collapsed before the key is
built. The measured retry loop is a model nudging the search's indentation or spacing
between attempts while the text it means stays the same — each nudge is a byte change, so
the strict key counted it as a new call and the warning never fired. The nudge is now the
same identity, and the second failure carries the warning. `replace` is **not** collapsed:
it is the intent of the call, and two calls that would write different text are different
calls whatever their searches look like.

The consequence is deliberate and worth stating: **a single changed byte makes it a different
call** — outside the search's whitespace. A second `edit_file` whose `search` differs from
the first by one character is not the same call, so it does not earn the warning — which is
right, because a changed search is a genuine second attempt, not a verbatim retry.

## A failure is a streak, and a success breaks it

`createRepeatFailureGuard().observe(outcome)` counts **consecutive** failures of one identity:

- `isError: false` **deletes** the streak. A call that failed once and then worked has been
  fixed, and leaving the count would fire the warning on an unrelated later attempt;
- an error increments the count and answers `null` for the first `threshold − 1` failures;
- on the `threshold`-th failure — **two**, the number the feedback names — and every one after
  it, it answers `{ key, count, warning }`.

## The warning is all caps, and it is injected into the failed call's own result

`formatRepeatFailureWarning()` is the wording: the tool name, the count, and the fix, in mixed
case only for the tool name and the number. It also names the nudge loop directly:
re-indenting or re-spacing the search is not a new attempt. All caps for the rest is not decoration — the
message it competes with is a structured refusal the model already ignored once, and the point
of this one is that it is not skimmed past.

The warning rides **the failed call's own `tool` chunk** (`app/tool-batch.js`), so it lands in
the model's context at the exact call it is about:

- a result that is a **JSON object** — the convention across `tools/`, `docs/agent/tool-call-contract`
  — keeps its fields and gains a `repeat_failure` member carrying `count` and `warning`. The
  failure is therefore still visible to `toolResultFailed()`, and the body stays machine-readable;
- a **control payload** (`detectCompactionRequest`) is left **untouched**: it is an instruction
  rather than a result, and a wrapped request would stop being one;
- anything else is a plain payload and the warning is **prepended**, so it is the first thing
  the model reads.

## The guard is host state, one per conversation

Two identical failures are usually in **two different assistant messages**, so a per-batch
counter would never reach two. The guard therefore lives on the `ConversationManager`
(`app/conversation-manager.js`, `this.repeatGuard`) and is passed into every batch through
`app/manager-turn.js#runToolBatch`. It is host state like the model-call pulse: **never a
chunk**, never sent to the provider, and absent — a bare tool call, the batch's own suite — the
results are stored exactly as they were.

It is **presentation for the model and a value for the tests**: the reader sees the refusal row
it always saw (`app/refusal-line.js`), and the counter is a pure object the suites drive
directly. Nothing about it is persisted, so a resumed session starts with a clean guard, which
is the safe direction — a streak is about what the model is doing *now*.

<!--
implementation: app/repeat-failure.js, app/tool-batch.js, app/conversation-manager.js,
app/manager-turn.js
-->
