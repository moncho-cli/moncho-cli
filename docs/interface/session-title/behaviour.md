# Interface — the conversation's shorthand title

A session is stored under an id: `2026-12-06T15-21-26-054Z`. It is precise, sortable and
unreadable. The **shorthand title** is the other half — a few words that say what the
conversation is about — and it appears in two places:

- the **session picker** (`/sessions`), where a person picks a conversation by what it was
  about rather than by its timestamp;
- the **terminal window title**, painted as `MNCH - <path-tail>[:<branch>] | <title>`.

## Where the title comes from

The title is derived from the **first user message** of the session, by **one provider
call**. It is asked of the model because a good title is a reading of intent that no rule
can compute, and it is asked *once* because the first message is the whole evidence: a
later message does not rename the conversation.

The call is the same shape the compaction summariser and the skin proposer already use
(`app/compaction-runner.js#createSummaryCallModel`, `app/skin-prompt.js#createSkinProposer`):
it goes through the injected `callModel` seam, so it is metered and billed against the
answering model, and it opts **out** of the agent system prompt
(`systemPrompt: false`) — the title call is not the agent answering, and handing it the
agent's prompt would invite it to answer *as* the agent.

## The three properties that make it safe

- **It runs once.** The latch is keyed on the session id and set the moment the call is
  **started**, not when it succeeds. A failed or empty answer is therefore never retried on
  a later turn — the first message is the same evidence each time, so a second ask would
  spend a call to get the same nothing. A `/new` rotates the id, so the latch re-arms for
  the new conversation.
- **It never blocks the turn.** The call is started and forgotten: the turn runs while the
  title is being asked for, and the title lands whenever it lands. A slow provider costs the
  user nothing.
- **It never throws.** A provider that is slow, refuses or answers with junk answers `null`,
  and the three sinks are left exactly as they were. A session with no title is the ordinary
  case, not an error.

## The three places it lands

- **the record** (`app/session-recorder.js#setTitle`): an optional `title` field on the
  session record (`utils/session-format.js`), written by every later save, so the picker
  shows it without loading the chunks and a resumed conversation comes back with it.
- **the terminal window** (`app/tui-surface.js#setTitle`): blessed's `Screen#title` setter
  forwards to `Program#setTitle`, which writes OSC 0 (`\x1b]0;<title>\x07`) — the one escape
  a TUI has for the window title. A blank line is ignored rather than painted.
- **the transcript** (`log`): one plain line, so the user can see what the conversation was
  called without opening the picker.

## The format

`formatTerminalTitle()` composes `MNCH - <path-tail>[:<branch>] | <title>`, and the two
halves are independent: with no title the line is `MNCH - <path-tail>`, with no path tail it
is `MNCH | <title>`, and with neither there is nothing to paint, so the answer is `null` and
the caller leaves the title as it was rather than writing a bare `MNCH`.

## The label names the checkout, not the mount

The path half is the label `formatPathLabel()` composes from the path tail and the branch,
and both facts come from **outside** the agent. Inside the container the working directory is
always `/app` — the mount point — so `process.cwd()` would paint `MNCH - app | …` for every
project on the machine. The runner mounted the host checkout, so it knows the real path, and
the branch is not inferable from a path at all: it passes `MONCHO_ORIGIN_PATH` (the host path)
and `MONCHO_BRANCH` (the checkout's HEAD) into the container, and `app/title-host.js` reads
them through `utils/session-version.js#sessionOriginPath`/`sessionWorktree`.

The branch is appended **only when there is one**, and the tail leads: the repository is what
a person recognises at a glance, while the branch is what tells two windows on the same
repository apart. A detached or unborn HEAD names no branch, so the label keeps its path half
alone rather than a dangling `:` — and a run with no runner at all (`node main.js`) falls back
to the cwd, which is then the truth.

The same facts serve the model's own session block (`utils/session-context.js`), which states
the branch only for a run in its own worktree: an ordinary run's block stays byte-identical,
because it is constant for a session so a provider prompt cache keeps hitting.

`parseTitleAnswer()` cleans the model's answer into a label: it takes the first non-blank
line, strips surrounding quotes and backticks, drops a leading `Title:`/`Name:` label and a
trailing `.`/`:`/`;`, and caps the length between grapheme clusters. A blank answer, or one
that is only punctuation, is `null` — never an empty string, because "the model said nothing
usable" and "the title is empty" are different facts.

## A resumed conversation keeps its title

The title travels with the identity, like the version pin: `adopt()` takes it, so a resumed
session keeps the name it was written with and the title host paints the window from it
without spending a second call to re-derive what the record already knows. A record written
before the field existed carries no title, and the picker row reads exactly as it always did
— the id leads.

## See also

- Implementation: `utils/session-title.js` (the pure rules), `app/title-maker.js` (the
  provider call), `app/title-host.js` (the seam that ties the three sinks together),
  `app/session-recorder.js`, `utils/session-format.js`, `utils/session-store.js`,
  `app/tui-surface.js`, `app/session-loop.js`, `main.js`.
- The runner facts the label is built from: `utils/session-version.js`,
  `bin/lib/container.sh`, `start.sh`.
- Spec of the stored sessions: `docs/runtime/session-store`
- Spec of the picker: `docs/interface/commands`
- Proof: `tests/session-title.test.js`
