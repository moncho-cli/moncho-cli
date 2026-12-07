# Protocol — the board, and the tools that reach it

A board was asked, through the nudelblase endpoint:

```
user:  "what assets are in the nudelblase?"
agent: run_bash  ls -la
       run_bash  find . -iname "*asset*"
```

The agent went looking in the project folder. That is not the agent being confused about its
role — it is the agent **never having been told what it is working on**. The endpoint injected
the prompt as *text* (`app/nudelblase-endpoint.js`), and text is all the model ever got. A
nudelblase is not text: it is an object with `assets` hanging off it, the `requests` it has
made, and its own `state`. None of that was reaching the agent.

## The board travels on disk

The endpoint runs in the **parent** process and the bubble runs in a **child** it spawns
(`app/bubble-runner.js`), so the two cannot share a registry: whatever the agent must know
about the board has to travel through the filesystem. Two files, one per direction, both inside
the session folder so a conversation carries its own board
(`utils/nudelblase-store.js`):

```
agent/sessions/<id>/nudelblase.json      the board as the holder sent it
agent/sessions/<id>/nudelblase-out.json  what the agent produced
```

Neither file is conversation: they are the *board*, and they never enter `context.json`.

## Two tools, offered only to a bubble

The agent reaches the board through two tools (`app/mode-policy.js#NUDELBLASE_TOOLS`):

- **`read_nudelblase`** (`tools/read_nudelblase.js`) — answers the board as the holder last
  sent it: its assets, its requests, its state. This is the deterministic answer to "what is in
  the board", so the agent never has to guess where to look. An empty board says **"none"**
  explicitly; a section simply left out reads as "not told", which is how an agent ends up
  going to look for itself.
  - **`attach_asset`** (`tools/attach_asset.js`) — attaches an asset the agent produced. An asset
    is addressed by `uri` and whoever creates it serves it (`noodles.md` §5), so no bytes are
    copied into the document: the agent publishes the file it wrote and the holder fetches it.

  A project path is **published, not passed through**: the holder cannot read the agent's
  working tree, so a bare `report/chart.svg` is a name nobody can fetch. The tool records where
  the bytes live and hands the board the **route** that serves them (`/asset/<session>/<id>`,
  `noodles.md` §5.1), which the endpoint answers with `GET`. A URL is passed through untouched,
  because the agent is not the one serving it.

Both are offered **only to a bubble** — `main.js` filters by the flag
(`utils/nudelblase-context.js#BUBBLE_ENV`), because a terminal session has no board and a tool
that could only ever answer `NO_SESSION` costs tokens to send for nothing. Both are allowed in
**every mode**, because they touch the board and never the project.

## The exchange

- The endpoint records the board **before** it hands the prompt over, so the bubble reads the
  board as it was on the turn that started — not as it was when the process booted.
- Assets the agent produced are delivered on the poll that follows the turn that made them, and
  **only when no turn is in flight**: an asset is finished work, and handing one over mid-turn
  would deliver a file the agent is still writing.
- The outbox is emptied once delivered. Re-delivering would be harmless — assets merge by `id`
  (`noodles.md` §3.3`) — but it would keep every later poll non-empty and `204` unreachable.

## See also

- The endpoint it serves: `docs/protocol/nudelblase-endpoint`
- The host that spawns the process: `docs/protocol/nudelblase-host`
- What the agent is told about the board: `docs/agent/nudelblase-context`
- Proof: `tests/nudelblase-assets.test.js`
