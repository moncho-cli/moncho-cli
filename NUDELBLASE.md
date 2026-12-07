# Nudelblase — a quick guide

**nudelblase** (noodle + bubble) is a small protocol for handing a unit of work to an
agent and getting it back changed. A *nudelblase* is one node on a board: a conversation,
the assets hanging off it, the requests the agent makes, the agent's own state, and the
configuration that reaches the agent.

This is the friendly version. The normative specification is [`noodles.md`](noodles.md);
where the two disagree, `noodles.md` wins.

## The idea in one picture

There are two peers, and only two:

| Peer | Who it is | What it does |
| --- | --- | --- |
| **holder** | a board, a web UI, a CLI, a script | Owns the node, polls the agent, merges replies, draws the node, serves its own assets. |
| **agent** | a coding agent, a service, a function | Exposes an endpoint, reads what it is handed, answers with a patch. |

The **holder always initiates**. That one decision is what makes an agent easy to write: it
needs no outbound connection, no discovery and no address to resolve — it is handed
everything it needs in the request, and it may keep no state at all.

```
holder  ──── POST  whole nudelblase ────▶  agent
holder  ◀─── 200  partial reply     ────  agent
        ◀─── 204  no change         ────
```

## The object

A nudelblase is a **JSON Canvas `group` node** — the geometry is borrowed from JSON Canvas
1.0, not invented here — extended with its protocol members:

```jsonc
{
  "id": "nud_3f9a1c",           // identity: every merge keys on it
  "version": "1.0.0",           // the PROTOCOL version, not an app's
  "type": "group",              // JSON Canvas
  "x": -120, "y": 480, "width": 320, "height": 220, "label": "Chart room",

  "conversation": { "messages": [ /* what was said */ ] },
  "assets": [ /* things hanging off it */ ],
  "requests": [ /* what the agent needs from the holder */ ],
  "state": { "phase": "idle" },                        // the agent's own report
  "config": { "agentUri": "https://agent.example/nudelblase", "pollMs": 3000 }
}
```

- **`conversation.messages`** is an ordered array, and array position is the only ordering
  that counts. Every message carries `id`, `role` (`user` \| `agent` \| `system`) and
  `text`. A peer with a richer vocabulary (tool calls, thinking) maps it onto those three
  before sending.
- **`config`** is split, and the split matters. *Protocol* keys — `agentUri`, `pollMs`,
  `autoPoll`, `branchOf` — every peer must honour. *View* keys — `radius`, `layout`,
  `collapsed`, … — belong only to the view that wrote them, and a peer must never fail a
  document for one it does not know.
- **`state`** is the **agent's**, and only the agent's. `phase` is one of `idle`,
  `working`, `error`, `unknown`. The holder never writes it: "the agent said idle" and "we
  could not reach the agent" are different facts, and only the first belongs in the object.
- **`assets`** are addressed by `uri`, and **whoever creates an asset serves it**. Handing
  over a picture costs a URI, not a payload — no bytes are copied into the document.
- **`requests`** are how the agent asks the holder for something out of band: `fetch` a URI,
  or `branch` the node. Each carries a `state` (`requested`, `fulfilled`, `refused`,
  `unreachable`).

## The exchange

The holder POSTs the whole object to `config.agentUri` (`Content-Type: application/json`)
and receives a **partial** object back — a *patch* — which it merges.

- **`200`** with a patch, or **`204`** when the agent has nothing to add.
- **Merging is idempotent**: the same reply applied twice must change nothing. This is not
  a nicety — the holder *polls*, so a repeated reply is the ordinary case.

| Member | Merge rule |
| --- | --- |
| `conversation.messages` | Appended by `id`; a message whose `id` is already present is a repeat and is ignored. |
| `assets`, `requests` | Keyed by `id`: an existing `id` is replaced, a new one appended. |
| `state` | Replaced wholesale — a phase is a fact about *now*. |
| `config` | Merged key by key, protocol keys only. |

**The agent never touches identity or geometry.** A reply must not set `version`, `type`,
`x`, `y`, `width`, `height`, `color` or `label`; a holder ignores them if it does. An agent
that wants a node renamed or moved must *ask* (a request), not do it.

**How the agent knows what it already said.** It is handed the whole object every poll, so
it inspects what the holder already has, sees its own previous reply merged there, and
answers `204`. The holder is the memory; the agent is a pure function of the request.

A board with many bubbles need not make many requests: the body may be an **array** of
nudelblases (up to 256), answered by an array of the same length and order, each entry a
patch or a `204` marker.

## Branching

A bubble that outgrows its task is branched: the holder creates a **new** nudelblase with
its own `id`, its own position and **its own context**. The child carries
`config.branchOf` naming its parent, so a node travelling alone still knows where it came
from — but it does **not** copy the parent's messages. A branch is a fresh context, not a
continuation. Only the holder creates a branch; an agent can only ask for one.

## Trying it: moncho as an agent

moncho can be the **agent** side. Its endpoint is a polling view over a stored session:
POST a nudelblase and it answers with the messages the holder is missing; a user message
the session has not seen is injected as a prompt. The endpoint never touches the model
path — it reads the session and hands a prompt to the front end.

It is **off by default** (a POST becomes a prompt to an agent that runs commands and writes
files, so a session that never asked for one never opens a socket). Turn it on with:

```sh
MONCHO_NUDELBLASE_PORT="8090"          # set the port to turn it on
MONCHO_NUDELBLASE_HOST="0.0.0.0"       # loopback by default; bind 0.0.0.0 to reach it from outside
MONCHO_NUDELBLASE_TOKEN="REPLACE-ME"   # set this once the endpoint is reachable
```

Then a health check and a first poll:

```sh
curl -s http://127.0.0.1:8090/health
# {"ok":true,"protocol":"nudelblase"}

curl -s -X POST http://127.0.0.1:8090/ \
  -H 'Content-Type: application/json' \
  -H 'X-Nudelblase-Session: board-7-nud_3f9a1c' \
  -d '{
    "id": "nud_3f9a1c",
    "version": "1.0.0",
    "type": "group",
    "conversation": { "messages": [
      { "id": "m1", "role": "user", "text": "list the files in this repo" }
    ] },
    "config": { "agentUri": "http://127.0.0.1:8090/" }
  }'
# 200 {"id":"nud_3f9a1c","state":{"phase":"working"}}
```

Poll again with the same body and the reply carries the agent's messages. Two details worth
knowing:

- the `X-Nudelblase-Session` header wins over the node's `id`, which is the fallback.
  The value names a conversation on disk, so it must be a plain name: moncho refuses one
  carrying `/`, `\` or `..` rather than silently rewriting it into a different conversation
  (the specification's own example, `board-7/nud_3f9a1c`, is refused for that reason);
- a node naming a conversation this process does not hold is run as its own process, so a
  board can hold many bubbles without breaking "one process, one conversation".

## Where to go deeper

- [`noodles.md`](noodles.md) — the normative specification. §13 is a worked exchange, §14 a
  conformance checklist you can verify an implementation against.
- [`docs/protocol/nudelblase-object`](docs/protocol/nudelblase-object/behaviour.md) — the
  object's behavioural contract.
- [`docs/protocol/nudelblase-endpoint`](docs/protocol/nudelblase-endpoint/behaviour.md) —
  moncho as a protocol agent.
- [`docs/protocol/nudelblase-host`](docs/protocol/nudelblase-host/behaviour.md) — the
  endpoint bound to a live session.
- [`tests/nudelblase-protocol.test.js`](tests/nudelblase-protocol.test.js) — the proof.
