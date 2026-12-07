# Protocol — the moncho nudelblase endpoint

Moncho speaks the nudelblase protocol as an **agent**: it exposes an endpoint a holder
POSTs a nudelblase to, and answers with a partial one. The endpoint is a **polling view
over a stored session plus an injection point** — it holds no conversation of its own.

That one decision is what makes the endpoint and disk discovery the same thing: a peer
reading `agent/sessions/<id>/context.json` (`docs/runtime/session-store`) sees exactly
what a peer polling this endpoint is told. There is one store and two views, and neither
can drift from the other because the endpoint computes every answer from the record.

## The endpoint never touches the model path

`createNudelblaseEndpoint()` is built entirely from injected seams
(`app/nudelblase-endpoint.js#createNudelblaseEndpoint`):

- `loadSession(id)` reads a stored conversation back — the real one is
  `utils/session-store.js#loadSession`;
- `inject(prompt, { sessionId, messageId })` hands a new user message to the running
  conversation;
- `isWorking(sessionId)` reports whether a turn is in flight;
- `lastError(sessionId)` reports the last turn's failure;
- `authorize(request)` decides whether the caller may speak to this endpoint.

The endpoint never calls a provider. It hands a prompt to the loop and reads the session
back, so the agent's own behaviour — its tools, its mode gate, its context window — is
untouched. That is what lets it be added without changing how the agent communicates.

## The bridge: chunks on one side, messages on the other

A moncho conversation is a list of **chunks** (`{role, content, tool_calls,
tool_call_id}`); a nudelblase holds **messages** (`{id, role, text}`). The translation
lives in one module (`app/nudelblase-bridge.js`).

A message id is **derived** from the chunk's own role and text
(`app/nudelblase-bridge.js#messageIdFor`), so the same chunk always yields the same id.
That is the whole mechanism: a stateless agent decides what the holder already has by
inspecting what it was handed, and a derived id is what makes that inspection stable. An
absolute chunk index would shift under a compaction, and an id that moves is an id that
makes every poll look like new work.

Two mappings are deliberate:

- a **`tool` chunk is skipped** — it is the result of a call the model made, already
  summarised in the assistant message that asked for it, so a peer needs no prose from it;
- a **compaction marker is skipped** — it is moncho's own bookkeeping, not conversation.

## The exchange

The holder POSTs a whole nudelblase, or an **array** of them
(`utils/nudelblase/protocol.js#isBatch`). The endpoint answers:

- **`200`** with a partial nudelblase carrying the messages the holder is missing;
- **`204`** when there is nothing to add — the honest answer to a reply with nothing in
  it (`utils/nudelblase/exchange.js#replyIsEmpty`);
- **`400`** when the document fails `validateNudelblase()`, or when the reply the endpoint
  built fails `validateReply()` — an agent validates before it answers, so a defect is
  reported rather than shipped to a board;
- **`401`** and **`403`** told apart, because "who are you" and "not you" are different
  answers (`utils/nudelblase/protocol.js#STATUS`).

A batch is answered in the same length and order, with per-entry `204` markers, so a
board with a hundred bubbles makes one request rather than a hundred.

## State is reported only when it changed

This is the rule that keeps `204` reachable. A phase is a fact about *now*, so sending it
on every poll would make every reply non-empty — and a reply that is never empty is a
reply that cannot be idempotent. The endpoint therefore compares the phase it would report
against the one the holder already sent, and includes `state` only when they differ
(`app/nudelblase-endpoint.js#createNudelblaseEndpoint`).

The phase is the agent's own report, never the holder's observation
(`app/nudelblase-bridge.js#stateFromSession`): `working` while a turn is in flight,
`idle` when the conversation waits for a person, `error` with the reason in prose when the
last turn failed.

## A new prompt is injected, never run inline

A user message the session has not seen is new work; one it has seen is a repeat, and a
repeat must not start the same turn twice
(`app/nudelblase-bridge.js#newUserMessages`). A fresh prompt is handed to `inject()`, and
the reply says `state: working` — the result arrives on a later poll, which is what the
holder is doing anyway. The endpoint never blocks on a turn.

## The session a node belongs to

`X-Nudelblase-Session` wins when it is sent, and the node's own `id` is the fallback, so a
board that never sends the header still works — it just cannot point two nodes at one
conversation (`app/nudelblase-bridge.js#resolveSessionId`). A value that could escape the
sessions directory is **refused** rather than sanitised: a silently rewritten id would
open a different conversation than the one asked for.

## CORS, because a browser holder POSTs cross-origin

A web UI is the expected holder, so the endpoint answers the preflight and sends the
headers a browser needs (`utils/nudelblase/protocol.js#corsHeaders`). Only a holder that
runs server-side escapes this.

The preflight is **permissive**: the protocol's three headers are the floor, and the
holder's own `Access-Control-Request-Headers` are reflected on top of them. That is what
`noodles.md` §3 asks for — "send permissive CORS headers and rely on §9 for its actual
access control" — and it is not a nicety. A fixed list does not merely refuse an unknown
header: the browser blocks the request *before sending it*, so the holder sees a CORS
failure with no status and the agent logs nothing, because nothing arrived. A board
sending a header of its own (an `x-nudelblase-id`, say) is the case that made this
concrete. The reflection grants no access by itself; the token is the access control.

## Listening is opt-in

`listen()` returns `null` unless a port is asked for, so a session that never wanted an
endpoint never opens a socket. A port of `0` is a real request for an ephemeral port,
which is what a test wants. Deployment is the runner's business: `MONCHO_PUBLISH` maps a
container port to the host (`docs/runtime/published-ports`). The bind interface is
`MONCHO_NUDELBLASE_HOST` (`config/constants.js#NUDELBLASE_HOST`), loopback by default, and
that default is why a published port alone reaches nothing: a server bound to `127.0.0.1`
inside the container is unreachable from the mapped host port.

## See also

- The normative specification: `noodles.md`
- The object this endpoint serves: `docs/protocol/nudelblase-object`
- The session record it reads: `docs/runtime/session-store`
- Proof: `tests/nudelblase-endpoint.test.js`
