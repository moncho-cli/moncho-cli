# The query channel — asking the holder, and receiving the answer

A bubble's agent often needs something it does not have: a file the holder is holding, or
simply *which* file holds the numbers. The reply is the agent's only voice, so the protocol
gives it a `query` member (`noodles.md` §6). This is moncho's end of that contract, in both
directions.

## Asking

`utils/nudelblase-store.js#appendQuery` records a query in the outbox beside the assets. The
two are stored together and **cleared differently on purpose**:

- an **asset** is *delivery* — handed over once, then forgotten, because the holder has it;
- a **query** is *state* — it rides every poll until the holder answers it, because the
  holder must always be able to see what the agent is waiting for.

So `clearOutbox` clears the assets and leaves the queries alone, and
`clearAnsweredQueries` retires only the ones that have been answered. Without the second
one the reply would never be empty again, and `204` — the answer that says "nothing to add"
— would become unreachable (`noodles.md` §3.2).

A query is keyed by `id`, so re-asking the same one replaces rather than duplicates. That is
what lets an agent recover a `content` payload it missed by re-issuing the same id (§6.3).

## Answering, on the wire

`app/nudelblase-endpoint.js#mergeQueryAnswers` puts the agent's outstanding queries on the
reply and folds the holder's answer onto each one. The agent's own list is the spine: a query
the agent never asked is not adopted, because the reply is the agent's voice and the holder
speaks by answering. The answer's `state`, `content` and `detail` win; the ask itself
(`kind`, `uri`, `deliver`, `why`) stays the agent's, so a holder that echoed it back
differently cannot rewrite what was asked for.

## Receiving

`utils/nudelblase-inbox.js` is the half that consumes an answer. It is **deterministic** —
no model call, no judgement — because the holder has already decided what to send and the
agent's job is only to store it and say where.

- `collectAnswers` walks the outbox, skips anything still `requested`, and for each answered
  query writes what arrived and produces a note.
- `writeInboxFile` writes the bytes into the session folder under `inbox/`, named from the
  query id and the media type (`fileNameFor`). Derived rather than chosen, for the reason
  message ids are derived: the same answer written twice must land on the same file rather
  than accumulating copies. It takes `base64` or `text`, and refuses anything over
  `MAX_INBOX_BYTES` rather than filling the disk.
- The bytes are written with the **bytes** API, not `writeFileVerified`, which takes a
  string: a binary answer must not be round-tripped through UTF-8 on the way to disk.

## What enters the conversation

`inboxMessage` renders a **reference**, never the payload: the path, the size and the type,
plus the line that says how to read it. This is the same rule the brief keeps — a large file
injected whole would be re-sent on every later model call of the session, which is exactly
the cost masking exists to avoid (`noodles.md` §5.3). The model reads the file when it wants
it.

An answer that carried no file — a `match`, a `refused` — still yields a note, because the
model must learn the outcome. The note is injected with an id derived from the query, so a
poll that repeats the same answer does not inject the same note twice (`noodles.md` §3.3).

## Where it is wired

`app/nudelblase-host.js` passes the real `collectAnswers` to the endpoint, and the endpoint
calls it on every poll. The seam is injected like the store's, so the consumption is provable
without a filesystem.
