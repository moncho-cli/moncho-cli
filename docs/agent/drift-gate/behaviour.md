# Agent — the drift gate

The model-call pulse has two limits (`docs/context/call-pulse`). The first, `PULSE_LIMIT`
(30), is the **wrap-up** limit: crossing it raises a notice telling the model it is taking
too long and to finish the item in flight. The second, `PULSE_FAIL_LIMIT` (45), is the
**failure** limit, and it is where the host stops asking. This spec fixes what the host does
at that second crossing: it abandons the item, writes a post-mortem and moves on, without
waiting for the model to comply. The implementation is `app/drift-gate.js`.

## Why there are two limits at all

One limit is a suggestion. A limit the model never *feels* is text the model can be talked
back out of: it reads the notice, decides it is nearly done, and spends another twenty calls.
The failure limit is the answer — a **deterministic host action** that does not depend on the
model choosing to stop, which is what makes the wrap-up notice at 30 mean something. An item
is only taken away after the model was told, at 30, to wrap it up.

## What the gate does, in order

`runDriftGate()` performs four things, and each is load-bearing:

1. **The item in flight is abandoned, not completed.** Its `task.md` line becomes
   `- [x] <text> — FAILED (abandoned) at model call N of M`. It is marked `[x]` so the
   checklist *closes* it and the work drive moves on — an item left open would be handed to
   the model again forever, which is the loop the failure limit exists to break. The
   annotation is appended rather than replacing the text (`failedItemText`) because a human
   reading the checklist has to be able to tell *what* was abandoned; selection by substring
   still finds it.
2. **The plan is closed as failed.** Its `status:` line becomes `failed` (a canonical state,
   `utils/tracking-format.js#STATUS_STATES`), its steps are kept, and its notes gain the
   pointer to the post-mortem. The next item's plan is written by that item's own
   `update_task` call, so this document stays on disk as the record of what was tried instead
   of being silently overwritten here.
3. **A post-mortem is written**, one numbered file per abandonment
   (`post-mortem-1.md`, `post-mortem-2.md`, …) in the session folder. This is the durable
   half: the item annotation and the plan status sit on files the next item's work will
   rewrite, so the failure survives only if it is also written down somewhere that is not.
   `formatPostMortem()` is pure — every field is passed in and the stamp is injected — so its
   exact bytes are an assertion rather than a moving target.
4. **The checklist advances** to the next pending item (or its `status:` becomes `failed`
   when nothing is left), which is what "continue with the next item" means on the file the
   drive reads.

The order matters: the checklist is advanced **first**, because it is what the drive reads to
decide the next prompt, so it moves before anything that could throw. The post-mortem is
written **last**, so its presence means both files really moved.

## It is off one counter, not a second one

Nothing here counts calls. The crossing is the pulse's own report — `createTaskPulse().tick()`
answers `failedCrossing: true` on the first call *past* `PULSE_FAIL_LIMIT`, once per stretch
of work — and `app/conversation-manager.js#ConversationManager.beginModelCall` runs the gate
on that answer. Past the failure limit the count means nothing to the model (`formatPulseText`
is paused, `docs/context/call-pulse`), so the two limits share one counter rather than
growing a second.

## The turn ends there

The gate fires **inside `beginModelCall`**, i.e. at the moment a call is about to be sent.
`app/turn-runner.js#runTurn` reads the report the manager left on `driftReport` and ends the
turn with `{ ended: 'abandoned' }` **without sending that call** — spending another turn on an
item the checklist no longer holds is exactly the waste the limit exists to avoid. The item
was already abandoned and the checklist already advanced, so the work lock hands the next item
to the following turn.

## The count follows the work, so abandonment resets it

Abandoning an item *is* finishing the stretch of work the budget paid for, so the manager
resets the pulse with reason `drift-abandoned` (`PULSE_RESET_REASONS`). Without that reset the
next item would be born already past both limits — and the gate would fire again on its first
call — which would turn one runaway item into a session that abandons every item in turn.

## Forgiving when there is nothing to abandon

The gate fired because the budget ran out, so a host that is separately unable to act must not
crash. Every refusal is a **reason**, never a throw:

- `no-session` — no conversation owns a tracking pair;
- `no-checklist` — the session has no `task.md` and no record to fall back on;
- `no-item` — every item is already done, so there is nothing in flight to take away.

A read that falls back to the session record (`utils/tracking-store.js`) is deliberate: a
conversation whose folder was cleaned still abandons the item its record names, rather than
reporting an empty checklist.

## What the user sees

A `[Tracking]` row, worded so it can never be mistaken for a completion
(`app/tracking-notice.js`), plus the transient failure notice explaining what the host did
(`formatPulseFailNotice`, `app/notice-overlay.js`). Both are presentation only — neither is a
chunk, so neither reaches the model's context — and with no front end registered the report is
a no-op.

## See also

- The pulse and its two limits: `docs/context/call-pulse`
- The tracking protocol the gate writes through: `docs/agent/task-tracking`
- The work lock that hands over the next item: `docs/interface/modes`
- Implementation: `app/drift-gate.js`, `app/conversation-manager.js`,
  `app/turn-runner.js`, `app/tracking-notice.js`, `utils/tracking-format.js`,
  `utils/task-pulse.js`, `utils/tracking-store.js`, `config/constants.js`
- Proof: `tests/drift-gate.test.js`, `tests/call-pulse.test.js`,
  `tests/tracking-format.test.js`
