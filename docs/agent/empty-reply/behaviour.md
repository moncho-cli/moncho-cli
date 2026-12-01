# Agent — an empty reply does not end a turn

An assistant message that carries **no tool call and no text** answers nothing, and the turn
loop used to read it as the reply that closes the turn. The result was a silent one: the loop
stored a blank assistant chunk, printed an empty `--- AI Response ---`, and returned to the
keyboard with the work still pending. Nothing ran, nothing was said, and the user had no way
to tell a provider that answered nothing from a task that finished.

This spec fixes the rule that closes that hole; the implementation is linked below.

## Neither existing rule catches it

The gap is exactly where two rules meet, which is why it went unnoticed:

- The retry for a *missing* answer (`app/turn-runner.js`) fires on `!data || !data.message` —
  the whole response absent. A message that arrived and holds nothing is not that case.
- The approach rule (`docs/agent/approach-gate`) reads `content` only when `tool_calls` are
  present, because a bare tool batch is what asks for tools before saying what they are for.
  A message with no calls at all never reaches it.

So the blank answer is its own case, and it has its own rule rather than a patch to either.

## The policy: `app/empty-reply.js`

Pure values, so the rule is testable without a provider:

- `isEmptyReply(message)` is the whole test. **No tool call, and no prose**: a non-empty
  `tool_calls` array is an answer (the batch is what the turn ran on), and the prose test is
  the one the approach rule already uses (`app/approach-gate.js#isApproachAnnouncement`), so
  "real text" means the same thing in both places. A missing or non-object message reads as
  empty, because a message that cannot be read cannot be an answer either.
- `EMPTY_REPLY_INSTRUCTION` is what the model is told, and it names **both** exits on purpose:
  make the next tool call the work needs, or write the reply that closes the turn. A rule that
  forbade the blank answer without saying what to do instead would be a rule the model can only
  fail.
- `EMPTY_REPLY_NOTICE` is the transient notice the reader sees while the guard re-asks
  (`code: EMPTY_REPLY_CODE`), and `EMPTY_REPLY_EXHAUSTED_NOTICE` is the one announcement made
  when the bound is spent. Both are *news*, not history, so they expire like every other notice
  (`docs/interface/notice-overlay`).
- `needsEmptyReplyReask({ empties, max })` is the **bound**.

## The enforcement: `app/turn-runner.js`

The loop reads the assistant message it just received before it decides the turn is over.

- A **blank** tool-free answer is refused while the turn has budget: the model is asked again
  through a `user` chunk carrying `EMPTY_REPLY_INSTRUCTION`. The instruction is a chunk rather
  than only a notice, because the chunk is what the next call actually sends — that is the
  difference between a rule the model is told about and a rule that changes its next answer.
- A message that **carries prose or a call** is an ordinary answer: prose closes the turn, and
  a tool batch runs as it always did. The guard never touches either.
- The bound is `EMPTY_REPLY_MAX` (`config/constants.js`, default **2**,
  overridable through the `EMPTY_REPLY_MAX` env var), declared on the session as
  `emptyReplyMaxReasks` — the same shape the approach rule uses, and for the same reason: a
  refusal that could repeat forever would let a model that will not answer loop at full
  provider cost with nothing to show for it. After the bound the blank answer is **accepted**,
  the skip is announced **once**, and the turn ends. The turn is never starved.
- **`emptyReplyMaxReasks: 0`** — the default of `ConversationManager` — means **the guard is
  inert**, so every existing wiring and every stub session behaves exactly as it did. `main.js`
  is the one place that turns the rule on.
- A message the user queues **while the turn runs** re-arms the guard along with the approach
  rule: a steer is a new demand, so the model is owed the same room to answer it
  (`app/turn-runner.js#injectQueuedMessage`).

## What this is not

The guard is not a minimum length on a reply. A one-word answer — "yes", "no", "done" — is
prose, and the turn ends on it: this rule refuses **nothing at all**, which is the only state
that unambiguously means the model did not answer. Bounding prose would be a judgement about
what a model is allowed to say, and that is not the defect.

## See also

- Implementation: `app/empty-reply.js`, `app/turn-runner.js`, `app/conversation-manager.js`,
  `config/constants.js`
- The two rules this sits between: `docs/agent/approach-gate`, `app/loop-guard.js`
  (`docs/agent/loop-guard`)
- Proof: `tests/empty-reply.test.js`
