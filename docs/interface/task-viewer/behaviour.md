# Interface — the `/task` read-only viewer

`/task` shows the conversation's own tracking pair — its `task.md` and its
`implementation_plan.md` — **as they are on disk**, without leaving the prompt. It is a
reader: nothing it opens can be edited, and nothing it does writes a byte.

The pair belongs to the session (`docs/agent/task-tracking`), so this is the command that
answers "what is on my checklist right now" without the user opening a second terminal or
remembering the session folder.

## The command

- `/task` opens **both** documents, `task.md` first.
- `/task task` and `/task plan` open one of them, named by the same words the tracking
  tools use (`task` / `plan`).
- Anything else is refused with `UNKNOWN_ARG`, because a mistyped document name should not
  silently show the wrong file.
- A session with neither document answers `NO_TRACKING` and **creates nothing**: reading
  must never seed a pair the session does not have. A document that is missing while its
  sibling exists is reported in `missing` and left out of the box rather than shown empty.
- The documents are read through the same store the tracking tools use
  (`utils/tracking-store.js#readTaskContent`), so the file-then-record order, and the
  human's hot edit, behave exactly as they do for `update_task`.

## The modal

- The box is **read-only and verbatim**: a checklist containing `{braced}` text or a table
  shows its own bytes instead of being interpreted as a colour tag. `/task` is the view of
  what is really on disk, so a second, lossy rendering would defeat it. The document reaches
  the widget through `escapeTags()`, so the box parses tags while what is drawn stays the
  file's own bytes; why the box is not `tags: false` is stated below, with the selection. It
  is nonetheless **read-only**: nothing it draws can be changed from it.
- It takes **nine tenths of the width and is anchored to the right edge**: `contentModalSize()`
  computes the width from the live terminal and `contentModalOrigin()` pins the box to the
  right, so the columns left over stay on the *left*, where the conversation is — an open
  `/task` leaves a live strip of the transcript visible instead of a centred box with two
  useless slivers. The height keeps a margin on each side, and both are clamped to the
  terminal so the box is never bigger than the screen.
- **It follows the files while it is open.** The command hands the viewer a `reload()` that
  re-reads the same documents through the same store, and the box calls it every
  `CONTENT_MODAL_REFRESH_MS` (three seconds), repainting **only when the bytes really
  changed** — `documentsChanged()` compares the text, never the object identity the caller
  rebuilds on every tick. So a session that is writing its checklist as the user watches
  shows the writes rather than the snapshot taken when `/task` was typed. A caller with no
  `reload` (a bare call, the unit tests) re-reads nothing and arms no timer; a re-read that
  throws leaves the documents already on screen alone; and the interval is `unref`'d, so an
  open viewer can never be the reason the process stays alive.
- One box holds **both** documents; `tab` moves to the next one and the label says which
  document and its position (`task.md (1/2)`). Opening two boxes would stack two overlays
  for one question.
- `up`/`down` scroll one row, `pageup`/`pagedown` a page, `home`/`end` to the ends; the
  offset is clamped to the lines that really exist, so a short document cannot be scrolled
  into emptiness.
- `escape`, `enter` and `c`/`C-c` close it. The close resolves `{ closed, document }`, so a
  caller can tell how the user left.
- The keyboard is a **lease** (`app/keyboard-ownership.js`), released after the event that
  closed the box, and the input box takes the focus back — the same contract every other
  modal in the TUI follows.
- **The document can be selected and copied.** A drag inside the box copies the text under
  the pointer through the very same gesture and writer the conversation uses
  (`docs/interface/clipboard-selection`), so a session that opens the viewer mid-turn — a
  read-only command is answered in parallel with the turn (`docs/interface/busy-commands`) —
  can still be read *out of*: the whole point of looking at `task.md` is often to take a line
  of it somewhere else. Two things make it possible that a plain `tags: false` box could not
  offer: the document is written through `escapeTags()`, so the box parses tags and the band
  can be spliced into a line while what is drawn stays the file's own bytes, and the modal
  takes the keyboard as a lease but **gives the mouse back** (`unlockMouse()`), because
  blessed gates both input channels behind the one `lockKeys` flag.
- **The keys still stay out of the box beneath.** Giving the mouse back clears
  `screen.lockKeys`, which is the same flag blessed's *key* dispatcher reads, so without
  a second gate a keystroke — a `tab` byte included, since `\x09` is not a byte the
  widget excludes — fell through to the focused input box and was typed into a prompt
  hidden behind the modal. The host therefore raises the flag for the **one event** it
  sees while a modal holds the keyboard (`gateKeysForEvent()`), which restores the exact
  value it had on the microtask: the modal's own program listener has already answered
  the key, the box beneath stays empty, and the mouse is free again immediately.
- A front end with no screen (the line CLI, a bare tool call) gets the documents as plain
  lines instead, so `/task` is never a no-op.

## See also

- Implementation: `app/task-command.js`, `app/content-modal.js`, `app/commands.js`,
  `app/tui-surface.js`, `app/session-loop.js`
- The pair itself: `docs/agent/task-tracking`
- The commands that share the registry: `docs/interface/commands`
- Proof: `tests/task-viewer.test.js`
