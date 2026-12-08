# Interface — the `/undo` rewind

`/undo` takes the last turn back: it removes the conversation from the user's last
message onwards and puts that message **back in the input box**, so the second attempt
costs an edit rather than a retype. The need is the one every chat has — a typo, an
instruction that was misunderstood, a model that ran off in the wrong direction — and
the only way out before this was to type the whole message again into a conversation
that already carried the bad turn.

## What counts as "the user's last message"

The conversation carries `user` chunks the person never wrote. The host delivers its own
messages as `user` chunks on purpose — the model has to read them as something said to
it — so the approach ask (`app/approach-gate.js#APPROACH_INSTRUCTION`), the empty-reply
re-ask (`app/empty-reply.js#EMPTY_REPLY_INSTRUCTION`), the loop guard's re-ask
(`app/loop-guard.js#LOOP_REASK_INSTRUCTION`), the pulse wrap-up warning
(`utils/task-pulse.js#formatPulseWrapUpMessage`, which opens with `[host]`) and the
`work:on` self-drive's hand-out (`app/work-drive.js#formatWorkPrompt`) all arrive as
`user` chunks.

Rewinding to one of those would put *the host's* words in the box and leave the user's
own message in the conversation — the exact opposite of the command. So
`isHostInstruction()` recognises them and the finder skips them. The test is the
message's **opening**, never a substring: a user who writes "why did you send the
approach instruction?" is not sending one.

A conversation holding nothing but host messages has no target, and `/undo` refuses with
`NOTHING_TO_UNDO` rather than rewinding to the host's own text.

## Where the rewind lands

`findRewindTarget()` scans the window **backwards**, so the *newest* real message wins: a
conversation with several turns rewinds one turn, not all of them. It answers the target
message and the number of chunks to keep — the target's own index — so the message and
everything after it (the assistant chunks, the tool calls and their results of the
abandoned turn) are dropped together.

A leading `system` chunk — a compaction summary — sits *before* the target and is
therefore kept. That is deliberate: the summary stands for a stretch of history that is
not the turn being rewound, and dropping it would lose the only record of it left in the
window.

## The window seam

`ContextWindow#rewind(length)` is the one operation that *takes a turn back*. It trims
`chunks`, `stamps` and `items` to a prefix together, so the three index-aligned arrays
never fall out of step, and it drops the leaving chunks from the **journal** as well —
a rewind means the turn did not happen, and the record must agree.

The journal is trimmed **by identity**, not by index, and that is what makes it safe
around a compaction. The journal and the window hold the *same objects* (`add()` pushes
one object into both), but they are not the same list once a compaction has replaced the
older share with one summary chunk. Dropping the objects that are leaving the window
leaves every journal-only chunk — the ones a compaction already summarised — exactly
where it was.

`length` is clamped, so a target past the end drops nothing and a negative one drops
everything. Nothing else is touched: the tracking pair is the checklist's business, and
the model-call pulse counts calls that were really spent, so a rewind resets neither.

## Who does what

The command moves the **window** and returns the message; the **host** moves the view.
`/undo` returns `{ ok, code: 'UNDONE', prompt, dropped, chunks }`, and
`app/session-loop.js#handleCommand` does the rest from that result, exactly as it does
for a resume:

- the transcript is **replaced** from the chunks that are left (`tui.reload`), so the
  abandoned turn is gone from the screen as well as from the context;
- the meter is repainted from the smaller window;
- the message goes back to the input box through `tui.fillPrompt()`
  (`app/tui-surface.js`), which writes it through the editing seam
  (`app/prompt-keys.js#setValue`) and arms the box, so the caret is live on the text.

A front end without a box — the line CLI — prints the message instead, so the text is
never lost: the user can still copy it and send it again.

## Mid-turn

`/undo` declares no `busy: 'parallel'`, so `app/busy-command.js` **refuses** it while a
turn is in flight. That is the same rule `/new`, `/sessions` and `/compact` follow, and
for the same reason: the running turn is still appending to the very window the rewind
would truncate.

## See also

- Implementation: `app/undo-command.js`, `app/context-window.js#ContextWindow.rewind`,
  `app/commands.js`, `app/session-loop.js`, `app/tui-surface.js#fillPrompt`,
  `app/prompt-keys.js#setValue`
- The window it rewinds: `docs/runtime/conversation-log`, `docs/context/compaction`
- The command registry it joins: `docs/interface/commands`
- The rule that refuses it mid-turn: `docs/interface/busy-commands`
- Proof: `tests/undo-command.test.js`
