# Agent — the nudelblase context block

The agent prompt (`config/prompt.md`) is written for a person at a keyboard. It explains that
the user reads a transcript, that tool results are echoed, that a conversation has a folder and
a `task.md`. **None of that is true of a nudelblase.** A board shows a bubble, and the person
on the other side of it does not know — and should not have to know — where the agent runs,
what a session is, or that a `task.md` exists at all. They asked for work and they want the
result.

Left to the terminal prompt, an agent driven through the endpoint does what it was told to do
there: it narrates, it reports on its own bookkeeping, and it mentions the files it keeps. That
is the confusion this block removes — not by changing how the agent works, but by telling it
**who is reading**.

## One system message, read on every request

`utils/nudelblase-context.js#nudelblaseBlockMessage` answers one `system` message, or `null`.
It rides the **request prelude** (`app/context-window.js#ContextWindow.request`), added by
`app/conversation-manager.js#beginModelCall` beside the session block and the project rules.

A prelude rather than a chunk, for the reasons the session block is one:

- it is *host data*, not conversation, so it never becomes a window chunk, never reaches
  `context.json`, and cannot be evicted by a compaction;
- it is **constant for the process** — a bubble serves one board for its whole life — so the
  request prefix stays byte-identical and a provider prompt cache still hits.

## What it says

The block (`utils/nudelblase-context.js#formatNudelblaseBlock`) is three instructions:

- **Write few, short messages.** An opening line when the work starts, one or two status lines
  while it runs — only when something actually changed — and one final line saying what was
  produced. A bubble is a status light, not a diary.
- **Never talk about yourself.** No session, no id, no folder, no `task.md`, no tool names, no
  container. The person on the other side does not know any of it exists.
- **The board cares about assets.** Attach what you produce rather than describing it in prose,
  and read the assets you were handed before creating what they already gave you.

## When it is sent, and when it is not

The flag is `MONCHO_NUDELBLASE_BUBBLE`, read by the module itself rather than through
`config/constants.js` — one flag with one reader, and the constants module is already the
largest file in the tree (`utils/session-store.js#SESSION_DIR` is the same precedent).

`app/bubble-runner.js` sets it on the child it spawns, because that child exists to serve a
board. **An ordinary terminal session sets nothing and sends exactly what it sent before this
module existed** — which is what keeps the block from becoming a line every interactive user
pays for and does not need.

## See also

- The endpoint it serves: `docs/protocol/nudelblase-endpoint`
- The host that spawns the process: `docs/protocol/nudelblase-host`
- The block it rides beside: `docs/agent/session-context`
- Proof: `tests/nudelblase-context.test.js`
