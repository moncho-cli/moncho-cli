# The nudelblase protocol

**Version:** `0.1.0`
**Status:** pre-1.0. Normative for the exchange it describes; while the major is `0`, a minor
bump may break a peer (§10).
**Audience:** anyone implementing a **peer** — an agent that answers, or a holder that
owns the board and draws it.

**nudelblase** (noodle + bubble) is a protocol for handing a small unit of work to an
agent and getting it back changed. A *nudelblase* is one positioned node holding a
conversation, the assets hanging off it, and the configuration that reaches its agent.

Two peers exchange it:

| Peer | What it is | What it does |
| --- | --- | --- |
| **holder** | The peer that owns the node — a board, a web UI, a CLI, a script. | Holds the nudelblase, polls the agent, merges replies, draws the node, serves its own assets. |
| **agent** | The peer that does the work — a coding agent, a service, a function. | Exposes an endpoint, reads what it is handed, answers with a patch. |

The key words **MUST**, **MUST NOT**, **REQUIRED**, **SHALL**, **SHALL NOT**,
**SHOULD**, **SHOULD NOT**, **RECOMMENDED**, **MAY** and **OPTIONAL** in this document
are to be interpreted as described in RFC 2119.

This document is the normative source. Where this document and any implementation
disagree, this document wins and the implementation has a bug. §14 is a checklist that
verifies an implementation without reading the whole document.
**Reading paths.** To write an **agent**, read §1–§6 and §8–§14. To write a **holder**, read
§1–§14. §7 concerns the holder only, since only a holder creates a branch; an agent author
needs it only to know what a branch is.

---

## 1. The object

A nudelblase is a **JSON Canvas `group` node** extended with four protocol members:
`conversation`, `assets`, `state` and `config`. It carries its own `id` and `version`.

```jsonc
{
  "id": "nud_3f9a1c",
  "version": "0.1.0",           // the PROTOCOL version — see §10

  "type": "group",              // JSON Canvas — see §1.1
  "x": -120, "y": 480,          // JSON Canvas
  "width": 320, "height": 220,  // JSON Canvas
  "color": "#6f8cff",           // JSON Canvas
  "label": "Chart room",        // JSON Canvas

  "conversation": {             // the centre: what was said — §1.3
    "messages": [
      { "id": "m1", "role": "user",  "text": "chart the revenue", "createdAt": "…" },
      { "id": "m2", "role": "agent", "text": "working on it",     "createdAt": "…" }
    ]
  },

  "assets": [                   // things hanging around the centre — §5
    { "id": "a1", "kind": "image", "uri": "https://board.example/content/a1",
      "label": "chart.svg", "source": "agent", "createdAt": "…" }
  ],

  "query": [                 // what the agent needs from the holder — §6
    { "id": "r1", "kind": "fetch", "uri": "https://example.com/spec.pdf",
      "why": "the parser spec", "state": "requested" }
  ],

  "state": { "phase": "idle", "since": "…" },   // §2

  "config": {                   // how it reaches its agent, and how a view draws it — §1.2
    "agentUri": "https://agent.example/nudelblase",  // protocol
    "pollMs": 3000,                                  // protocol
    "autoPoll": true                                 // protocol
  }
}
```

### 1.1 The geometry is JSON Canvas's, not ours

The node's geometry and colour — `type`, `x`, `y`, `width`, `height`, `color`, with
z-order by array position — are **adopted from JSON Canvas 1.0**, not invented here.
JSON Canvas already defines a positioned node on an infinite plane, it is MIT-licensed
and it is small, so a second spelling of the same fields would buy no interoperability
and cost every reader a translation.

What JSON Canvas does **not** define is what this protocol exists for: it has no
document version, no exchange, no patch or merge semantics, and no notion of an actor,
and its `file` node is a path inside a local vault. So the *object* is borrowed and the
*exchange* is ours. A nudelblase is a JSON Canvas `group` — the container type.

A nudelblase is **one node**. It travels alone. It is not a canvas document: the `edges`
that connect one nudelblase to another live in the *canvas* that holds them, and a node
travelling alone cannot carry them. §7 says what a node therefore has to carry itself.

### 1.2 `config` is split, and the split is normative

`config` carries two kinds of key, and they are governed differently:

| | Keys | Who must honour it |
| --- | --- | --- |
| **protocol** | `agentUri`, `pollMs`, `autoPoll`, `branchOf` | Every implementation. These are what make an agent work at all. |
| **view** | `radius`, `layout`, `collapsed`, `locked`, `opacity`, `tint`, … | Only the view that wrote them. A different view MAY ignore or replace them. |

A peer MUST honour every protocol key. A peer MUST NOT fail a document for a view key it
does not recognise — a view key is a hint to the view that wrote it and nothing more.

Position (`x`, `y`) is **protocol**, not view: a nudelblase is a *positioned* node, so
where it sits is part of what it is.

| Protocol key | Type | Meaning |
| --- | --- | --- |
| `agentUri` | string (absolute URI) | Where the holder POSTs this nudelblase. REQUIRED. |
| `pollMs` | integer ≥ 250 | How often the holder SHOULD poll, in milliseconds. |
| `autoPoll` | boolean | Whether the holder polls without being asked. |
| `branchOf` | string (nudelblase id) | The parent this node was branched from. §7. |

### 1.3 The conversation

`conversation.messages` is an **ordered array**, and array position is the only ordering
that counts.

| Member | Type | Requirement |
| --- | --- | --- |
| `id` | string | REQUIRED. Unique within the nudelblase, never reused. |
| `role` | `user` \| `agent` \| `system` | REQUIRED. |
| `text` | string | REQUIRED. MAY be empty only in a `system` message. |
| `createdAt` | string (ISO 8601) | OPTIONAL. Informational — see below. |
| `meta` | object | OPTIONAL, reserved. Carries a peer's richer internal shape. |

- A peer with a richer internal vocabulary (a tool call, a thinking block, a result)
  MUST map it onto the three roles before sending, and MAY carry the original in `meta`.
- `id` is the identity that makes merging idempotent (§4.3). A peer MUST NOT reuse one.
- `createdAt` is **informational**. A peer MUST NOT use it to order messages, because two
  peers stamp from two clocks. A peer that cannot stamp a message MAY omit `createdAt`;
  the holder SHOULD stamp it on merge.

---

## 2. State

`state` is how a board of a hundred bubbles knows which ones are working. It is
**agent-owned**: the agent writes it, the holder MUST NOT.

```jsonc
{ "phase": "working", "since": "2026-12-06T16:40:00Z", "detail": "running the parser tests" }
```

| Member | Type | Requirement |
| --- | --- | --- |
| `phase` | `idle` \| `working` \| `error` \| `unknown` | REQUIRED when `state` is present. |
| `since` | string (ISO 8601) | OPTIONAL. When the current phase began. An agent reporting `working` SHOULD carry it. |
| `detail` | string | OPTIONAL. Prose a person can read. |

| Phase | Meaning |
| --- | --- |
| `idle` | The agent has nothing to do and is waiting for the next message. |
| `working` | The agent is mid-turn and will answer with a patch when it lands. |
| `error` | The last turn failed. `detail` SHOULD say why. |
| `unknown` | The agent has not reported a phase yet. |

- An agent MUST report `working` when it accepts a request it will not answer within the
  request, and MUST report `idle` when it has nothing outstanding.
- An agent MUST NOT report `idle` while it holds work it has not yet delivered.
- **The holder's own observations never enter the document.** When a holder cannot reach
  an agent, it MUST render that fact locally and MUST NOT write it into `state` — the
  document is handed to the agent on the next poll, and the agent would then be told the
  holder's opinion of it. "Agent said idle" and "we could not reach the agent" are
  different facts, and only the first belongs in the object.
- **Staleness is the holder's to render, and only locally.** `working` is a claim about
  *now*, and a holder has no way to tell a long turn from a dead peer: an agent that
  stopped answering leaves `working` in the document for as long as the holder keeps
  polling. A holder that has seen no reply beyond `state.phase: working` for longer than
  it considers reasonable SHOULD render that locally — a stalled bubble beside a working
  one — and MUST NOT write it into the object, for the reason above. `since` is what makes
  that measurable, which is why an agent reporting `working` SHOULD carry it.

---

## 3. The exchange channel — pull, not push

The **holder** POSTs the whole nudelblase to its `config.agentUri` and receives a
**partial** nudelblase back, which it merges.

```
holder  ──── POST  whole nudelblase ────▶  agent
holder  ◀─── 200  partial reply     ────  agent
        ◀─── 204  no change         ────
```

The holder always initiates. That one decision is what makes an agent trivial to write:
it needs **no outbound connection** to the holder, no discovery, and no address it has
to resolve — and it may keep no state about any board, because it is handed everything
it needs in the request.

Two clarifications:

- The agent **does** expose an inbound endpoint. `agentUri` *is* one. What the holder
  initiating buys is that the agent never has to *find* the holder.
- **CORS is required when the holder is a browser.** A web UI POSTs cross-origin, so an
  agent serving a browser holder MUST answer with `Access-Control-Allow-Origin` and MUST
  handle the preflight `OPTIONS`. Only a holder that runs server-side escapes this. An
  agent that serves both SHOULD send permissive CORS headers and rely on §9 for its
  actual access control.

### 3.1 The request

- Method `POST`, `Content-Type: application/json`.
- The body MUST be a whole nudelblase, or an **array** of them (§3.4).
- The holder MAY send `X-Nudelblase-Session` (§8) when the agent is stateful.
- The holder MAY send `Authorization` (§9).

### 3.2 The reply

A reply is a **patch**: a partial nudelblase carrying only what changed.

```jsonc
{
  "id": "nud_3f9a1c",                          // MUST match the request
  "conversation": { "messages": [ /* new messages, appended */ ] },
  "assets": [ /* new or changed assets */ ],
  "query": [ /* what the agent needs from the holder — §6 */ ],
  "state": { "phase": "working" },
  "config": { /* a config patch */ }
}
```

Every member is OPTIONAL. A reply carrying nothing MUST be answered `204 No Content`
instead, so an agent with nothing to say need not invent a patch.

**Reserved members.** The holder owns identity and geometry. An agent MUST NOT set `id`,
`version`, `type`, `x`, `y`, `width`, `height`, `color` or `label` in a reply, and a
holder MUST ignore them if it does. An agent that wants a nudelblase renamed or moved
MUST ask (§6) rather than do it.

### 3.3 Merging, and why idempotence is required

Merging is the holder's job, and it MUST be **idempotent**: an agent MAY answer with the
same reply on consecutive polls, and applying it twice MUST change nothing.

| Member | Merge rule |
| --- | --- |
| `conversation.messages` | Appended by `id`. A message whose `id` is present is a repeat and MUST be ignored. |
| `assets` | Keyed by `id`. An existing `id` is replaced; a new `id` is appended. |
| `query` | Keyed by `id`, on the same rule as assets. |
| `state` | Replaced wholesale. |
| `config` | Merged key by key, protocol keys only. |

**How an agent knows what it already said.** The agent is handed the whole object every
poll, so it decides by *inspecting what the holder already has*: it reads the incoming
`conversation.messages`, sees its own previous reply already merged there, and answers
`204`. That is the mechanism that lets a stateless agent do progressive work — the
holder is the memory, and the agent is a pure function of the request. An agent that
keeps its own state MUST still honour this rule, because the holder may be a different
holder than the one it last spoke to.

### 3.4 Batch polling

A board with a hundred bubbles SHOULD NOT make a hundred requests. The body MAY be an
**array** of nudelblases, and the reply MUST then be an array of the same length, in the
same order, each entry being either a patch or a `204` marker:

```jsonc
// request
[ { "id": "nud_a", … }, { "id": "nud_b", … } ]

// reply
[
  { "id": "nud_a", "state": { "phase": "working" } },
  { "id": "nud_b", "status": 204 }
]
```

- A batch reply MUST NOT be a bare `204`: the holder has to know which bubble each answer
  belongs to.
- An agent that does not implement batching MUST answer a batch request with
  `501 Not Implemented` rather than treating the array as one malformed object.
- A batch request MUST NOT exceed 256 entries; an agent MAY answer `413 Payload Too
  Large` above that.

---

## 4. The HTTP binding

This section is normative for every peer that speaks HTTP. A peer MAY speak the same
protocol over another transport, but then it MUST document its binding and MUST preserve
every rule in §3.

### 4.1 Media type

- The request and reply media type is `application/json`.
- A peer SHOULD use UTF-8 and MUST NOT send a byte-order mark.
- A peer MUST NOT require a custom media type; `application/json` is the contract.

### 4.2 Status codes

| Code | Meaning | When |
| --- | --- | --- |
| `200` | A patch follows. | The agent has something to say. |
| `204` | Nothing to add. | The agent has nothing to say. MUST carry no body. |
| `400` | Malformed request. | The body is not a nudelblase, or a REQUIRED member is missing. |
| `401` | Not authenticated. | §9. |
| `403` | Authenticated, not allowed. | §9. A peer MUST NOT conflate this with `401`. |
| `404` | No such nudelblase. | The agent does not serve this `id`. |
| `409` | Conflict. | The agent cannot accept the request in its current state (a turn already running). |
| `413` | Payload too large. | §3.4, or an asset over the agent's limit. |
| `415` | Unsupported media type. | The body is not `application/json`. |
| `429` | Too many requests. | §12. SHOULD carry `Retry-After`. |
| `500` | The agent failed. | The agent SHOULD report `state.phase: "error"` on the next poll. |
| `501` | Not implemented. | §3.4 batching, or an optional feature the agent does not support. |
| `503` | Unavailable. | The agent is up but cannot serve now. |

- An agent MUST NOT answer `200` with an empty body; `204` is the empty answer.
- An error response SHOULD carry a JSON body `{ "error": { "code": "…", "message": "…" } }`
  where `code` is a stable token and `message` is prose a person can read.

### 4.3 Headers

| Header | Direction | Requirement |
| --- | --- | --- |
| `Content-Type` | both | `application/json`. REQUIRED. |
| `X-Nudelblase-Session` | request | OPTIONAL. §8. |
| `Authorization` | request | OPTIONAL. §9. |
| `Access-Control-Allow-Origin` | reply | REQUIRED when the holder is a browser. §3. |
| `Retry-After` | reply | SHOULD accompany `429` and `503`. |
| `X-Nudelblase-Version` | reply | SHOULD name the protocol version the agent implements. |

### 4.4 Preflight

An agent that serves a browser holder MUST answer `OPTIONS` on its `agentUri` with
`204` and at least:

```
Access-Control-Allow-Origin: <the holder's origin, or *>
Access-Control-Allow-Methods: POST, OPTIONS
Access-Control-Allow-Headers: Content-Type, Authorization, X-Nudelblase-Session
```

---

## 5. The asset channel — assets are URIs

An asset is addressed by `uri`, and **whoever creates an asset is responsible for
serving it**. The protocol never requires bytes to be copied into the document, so
handing over a picture costs a URI, not a payload.

A `uri` names bytes by **one of four routes** (§5.1), and which one is in use is visible
from the scheme alone:

| Route | `uri` | Bytes live | Serving peer needed |
| --- | --- | --- | --- |
| remote | `https://…` | at the peer's origin | yes |
| relative | `content/a1` | at the `source` peer's origin | yes |
| inline | `data:…;base64,…` | **in the document** | no |
| digest | `sha256:…` | at the peer's origin, cached by the reader | yes |

The first three are the ordinary cases. The fourth is §5.3: a peer that would otherwise
inline its bytes publishes them at a byte route and names them by digest instead.

```jsonc
{
  "id": "a1",
  "kind": "image",            // protocol: what it is
  "uri": "https://board.example/content/a1",   // protocol: where to get it
  "label": "chart.svg",       // protocol: what to call it
  "source": "agent",          // protocol: who created it — "agent" | "holder"
  "createdAt": "…",           // protocol
  "bytes": 284113,            // protocol, optional: size, so a view can warn before fetching
  "sha256": "…",              // protocol, optional: integrity
  "view": { "angle": 0, "distance": 210, "width": 240, "height": 160 }  // view
}
```

| Member | Type | Requirement |
| --- | --- | --- |
| `id` | string | REQUIRED. Unique within the nudelblase. |
| `uri` | string | REQUIRED. Where to fetch it. §5.1 names the routes. |
| `kind` | string | REQUIRED. A media type or a short lowercase token. |
| `source` | `agent` \| `holder` | REQUIRED. Who created it. |
| `label` | string | OPTIONAL. What to call it. |
| `createdAt` | string (ISO 8601) | OPTIONAL. |
| `bytes` | integer | OPTIONAL. Size. |
| `sha256` | string (hex) | OPTIONAL. Integrity. A `sha256:` `uri` (§5.3) makes it the address. |
| `view` | object | OPTIONAL. Presentation only — see §1.2. |

- `kind` SHOULD be a media type (`image/svg+xml`, `application/pdf`) or a short lowercase
  token (`image`, `pdf`, `video`, `text`, `repo`). A peer MUST NOT refuse an asset for an
  unrecognised `kind`.
- **A consumer resolves the URI as given.** A relative URI is resolved against the
  serving peer's origin — the peer named by `source`, not the peer doing the reading.
  The **origin** is the scheme, host and port of the serving peer's endpoint, with any
  path stripped: for an agent at `https://agent.example/nudelblase` it is
  `https://agent.example`. A relative URI MUST begin with `/`, so it is resolved from
  the origin and never appended to the endpoint's own path.
- **`blob:` URIs are not valid assets.** They are scoped to the document that created
  them, so no other peer can fetch one. A peer that holds local bytes MUST publish them
  at a real URI.
- **`localhost` is a trap and SHOULD NOT be used.** It resolves to the *reader's* host,
  which is rarely the serving peer's — an agent in a container is not reachable at the
  reader's `localhost`. A peer that must publish locally SHOULD publish on an address its
  readers can actually resolve.
- An asset that cannot be fetched MUST be reported **unreachable**, never rendered as if
  present — a reader cannot tell a broken asset from an empty one otherwise.

### 5.1 The byte route, in both directions

An asset's `uri` is a promise: the peer named by `source` will serve those bytes. The
protocol therefore fixes the shape of the route that keeps the promise, in **both
directions**, because a board and an agent each serve what the other cannot reach.

**The agent's asset route.** An agent that creates an asset publishes it at a URI under its
own origin, and `GET /asset/:id` is the shape this document assumes. A `GET` on that URI
returns the bytes with a `Content-Type` matching the asset's `kind`. The agent MAY require the
credential of §9.

- An agent SHOULD publish the **root-relative** form — `uri: "/asset/a1"` — rather than an
  absolute URL. An agent behind a proxy, in a container or on a dynamic port does not know its
own public origin; the peer polling it already knows it from `config.agentUri`, and resolves
  the path against that. An absolute URL is still valid when the agent does know its origin.
- **A project-relative path is not an asset URI.** `uri: "report/chart.svg"` names a file in
  the agent's own working tree, which no reader can fetch — it is not under the agent's origin
  and the agent serves no route for it. An agent that produced a file MUST publish it at its
  asset route and name that route.

**The holder's content route.** Symmetric: a holder that creates an asset publishes it at a
URI under *its* own origin. A board serving `/api/content/:id` is the shape this document
assumes.

A peer MUST NOT publish an asset at a URI it does not serve, and MUST NOT publish a `blob:`
URI (§5). An agent that creates no assets needs no asset route at all.

### 5.2 Reading bytes when a credential is required

An `<img src>` cannot send an `Authorization` header, so a byte route that requires §9's
credential is unreachable from a browser view — which is the holder a board usually is.

- A byte route MAY accept the credential as a query parameter: `?token=<value>`.
- A peer that accepts a query credential SHOULD mint a **short-lived, single-asset** value
  rather than the long-lived token, because a URL reaches server logs, browser history and
  `Referer` headers. **The long-lived token MUST NOT be placed in a URL.**
- A byte route MAY be unauthenticated when the asset `id` is unguessable, but a peer that
  does so MUST NOT treat that `id` as a credential for anything else.
- A `401` on a byte route carries no body beyond the error object of §4.2, and a view MUST
  report the asset **unreachable** rather than rendering it as present.

### 5.3 Digest-addressed assets — masking inline bytes

An inline `data:` URI is the one route that needs no serving peer, and that is exactly its
cost: the bytes are in the document, and the document is POSTed in full on **every poll**
(§3). A 1 MB asset on a 3 s poll is ~1 MB re-sent every 3 s. Idempotence keeps that
*correct* — assets merge by `id` — but it does not keep it cheap.

A peer MAY therefore **mask** inline bytes: publish them at a byte route (§5.1) and name
them by digest instead.

```jsonc
// before — the bytes travel in the document, on every poll
{ "id": "a1", "kind": "application/json",
  "uri": "data:application/json;base64,…", "source": "agent" }

// after — the digest travels; the bytes are fetched once
{ "id": "a1", "kind": "application/json",
  "uri": "sha256:9f2c…", "sha256": "9f2c…", "bytes": 17, "source": "agent" }
```

- A `sha256:` URI MUST carry the digest of the bytes it names, lowercase hex, and MUST have
  a matching `sha256` member when that member is present. A peer that cannot verify the
  digest MUST report the asset **unreachable** (§5), never render it as present.
- A masked asset MUST be published at a byte route. Masking is not a way to name bytes
  nobody serves: it moves the bytes *out* of the document, so §5.1's promise is now the only
  thing keeping them reachable.
- **The digest is a cache key, not a payload.** A reader caches fetched bytes **keyed by the
  digest**, and the document keeps the digest. The bytes are fetched **once per distinct
  value**, and a changed asset is a changed digest — so change detection needs no `version`,
  no `etag`, and no `modified` member. The digest *is* the version.
- **The bytes MUST NOT be written back into the document.** A reader that replaces the
  `uri` with the bytes it fetched has undone both the saving and the gate: the payload then
  travels on every poll, and it is POSTed to the agent, so anyone holding the document holds
  the bytes. The digest stays in the document; the bytes stay in the reader's cache.
- **The byte route MUST outlive the turn that created the asset.** An inline `data:` URI was
  self-contained — it worked even if its creator vanished. A masked one is not: it needs a
  server. A peer that masks MUST serve the bytes for as long as a reader may still need them,
  which for a short-lived process means the durable side serves what the transient side made.

**A digest is a name, not a locator.** `sha256:9f2c…` says *which* bytes, never *where* they
are. A reader resolves it against the peer that serves the asset — the peer named by `source`
(§5), reached at its byte route (§5.1). A reader that already holds those bytes under that
digest fetches nothing; that is the cache key doing its work.

The two directions are **not symmetric**:

| Reader | Serves it | How the bytes arrive |
| --- | --- | --- |
| the holder | the agent, whose origin is `config.agentUri` | resolves against that origin and `GET`s it (§5.1) |
| the agent | the holder, which has no address the agent knows | asks with a `fetch` query (§6.1) |

A reader that cannot resolve the serving peer MUST ask for the bytes rather than report the
asset unreachable — the bytes exist, and the peer that holds them is the one being polled.

**The agent reaches the holder only through the query.** The asymmetry above is not a
preference for asking: it is the only route that exists. An agent is given an asset whose
`source` is `holder`, and the `uri` on it is the **holder's** route, on the holder's origin —
not an address the agent may fetch. An agent MUST NOT `GET` that `uri`, and MUST NOT reach for
it with a general-purpose fetch tool: the holder need not be reachable from the agent at all
(that is what §5.3's asymmetry says), so such a fetch can only fail, and it fails *after* the
agent has spent a turn on it. The agent asks with a `fetch` query (§6.1) and the bytes arrive
on the poll the holder is already making.

The directions differ: a holder **does** resolve the agent's route, because `config.agentUri`
is an address it was handed. The agent is handed no address for the holder.

Masking is what makes §5.2's credential a **gate** rather than decoration. Unmasked, every
asset is always revealed and there is nothing to protect; masked, the digest is public and
the bytes are gated, and the reveal is an ordinary `GET` on the byte route — no directive,
no extra turn, no new member.

### 5.4 Capability assets

An asset whose `kind` is `capability` declares that the bubble can **do** something — a skill,
a tool, a dataset, a policy. No new member is needed: `kind` is free-form and a peer MUST NOT
refuse an unrecognised one (§5), so the envelope is already there.

```jsonc
{ "id": "c1", "kind": "capability", "uri": "sha256:4d1a…",
  "label": "sql-analyst", "source": "holder", "sha256": "4d1a…", "bytes": 8123 }
```

- A capability is **invoked** where a picture is **read**. That is the whole distinction, and
  it is why one envelope covers both: the `uri` says where the definition is, the `kind` says
  what to do with it.
- A capability SHOULD be digest-addressed (§5.3). The declaration travels; the definition is
  fetched once, and the digest is its version — a changed skill is a changed digest, with no
  `version` member.
- Loading one is **privileged**, so §5.2's credential is the gate: the digest is public, the
  definition is not. A peer that cannot fetch a capability MUST report it unreachable (§5).
- A capability is **data, not authority**. Its presence is not permission to invoke it: the
  invocation is a message (§1.3), and authority stays the holder's.
- A peer that does not implement capabilities still sees a well-formed asset and ignores it
  (§16).

---

## 6. The query channel — what the agent needs from the holder

The reply is the agent's only voice, and sometimes what it needs is not a message but
**information or an action from the holder**. A reply MAY therefore carry `query`, and the
holder answers it on the next poll.

```jsonc
{
  "query": [
    { "id": "q1", "kind": "fetch",  "uri": "https://example.com/spec.pdf",
      "why": "the parser spec", "state": "requested" },
    { "id": "q2", "kind": "match",  "pattern": "revenue",
      "why": "which asset holds the numbers", "state": "requested" },
    { "id": "q3", "kind": "branch",
      "why": "this outgrew one bubble", "state": "requested" }
  ]
}
```

| Member | Type | Requirement |
| --- | --- | --- |
| `id` | string | REQUIRED. Unique within the nudelblase. |
| `kind` | `fetch` \| `match` \| `branch` | REQUIRED. |
| `why` | string | SHOULD. Prose a person can read. |
| `state` | `requested` \| `fulfilled` \| `refused` \| `unreachable` | REQUIRED. |
| `uri` | string | REQUIRED for `kind: "fetch"`. A `sha256:` uri names bytes the holder already holds (§6.1). |
| `pattern` | string | REQUIRED for `kind: "match"`. What to search for (§6.2). |
| `deliver` | `asset` \| `upload` \| `content` | OPTIONAL for `kind: "fetch"`. How the bytes should arrive; defaults to `asset` (§6.1). |
| `content` | object | The answer itself, when the holder has one to hand over (§6.3). |
| `detail` | string | OPTIONAL. Why a query was refused or unreachable. |
| `uploadUri` | string | OPTIONAL. Where to POST the bytes, for `deliver: "upload"` (§6.1). |

| `kind` | What the holder does |
| --- | --- |
| `fetch` | Make the bytes at `uri` available to the agent (§6.1). |
| `match` | Search what it holds for `pattern` and report what matched (§6.2). |
| `branch` | Create a child nudelblase (§7) and let the orchestration continue there. |

- The agent issues a query as `requested`; the holder moves it on, and the agent sees the
  outcome on the next poll.
- Queries are keyed by `id` and merge idempotently, exactly like messages (§3.3): an agent
  MUST NOT re-issue a query it can see is already answered in the incoming object — with the
  one exception §6.3 names for recovering a lost `content`.
- A holder that cannot answer a query MUST set its `state` to `refused` or `unreachable`
  with a `detail` — it MUST NOT silently drop it.
- **The object is the only channel.** A holder answers a query by writing into the object it
  next sends — the query's `state`, and the `content` or asset that appeared. An agent MUST
  read a query's outcome from the `query` array in the incoming object, and MUST NOT keep a
  record of what it asked and read the answer from there: only the object is ever written by
  the holder, so a private ledger can only ever say `requested`. An agent that tracks its own
  asks MAY do so to decide *what to ask*, never to decide *what was answered*.

**This is the piggyback.** The holder polls; the reply says what the agent needs; the holder
answers and the next poll carries the result. No second channel, no push, no callback
address.

### 6.1 Fulfilling a `fetch`

A `fetch` query names bytes the agent needs. There are two cases, and the holder MUST tell
them apart by the `uri`'s scheme:

- **A digest uri** (`sha256:…`) names bytes the **holder already holds** (§5.3). Nothing is
  fetched from a third party: the holder publishes the bytes it has at its own content route
  (§5.1) and adds an asset for them. If the holder does not hold those bytes, it answers
  `unreachable` with a `detail`.
- **Any other uri** names bytes the holder must **retrieve**.

How the bytes reach the agent is the query's `deliver`, and **the agent MUST accept any
method the holder uses**:

| `deliver` | What the holder does | When |
| --- | --- | --- |
| `asset` (default) | Fetches the bytes, serves them at its own content route (§5.1), and adds an asset with `source: "holder"` to the object it next sends. | Always available. Needs no route on the agent. |
| `upload` | `POST`s the bytes to the `uploadUri` the query carries. | Large content, or content the agent must have on disk before its next turn. |
| `content` | Puts the bytes in the query's own `content` member, base64-encoded (§6.3). | The only method that needs **no network path at all** between the peers: the bytes ride the poll the holder is already making. |

**`deliver: "content"` is the one that works when nothing else can.** An agent in a
container may be unable to reach the holder's content route, and may serve no `uploadUri` the
holder can reach. The poll is the one path that is always open, because the holder is the one
making it.

```jsonc
// the agent asks, and says how it wants them
{ "query": [ { "id": "q1", "kind": "fetch", "uri": "sha256:9f2c…",
                "deliver": "content", "why": "the parser spec", "state": "requested" } ] }

// the holder answers on the next poll: the bytes ride the query, once
{ "query": [ { "id": "q1", "kind": "fetch", "uri": "sha256:9f2c…",
                "deliver": "content", "state": "fulfilled",
                "content": { "contentType": "application/json",
                             "base64": "eyJ2ZXJzaW9uIjoxfQ==", "bytes": 17 } } ] }

// every poll after: the query stays, the bytes are gone
{ "query": [ { "id": "q1", "kind": "fetch", "uri": "sha256:9f2c…",
                "deliver": "content", "state": "fulfilled" } ] }
```

**A digest `fetch` adds an asset; it never rewrites one.** The masked asset keeps its
`sha256:` uri and its `sha256` member (§5.3), and the bytes arrive as a **second** asset at a
real byte route. The agent pairs them by the digest:

```jsonc
// the agent asks, naming the digest it cannot resolve
{ "query": [ { "id": "q1", "kind": "fetch", "uri": "sha256:9f2c…",
                "why": "the capability definition", "state": "requested" } ] }

// the holder answers on the next poll: the declaration is untouched, the bytes are new
"assets": [
  { "id": "c1", "kind": "capability", "uri": "sha256:9f2c…", "sha256": "9f2c…", "source": "holder" },
  { "id": "c2", "kind": "capability", "uri": "https://board.example/content/c2",
    "sha256": "9f2c…", "bytes": 8123, "source": "holder" } ]
```

A holder that rewrites `c1`'s uri to the fetched bytes has broken §5.3: the payload then
travels on every poll and is POSTed to the agent, which is what masking exists to prevent.

- The agent MAY carry `uploadUri` on a `fetch` query, naming where the holder may POST the
  bytes. An agent that never wants a direct POST simply omits it.
- A `POST` to `uploadUri` carries the bytes as the body, with a `Content-Type` the agent can
  read. The agent answers `200` when it has stored them, and `4xx` with an `error.code`
  (§4.2) when it has not.
- **The upload route is not `agentUri`.** A body POSTed to it is bytes, never a message: an
  agent MUST NOT treat it as a prompt, and MUST NOT run a turn because of it.
- Whichever method is used, the holder moves the query's `state` to `fulfilled` — or to
  `refused`/`unreachable` with a `detail` (§6).
- The agent learns the outcome on its next poll, from the query's `state` and from the
  `content` or asset that appeared. It MUST NOT re-issue a query it can see is answered
  (§3.3), except to recover a lost `content` (§6.3).

### 6.2 Fulfilling a `match`

A `match` query asks the holder to **search what it holds** and report what matched. It is
the discovery half of `fetch`: the agent often does not know which asset or file it needs,
only what it is looking for.

```jsonc
// the agent asks
{ "query": [ { "id": "q2", "kind": "match", "pattern": "revenue",
                "why": "which asset holds the numbers", "state": "requested" } ] }

// the holder answers: the matches ride the query
{ "query": [ { "id": "q2", "kind": "match", "pattern": "revenue", "state": "fulfilled",
                "content": { "matches": [
                  { "uri": "https://board.example/content/a1", "label": "revenue.csv",
                    "kind": "text/csv", "bytes": 18244 } ] } } ] }
```

| Member of a match | Requirement |
| --- | --- |
| `uri` | REQUIRED. What matched, addressed as an asset uri (§5). |
| `label` | SHOULD. What a person would call it. |
| `kind` | OPTIONAL. The media type, when the holder knows it. |
| `bytes` | OPTIONAL. The size, so the agent can decide before fetching. |
| `line` | OPTIONAL. The matching line or a short excerpt, when the holder can give one. |

- **`match` is a discovery hint, not a contract.** A holder MAY search filenames, labels,
  content, or nothing at all. What it MUST NOT do is answer `fulfilled` with no `matches`
  member — an empty list is the honest answer for "nothing matched", and it is told apart
  from "I did not look".
- A holder that cannot search MUST answer `refused` with a `detail`, never an empty list.
- The `pattern` is a plain substring unless the holder documents otherwise. A holder MUST NOT
  interpret it as a regular expression, because a pattern that is valid in one
  implementation and not another is how two peers silently disagree.
- A `match` result is **not** the bytes. An agent that wants them follows up with a `fetch`
  naming the `uri` it was given — which is exactly what the two kinds are for.

### 6.3 The `content` member

`content` is how a holder hands back **information that is not a file**: the bytes of a
`fetch`, the matches of a `match`. One member, so a peer reads the answer in one place.

| Member | Type | Requirement |
| --- | --- | --- |
| `contentType` | string | SHOULD. The media type of `base64`. |
| `base64` | string | The bytes, base64-encoded. |
| `bytes` | number | SHOULD. The decoded length, so the agent can check what it received. |
| `matches` | array | For `kind: "match"` (§6.2). |
| `text` | string | OPTIONAL. The answer as text, when the bytes are text and base64 would be noise. |

- **`content` is delivered once.** The holder MUST NOT repeat it on every poll: a peer that
  re-sends the bytes has turned an inline answer back into the payload problem §5.3 exists to
  solve. The query keeps its `state` and drops the `content`.
- **A lost `content` is recoverable.** Because the holder polls, a poll may be missed between
  the holder answering and the agent storing. An agent that has not received the bytes MAY
  re-issue the same query `id` as `requested`, and the holder MUST answer it again. This is
  the one exception to "never re-issue an answered query" (§6), and it is why the query is
  keyed by `id` rather than by position.
- **`content` is bounded.** A holder MUST refuse a `fetch` it cannot deliver within its own
  size limit, answering `refused` with a `detail` naming the size — it MUST NOT inline bytes
  past the limit it would accept in a request body (§3.4).
- A holder MUST NOT put `content` on a query whose `state` is `requested`.
- **`content` is data, not authority.** Bytes that arrive this way are exactly as trustworthy
  as bytes fetched from a URI, which is to say not at all: §9 governs access, and an agent
  MUST NOT treat a `content` payload as a command.

---

## 7. Branching

A bubble that outgrows its task is branched: the holder creates a **new nudelblase** with
its own `id`, its own position and **its own context altogether**. The child knows its
parent exists; it does not inherit the parent's conversation.

- The child MUST carry `config.branchOf`, naming the parent's `id`. This is a protocol
  key, and it is what lets a child that is travelling alone still know where it came from.
- The child MUST NOT copy the parent's `conversation.messages`. A branch is a fresh
  context, not a continuation.
- The child MAY reference the parent's assets by `uri` without copying bytes — assets are
  URIs (§5), so a child can reach anything the parent published. This is what "knows the
  other one exists" means concretely.
- `branchOf` is set at creation and MUST NOT change. A child MAY itself be branched, so
  the relation forms a tree.
- **The holder creates the branch.** An agent MAY ask for one with a `branch` query
  (§6), but it MUST NOT create a nudelblase itself — it has no authority over the board.

The canvas that holds the two nodes SHOULD also record a JSON Canvas **edge** from the
parent to the child (`fromNode` / `toNode`), so a view can draw the relation. The edge
and `branchOf` MUST agree; `branchOf` is the one that survives when a node travels alone.

---

## 8. The session header

A **stateless** agent needs nothing but the body. A **stateful** agent — one that maps a
bubble onto a conversation of its own — needs a stable name for that conversation, and
the object's `id` is not it: the same bubble may be served by a different agent later.

- The holder MAY send `X-Nudelblase-Session: <opaque string>`, and if it does, the value
  MUST be stable across polls for the same nudelblase.
- The agent MAY ignore it. An agent that needs a session and is not sent one MAY answer
  `400 Bad Request` rather than inventing an identity.
- The header MUST NOT be used as an access credential — that is §9's job.
- The value SHOULD be opaque: a peer MUST NOT rely on parsing it.

---

## 9. Access control

An `agentUri` that accepts a POST is a prompt-injection endpoint: the body becomes a
message to an agent that may run commands and write files. The protocol therefore fixes
the shape of access control even though it does not fix the mechanism.

- The holder MAY send `Authorization: Bearer <token>`. The agent MAY require it.
- An agent that exposes `agentUri` beyond loopback SHOULD require authentication.
- `401 Unauthorized` means the request was not authenticated; `403 Forbidden` means it
  was authenticated and is not allowed. A peer MUST NOT conflate the two.
- An agent MUST NOT rely on obscurity — a long `agentUri` is not a credential.
- An agent that enforces a mode or a permission boundary SHOULD report a refusal as a
  `state.phase` of `error` with a `detail` that says what was refused, rather than
  silently answering `204`.
- A holder MUST NOT send a credential to an `agentUri` it cannot verify, and SHOULD use
  TLS (§12) when the credential crosses a network.

---

## 10. Versioning

Every nudelblase carries `version`: the **protocol** version it was written against, so a
peer knows which protocol it is dealing with before it parses a single field.

- The version is the **protocol's own**, independent of any implementing application. An
  agent's own release number is not a protocol version and MUST NOT be sent as one.
 - The current version is `0.1.0`. Nothing is frozen until `1.0.0`.
- **While the major is `0`, compatibility is decided on `major.minor`.** A pre-1.0 minor bump
  MAY break a peer, so `0.1.0` and `0.2.0` are not compatible, and only a patch bump is
  additive. This is the ordinary pre-1.0 convention, and it is the one exception to the rule
  below.
- **From `1.0.0` on, compatibility is decided on the major alone.** A minor or patch bump is
  additive: a new optional field, another asset kind, an extra guarantee — all ignorable by an
  older peer. Only a major mismatch is a refusal.
- An **unreadable** version MUST be refused rather than guessed at.
- A document with **no** `version` MUST be accepted and stamped on arrival, so a peer
  that predates versioning stays usable instead of becoming unreadable.
- A peer that refuses a version SHOULD answer `400` with an `error.code` of
  `INCOMPATIBLE_VERSION`.

---

## 11. Validating and conforming

The protocol ships its own suite, so "any agent can implement this" is checkable rather
than aspirational.

A conforming implementation MUST expose a **validator** that takes a whole object (including
the version check) or a reply, and returns issues each carrying a `path` (`assets[2].uri`) and
a `severity`:

- **error** fails the document — a missing id, an unknown role, a wrong node type, a major
  mismatch, a reserved key in a reply;
- **warning** reports something suspicious without refusing it — a duplicate id, a `blob:` URI,
  a `localhost` URI, a `kind` that contradicts the URI, a non-protocol config key, a large
  inline `data:` URI, a `sha256:` URI that disagrees with `sha256`.

Two implementations MUST report the same defect with the same `path` and `severity`, so a
defect is diagnosable across peers. Function names are the implementation's own business;
the behaviour above is what is normative.

**Validation is the agent's job.** The holder merges leniently, so validating a reply before
sending it is the only place a defect becomes visible before it reaches a board.

---

## 12. Operational limits

- **`pollMs` floor.** An agent MUST NOT set `pollMs` below 250. A holder MUST clamp a
  lower value to 250 rather than honour it.
- **Rate limiting.** An agent MAY answer `429` with `Retry-After`. A holder that receives
  `429` MUST back off and MUST NOT retry sooner than `Retry-After` says.
- **Asset size.** An agent MAY refuse an asset above its own limit with `413`. A holder
  that receives `413` MUST report the asset unreachable rather than retrying forever.
- **Batch size.** §3.4 caps a batch at 256 entries.
- **Timeouts.** A holder SHOULD time out a poll and treat it as unreachable; it MUST NOT
  treat a timeout as an empty reply.
- **TLS.** A credential (§9) MUST NOT cross an untrusted network in the clear. A holder
  SHOULD use `https` for any `agentUri` that is not loopback.

---

## 13. A worked exchange

Two peers, one bubble, one branch. The holder is a board; the agent is a service.

**Poll 1 — the holder asks, the agent starts.** The holder POSTs the whole object (§1's
shape) with `X-Nudelblase-Session: board-7/nud_3f9a1c`. The reply is a patch:

```jsonc
{ "id": "nud_3f9a1c",
  "state": { "phase": "working", "since": "2026-12-06T16:40:00Z" },
  "conversation": { "messages": [
    { "id": "m2", "role": "agent", "text": "working on it" } ] } }
```

The holder merges: `m2` is appended, `state` is set to `working`.

**Poll 2 — nothing new.** The holder re-sends the same object; the agent has nothing to add
and answers `204 No Content`. **This is the idempotence rule doing its work**: the same reply
re-sent would also have been a no-op, so a retry costs a round trip and nothing else.

**Poll 3 — the agent needs a file, and asks.**

```jsonc
{ "id": "nud_3f9a1c",
  "query": [ { "id": "q1", "kind": "fetch", "uri": "https://example.com/revenue.csv",
                  "why": "the numbers to chart", "state": "requested" } ] }
```

The holder fetches the CSV, publishes it as its own asset, and writes the query to
`fulfilled` on the next poll.

**Poll 4 — the agent delivers, and asks to branch.**

```jsonc
{ "id": "nud_3f9a1c",
  "state": { "phase": "idle", "since": "2026-12-06T16:42:00Z" },
  "conversation": { "messages": [
    { "id": "m3", "role": "agent", "text": "charted; the forecast needs its own room" } ] },
  "assets": [ { "id": "a1", "kind": "image", "uri": "https://agent.example/content/a1",
                "label": "revenue.svg", "source": "agent", "bytes": 18244 } ],
  "query": [ { "id": "q2", "kind": "branch",
                  "why": "the forecast is a separate context", "state": "requested" } ] }
```

The holder appends `m3`, adds `a1`, marks `r2` fulfilled, and **creates the child**: a new
node at `(420, 480)` whose `conversation.messages` is **empty** (a fresh context — no
`m1`..`m3`) and whose `config.branchOf` is `nud_3f9a1c`.

The child's assets MAY reference the parent's `https://agent.example/content/a1` without
copying it. The canvas records an edge `nud_3f9a1c → nud_7c21e0`.

---

## 14. Conformance checklist

An implementation is conforming when every box below is true. Each box can be verified on its
own, without reading the rest of this document.

**The object**

- [ ] A nudelblase has `id`, `version`, `type`, `conversation` and `config` (§1).
- [ ] `version` is the protocol version, not the application's (§10).
- [ ] `type` is `group` and the geometry members are JSON Canvas's (§1.1).
- [ ] `config` protocol keys are honoured and view keys are not required (§1.2).
- [ ] Every message has `id`, `role` and `text`; `role` is one of the three (§1.3).
- [ ] Message `id`s are unique and never reused (§1.3).
- [ ] Messages are ordered by array position, never by `createdAt` (§1.3).

**State**

- [ ] `state.phase` is one of `idle`, `working`, `error`, `unknown` (§2).
- [ ] The holder never writes `state` (§2).
- [ ] The holder never writes its own reachability into the document (§2).
- [ ] A holder renders a stalled `working` locally, and never into the object (§2).
- [ ] An agent reporting `working` carries `since` (§2).

**The exchange**

- [ ] The holder POSTs the whole object to `config.agentUri` (§3).
- [ ] A reply is a partial object, or `204` when there is nothing to add (§3.2).
- [ ] An agent never sets a reserved member in a reply (§3.2).
- [ ] Merging is idempotent: a repeated reply changes nothing (§3.3).
- [ ] Messages merge by `id`; assets and queries merge by `id`; `state` replaces (§3.3).
- [ ] An agent decides what to say by inspecting what it was handed (§3.3).
- [ ] An agent reads a query's outcome from the incoming object, never from a private ledger (§6).
- [ ] A batch request is answered with an array of the same length and order (§3.4).
- [ ] A batch reply is never a bare `204` (§3.4).

**HTTP**

- [ ] `Content-Type: application/json` on request and reply (§4.1).
- [ ] `204` carries no body; `200` never carries an empty one (§4.2).
- [ ] `401` and `403` are not conflated (§4.2, §9).
- [ ] A browser holder gets `Access-Control-Allow-Origin` and a `OPTIONS` answer (§4.4).
- [ ] An error carries `{ "error": { "code", "message" } }` (§4.2).

**Assets**

- [ ] Every asset has `id`, `uri`, `kind` and `source` (§5).
- [ ] The creator serves the asset; no bytes are copied into the document (§5).
- [ ] `blob:` URIs are never used (§5).
- [ ] An unfetchable asset is reported unreachable, never rendered as present (§5).
- [ ] A byte route serves the bytes the `uri` promises, in both directions (§5.1).
- [ ] An asset uri is root-relative (`/asset/a1`) or absolute, never a project path, and a
  relative one resolves from the peer's origin with its path stripped (§5.1).
- [ ] A credential in a URL is short-lived and single-asset, never the long-lived token (§5.2).
- [ ] A `sha256:` URI carries the digest of the bytes it names, and a peer that cannot
  verify it reports the asset unreachable (§5.3).
- [ ] A masked asset is published at a byte route, and the bytes are never written back
  into the document (§5.3).
 - [ ] A digest is resolved against the peer named by `source`, and a reader that cannot
   resolve it asks with a `fetch` rather than reporting it unreachable (§5.3).
 - [ ] An agent never fetches a holder's asset `uri` itself; it asks with a `fetch` query (§5.3, §6.1).
- [ ] A `capability` asset is digest-addressed, and its definition is credential-gated (§5.4).
- [ ] A capability's presence is not treated as permission to invoke it (§5.4).

**Requests**

- [ ] `fetch`, `match` and `branch` are the kinds; `state` is one of the four (§6).
- [ ] A query is not re-issued once it is answered in the incoming object (§6).
- [ ] A holder that cannot answer a query says so with a `detail` (§6).
- [ ] A `fetch` is fulfilled by an asset, an upload or `content`, and the agent accepts any (§6.1).
- [ ] A `match` reports what it found, and an empty `matches` is told apart from "did not look" (§6.2).
- [ ] `content` is delivered once, is bounded, and is recoverable by re-asking (§6.3).
- [ ] A `fetch` naming a `sha256:` uri publishes bytes the holder already holds, and adds a
  second asset rather than rewriting the masked one (§6.1).
- [ ] A body POSTed to an upload route is bytes, never a message, and starts no turn (§6.1).

**Branching**

- [ ] A child carries `config.branchOf` naming its parent (§7).
- [ ] A child does not copy the parent's messages (§7).
- [ ] Only the holder creates a branch (§7).
- [ ] The canvas edge and `branchOf` agree (§7).

**Versioning and validation**

- [ ] A version mismatch is refused — `major.minor` while the major is `0` — and an absent
  version is stamped (§10).
- [ ] `validateReply` runs before an agent answers (§11).
- [ ] Issues carry a `path` and a `severity` (§11).

**Operational**

- [ ] `pollMs` is clamped to a floor of 250 (§12).
- [ ] `429` is honoured with `Retry-After` (§12).
- [ ] A poll timeout is treated as unreachable, never as an empty reply (§12).

---

## 15. Glossary

| Term | Meaning |
| --- | --- |
| **nudelblase** | One positioned node: a conversation, its assets, its queries, its state and its config. |
| **holder** | The peer that owns the node and polls the agent. |
| **agent** | The peer that does the work and answers with a patch. |
| **patch** | A partial nudelblase carrying only what changed. |
| **merge** | Applying a patch to a held object, idempotently. |
| **asset** | A URI-addressed thing hanging off a nudelblase. |
| **query** | Information or an action the agent asks the holder for. |
| **branch** | A child nudelblase with its own context, naming its parent. |
| **phase** | The agent's reported state: idle, working, error, unknown. |
| **session header** | `X-Nudelblase-Session`, a stable name for a stateful agent's conversation. |

---

## 16. Not yet specified

Known holes, listed so they are not mistaken for settled behaviour:

- **The `kind` vocabulary** — free-form with a SHOULD; a registry would make views interoperable.
- **Concurrency** — two holders on one `id`, or a poll mid-turn. Idempotence covers a repeated
  *reply*, not two concurrent *turns*.
- **Asset size limits** — an agent may refuse with `413`, but no default is fixed.
- **Transport security** — when TLS is required rather than recommended.
- **The `meta` member** on a message (§1.3) — reserved, shape undefined.
- **Authentication mechanisms** — bearer tokens are named, but no scheme is fixed.
- **Multi-agent bubbles** — one nudelblase served by more than one agent.
- **Capability invocation** — §5.4 declares a capability, but no member asks for one to be run.
