# Interface — the line CLI

Without a pty (the detached `./start.sh start` run, a piped stdin, or any non-TTY
stdout) the agent falls back to a plain line-based chat on readline. This spec
fixes that surface; the implementation is linked below.

## The surface

- `createCLI()` returns `{ rl, question, exit, choose, confirm, close }`.
- `question(prompt)` arms a single pending question and resolves with the user's
  answer. Only one is pending at a time, which is what makes `exit()` meaningful.
- `exit()` settles an **armed** question with the `exit` sentinel — the host loop
  treats it exactly like the user typing `exit` — and returns `true`. When nothing
  is armed it returns `false` and changes nothing, so the caller can tell the
  difference and avoid latching a dead state (see `docs/interface/interrupt-controls`).
- `close()` releases the readline interface.
- `choose(labels, { title })` prints a numbered list and reads the number back — the
  line-CLI counterpart of the TUI picker modal (`docs/interface/commands`). A label may
  arrive **painted** (a session row carries blessed tags, `app/session-row.js`) and this
  front end draws nothing, so `choiceLines()` strips the markup: a row reads as its plain
  text here rather than showing `{bold}` as the word `bold` in braces.
- `confirm(question)` resolves `true` only for an explicit yes, the same contract the
  TUI's confirm carries, so `/ref` asks the same question on either front end.

## Relationship to the TUI

- The TUI deliberately exposes a `createCLI()`-compatible question/exit surface, so
  the host loop is front-end agnostic: it asks `cli.question(...)` and reacts to the
  `exit` sentinel the same way either way.
- **There is no queue bar here.** The pending-message queue
  (`docs/interface/message-queue`) belongs to the TUI: readline buffers what is
  typed while a turn runs and hands it to the next `question()`, and `nextPrompt()`
  is called without a `dequeue`, so the front end is the only source of prompts.
  The difference is stated, not hidden.
- **There is no notice overlay here either.** The transient notices
  (`docs/interface/notice-overlay`) belong to the TUI, which has a floating box
  near the top of the screen; the line CLI has no widget to float one over, so
  `main.js` prints each notice as a `[<kind>] <text>` line instead. The
  information is the same — a recovered provider attempt is reported and then
  stops being reported — only the place differs.
- Choosing between them is a single decision at startup: a TTY gives the TUI,
  otherwise the line CLI. No other module needs to know which one is active.

## Rendering

- In the line CLI, `log()` is `console.log`, so tool results, intents, context
  usage and compaction notices are printed as plain lines. The one place markup is
  dropped is a **picker label**: a session row arrives painted and this front end
  draws nothing, so `choiceLines()` strips it to the plain row rather than printing
  a blessed tag as a word in braces.

## See also

- Implementation: `app/cli.js`, `main.js`
- Spec of the key handling: `docs/interface/interrupt-controls`
- Proof: `tests/interrupt-controls.test.js`
