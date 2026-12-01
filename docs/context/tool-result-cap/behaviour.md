# Context — the tool-result cap

A tool result becomes a `tool` chunk, and that chunk is **re-sent on every following call of
the session**. One enormous result is therefore not paid for once: it is paid for for the
rest of the conversation, and it can force a compaction that throws away everything else.
`run_bash` and `blob` bound what they return; a result any other tool produces has no bound
at all, and the failure there is not a bad tool but a bulky answer. This spec fixes the
bound, the shape a capped result takes, and the one seam that applies it.

## The bound is on the model's copy, not on the reader's

The transform is **model-facing only**, exactly like secret masking
(`docs/context/secret-masking`), and for the same reason: the user's terminal is not the
problem.

- `capModelResult()` (`utils/result-cap.js`) returns the bounded text; the tool's own return
  value is never rewritten. `utils/tool-loader.js` hands that value to the reader's echo
  (`app/tool-echo.js`) before the batch sees it, so the transcript still shows the whole
  result the user asked to see.
- The whole body stays in the capture store (`utils/capture-store.js`), which is in memory
  and short-lived — the same store `run_bash` already uses (`docs/agent/command-capture`) —
  and the capped text names its handle.
- The model reaches the rest with `read_capture`, which already pages and scans a handle, so
  a capped result is not a lost one: it is a result with its head shown and its body one
  call away.

## The shape is preserved where it matters

A capped result is not cut mid-value into text that no longer parses:

- **A JSON result** — the convention across `tools/` (`docs/agent/tool-call-contract`) —
  comes back as a JSON object: its verdict fields (`status`, `code`, `path`, `action`) are
  kept, and it gains `truncated: true`, a `result_capture` handle, `originalChars`,
  `previewChars` and a `preview`. So `toolResultFailed()` still reads the failure and the
  model still reads the call's verdict, which is the part that decides what it does next.
- **Anything else** comes back as a document: the head verbatim, a
  `…[N chars after — truncating, see the capture]` marker in the same register as
  `utils/file-hint.js#truncationMarker`, then the `result_capture` line and the hint.
- `RESULT_PREVIEW_CHARS` (2000) is how much of the head every capped result keeps, whatever
  the ceiling: enough for a stack trace's first frames, a test failure's header or a file's
  opening, which is usually the part that was wanted.

## The bound fails open, never closed

A bound that would *lose* bytes is worse than no bound, so every path that cannot hold the
body returns the whole result instead:

- no capture sink wired (`reason: "no-capture-store"`),
- a capture that throws (`reason: "capture-failed"`),
- a capture that answers no usable handle (`reason: "capture-failed"`).

`normalizeModelResultCap()` reads the configured ceiling the same forgiving way the other
knobs do: unset falls back, junk falls back rather than silently removing the bound, and the
`0` / `off` / `none` / `unlimited` spellings are the documented way to remove it.

## One seam applies it

- `modelFacingResult()` (`app/tool-batch.js`) is where a result stops being a tool's return
  value and becomes context, so this is the one place every result passes through and a tool
  added later is covered without knowing the bound exists.
- **Masking runs first.** The capture therefore holds the *masked* text, so a body the model
  pages back is exactly what it was shown — never a route around the masker.
- **The control channel is skipped.** `detectCompactionRequest()` is read from the raw result
  and the payload is handed over untouched: `COMPACTION_REQUESTED` is an instruction, not
  data, and a capped instruction stops being one.
- The batch that a capped result rides keeps its shape: one `tool` chunk per call, still
  inside the `<tool-multicall result>` envelope (`docs/agent/tool-multicall`), so the
  provider's call/result pairing is untouched.

## The ceiling

`MODEL_RESULT_MAX_CHARS` (`config/constants.js`) is the ceiling, **100000 characters** by
default — roughly 25k tokens, under a quarter of the smallest sensible window and above every
ordinary result — and configurable through the environment. It is deliberately a *character*
count rather than a line count: the cost being bounded is the tokens the chunk adds to every
subsequent request, and a character count is the honest measure of that.
