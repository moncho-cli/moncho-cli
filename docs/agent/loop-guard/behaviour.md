# Agent — loop guard

In work mode the checklist *is* the plan, and a turn that stops with items pending is a turn that stopped early. The guard is the deterministic rule that closes that gap: while `work:on` and `task.md` still has unchecked items, the session does **not** hand control back to the user unless the model says it needs them. This spec fixes the decision, the way the model states a need, and the bound; the implementation is linked below.

## The loop is the default, not the model's choice

Leaving the loop early is the failure being guarded against, and it is a *deterministic* rule rather than something the model is asked to remember — exactly like the approach rule (`docs/agent/approach-gate`), which is the shape this follows.

- `needsReask()` (`app/loop-guard.js`) is the whole decision, and it is pure: a work flag, the parsed checklist, the reply that ended the turn, and the re-ask counters in; a boolean out.
- The guard is **inert unless `work:on`** is engaged. An ordinary conversation with a `task.md` someone is merely keeping notes in is never policed, so the guard cannot turn a chat into a loop.
- A checklist that **does not exist** (`items === null`) enforces nothing — there is nothing to walk — and neither does a **finished** one. The guard fires only on the one state that means work left undone: the lock on, and at least one item open.
- The reply is read from the conversation itself (`lastReplyText()`, `app/session-loop.js`), because the reply is an ordinary assistant chunk. The guard therefore needs no extra plumbing and reads the same record the model can see.

## The marker is the only way to ask for the user

A reply that merely *stops* is not a request for help, and treating it as one would defeat the guard entirely — a model that simply does not answer the question would escape it.

- The model states a need with `NEEDS_USER_MARKER` (`[NEEDS_USER]`), matched literally and case-insensitively. Nothing else counts.
- The marker is **stated in the re-ask prompt** (`LOOP_REASK_INSTRUCTION`), so the way to answer is in front of the model at the moment it is asked — a rule with no visible exit is a rule the model can only fail.
- A reply carrying the marker is respected: the session returns to the user. A real question is never suppressed, which is the property that makes the guard safe to leave on.

## The re-ask is bounded, and progress resets the bound

- A refusal that could repeat forever would let a stubborn model loop at full provider cost, so the guard re-asks at most `LOOP_REASK_MAX` times (`config/constants.js`, default 2, overridable through the `LOOP_REASK_MAX` env var). After that it announces `LOOP_REASK_EXHAUSTED_NOTICE` once and returns to the keyboard, leaving the lock engaged.
- The bound is **per set of pending items**: the counter resets whenever the signature of the open items changes, so real progress earns a fresh budget instead of one budget shared across the whole run. A model that completes an item and moves on is never cut off by a bound it already spent on earlier work.
- The re-ask rides the **same seam as every other prompt** (`nextPrompt()`, `app/message-queue.js`), so the queue still wins: a message the user types while the guard is deciding steers the turn instead of the re-ask. The guard changes *whether* the session goes quiet, never who gets to speak first.
- The re-ask prompt names the items still open (`formatReaskPrompt()`), so the model is told what it left unfinished rather than asked to guess.
