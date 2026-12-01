# Context — the secret write gate

The masking layer (`docs/context/secret-masking`) guards what **leaves** for the provider. It
does not guard what **lands on disk**, and that gap was found the hard way: a mask test held a
real `sk-or-v1-…` key as a fixture, nothing noticed, and the literal was committed and pushed.
A credential in a public history is past undoing — no amount of masking at the read boundary
reaches it. This spec fixes the rule that closes the gap; the implementation is linked below.

## Only a file git does not ignore is gated

The agent's own state is gitignored by construction (`bin/lib/git.sh#ensure_local_excludes`):
`agent/`, `.env`, `.moncho*`. A session save legitimately holds credentials-shaped text, and a
scratch file under `agent/` is not going anywhere. So the question the gate asks is never "does
this contain a secret" but **"could this reach a commit?"** — answered by
`git check-ignore -q` (`utils/secret-write-guard.js#isTracked`). A path git ignores is passed
through untouched, whatever it carries.

## Only what the call *adds* is scanned

A write is judged by the bytes it would put in the file, never by the file's existing contents:

- `write_file` scans its `content`;
- `edit_file` scans the `replace` strings of its edits, or a pasted diff's **added** lines
  (never its `+++`/`---` framing headers).

This is what keeps the gate livable. The mask suite holds fixtures by design, so an edit that
does not touch them — renaming a constant, changing the prose around one — is not refused merely
because a fixture lives in the same file. Removing a secret adds none, so a cleanup is never
blocked by the thing it is cleaning up.

## Only a *confident* match is a finding

The gate reuses the masker's own detection and keeps the matches the masker itself calls
confident (`utils/secret-mask.js#maskSecretsDetailed`, the `confident` flag):

- a **provider prefix** (`PROVIDER_RULES` — `sk-or-v1-…`, `AKIA…`, `ghp_…`, a PEM block, …) is
  a credential whoever typed it, and the prefix *is* the evidence;
- a **registered value** is one the workspace named as its own (`.env`), which is the clearest
  credential there is;
- the **entropy fallback is not**. It is a heuristic that fires on a long random-looking run, so
  a caller knowingly keeping one is making a judgement the host is in no position to overrule.

## The enforcement level is configured

`SECRET_WRITE_LEVEL` (`config/constants.js#secretWriteLevel`), read when the write is asked
rather than once at import:

| Level | Behaviour |
| ----- | --------- |
| `off` | nothing is checked, exactly as before the gate existed |
| `advice` (default) | the write is refused **once** and the model is told; the next attempt, whatever it carries, is accepted |
| `block` | the write is refused however many times it is sent |

`advice` is **one warning per flagged write**, and that is the whole of it: the model has been
told, and the decision is its own — a synthetic fixture a test needs is a legitimate reason to
send the same write twice. The memory of what was already advised is keyed by the tool, the
resolved path and the findings, and it is **host state, never a chunk** (the
`utils/read-tracker.js` pattern): it costs no context and is not persisted, so a resumed session
starts having advised nothing — the safe direction, since a refusal needs a warning to exist.

## The refusal

A finding is refused with the code `SECRET_IN_TRACKED_FILE`, and the body names the path, the
rule and the **fingerprint** — never the value, because the refusal is itself a string that
enters the conversation. The guidance says what the model is being asked to do: at `block`, take
the credential out and put it in the workspace's own gitignored `.env`; at `advice`, re-send the
write if the payload really is a fixture, and take it out if it is not. A write that is refused
leaves **nothing** behind: the check runs before `writeFileVerified`, so the bytes never land.

## Scope

The gate guards the two writers that can put arbitrary bytes in a file: `write_file` and
`edit_file`. It is not a pre-commit hook and not a history scanner — it cannot see a secret a
human committed, which is exactly what happened the first time. What it does guarantee is that
the *agent* never writes one into a tracked file at all.

## See also

- Implementation: `utils/secret-write-guard.js`, `tools/write_file.js`, `tools/edit_file.js`,
  `utils/secret-mask.js`, `config/constants.js`
- The layer it reuses and the leak it answers: `docs/context/secret-masking`
- Proof: `tests/secret-write-gate.test.js`, `tests/secret-mask.test.js`
