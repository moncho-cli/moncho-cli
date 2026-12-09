# Agent — the comment budget

A comment says **why**, never **what** (`CONTRIBUTING.md` §Style). The failure this guards
against is **drift**: a model reads its own long comments on the next call and writes
longer ones, so the share of comment to code grows turn after turn. A ceiling makes that
growth measurable, and the ceiling is configured because the right share is a project's
decision.

## The knob

| Variable | Default | Meaning |
| -------- | ------- | ------- |
| `COMMENT_RATIO` | `1.0` | Comment lines as a share of code lines, above which a file is telling a story. |

- The value is **normalised**: a fraction (`0.5`), a percentage (`50`) and a percentage
  with the sign (`50%`) all mean the same; anything else — empty, zero, negative,
  unparseable — falls back to the default. A broken environment variable must never be
  able to remove the ceiling. This is the same forgiving shape every other knob in the
  project has (`config/constants.js#toRatio`).
- The ratio is a **ceiling, not a target**. A file that reaches it is a file whose comments
  have started to explain rather than to warn.

## How a file is measured

`utils/comment-budget.js#measureComments` is **pure** — it reads text and answers a count,
touching no filesystem — so the same function backs the prompt rule and any report:

- a **comment line** carries only comment text: a `//` line, or a line inside a block
  comment;
- a **code line** carries code, *even when it ends in a comment* — the remark is not what
  makes a file hard to read, and counting it as comment would let a file hide its density
  behind one-liners;
- **blank lines** are neither.

## Where the model reads it

The rule is **prose in the agent prompt** (`config/prompt.md` §3.5): the model is the one
who writes the files, so the model is the one who has to know the budget. The prompt
carries one **placeholder**:

- `{{COMMENT_RATIO}}` — the configured ratio, rendered as a percentage.

The provider receives the **rendered** prompt: `api/ollama.js#loadSystemPrompt` reads the
file and renders the configured ratio into it, beside the file size budget. So the model
always reads the ratio that is actually in force, and the prompt file and the configuration
cannot drift apart.

Three rules keep the rendering honest, the same three the file size budget uses:

- a prompt with **no** placeholder is returned unchanged, byte for byte;
- **every** occurrence is replaced;
- a placeholder that **survived** the rendering is a failure that is *reported*
  (`logEvent('error', 'provider', …)`), never silently shipped.

## The gate

`make comments` (`scripts/comment-report.mjs`) measures the code realm with the same pure
function the prompt rule uses and reports the files over the ratio, worst first. It is a
**ratchet**, not a cleanup mandate: the tree already carries files over the ratio, so an
absolute threshold would be red from the first run and gate nothing.
`scripts/comment-baseline.json` records what was over when the gate was introduced, and
`utils/comment-budget.js#commentRegressions` fails only on a **regression** — a file newly
over the ratio, or one grown worse than its baseline. So the debt stays visible and the
creep is refused. `--write-baseline` re-records the baseline after a deliberate cleanup.

## What it is not

- **Not enforced by code.** The budget is a rule the model follows, not a limit the harness
  refuses to cross: a file the model wrote is a file the model wrote, and refusing the
  write would cost the user their work. This is the same bargain as the file size budget
  (`docs/agent/file-size-budget`).
- **Not a style police.** It does not judge a comment's content; it only makes the share of
  prose visible so drift can be seen and cut back.

## See also

- Implementation: `utils/comment-budget.js`, `config/constants.js`, `api/ollama.js`,
  `config/prompt.md`
- Proof: `tests/comment-budget.test.js`
- Sibling: `docs/agent/file-size-budget`
