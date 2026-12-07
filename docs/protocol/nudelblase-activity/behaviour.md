# Protocol — what the agent is doing

`state.phase` answers *whether* an agent is working (`noodles.md` §2). It is one bit, and it is
the same bit whether the agent is thinking, reading a file or running the test suite. A board
showing `working` for four minutes cannot tell a busy agent from a wedged one, and the person
watching has no reason to keep waiting.

The protocol already has somewhere to put the answer: `state.detail` is OPTIONAL prose "a person
can read" (§2). Nothing ever wrote it. This is what fills it in.

## The activity travels on disk

The endpoint runs in the **parent** and the bubble in a **child** it spawns
(`app/bubble-runner.js`), so the only thing they can share is the filesystem. The activity is a
**third sidecar** beside the board and the outbox (`utils/nudelblase-activity.js`):

```
agent/sessions/<id>/nudelblase-activity.json   what the agent is doing now
```

It is not conversation — it never enters `context.json` — and it is **transient**: the record is
removed when the turn ends, so a bubble that stopped working stops claiming it is.

## Two activities

A closed vocabulary (`ACTIVITY_KINDS`), so a UI can map each one to its own affordance:

| Kind | Written when | `detail` reads |
| --- | --- | --- |
| `thinking` | a model call begins (`ConversationManager#beginModelCall`) | `thinking` |
| `tool` | a tool batch is dispatched (`#handleToolCalls`) | `running grep`, `running read_file, grep` |

A batch of five reads reads better as a list than as five separate states, and a long one is cut
— the row is a status, and a status that wraps is not one.

## Reporting it

The endpoint reads the activity **only while a turn is in flight** and passes it as
`state.detail`. Two consequences:

- **`detail` is only meaningful while working.** An idle agent has nothing to report, and a
  stale line would describe work that already ended — so `stateFromSession()` drops it outside
  `working`.
- **A change of activity is a change of state.** `stateChanged` already compares `detail`
  (`app/nudelblase-endpoint.js`), so a bubble that moves from `thinking` to `running grep`
  reports it on the next poll rather than waiting for the phase to move.

The phase vocabulary is untouched: this is `working` with a better `detail`, not a new phase, so
an older holder that ignores `detail` sees exactly what it saw before.

`state.since` is filled from the same record: it is the moment the **current activity** began, so a
holder can show "running grep for 12s" without keeping the clock itself.

## See also

- The state it fills in: `noodles.md` §2
- The board beside it: `docs/protocol/nudelblase-assets`
- Proof: `tests/nudelblase-activity.test.js`
