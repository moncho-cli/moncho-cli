import { spawnSync } from 'node:child_process';

import { secretWriteLevel } from '../config/constants.js';
import { maskSecretsDetailed } from './secret-mask.js';
import { resolveProjectPath } from './path-safety.js';

/**
 * The secret write gate: what the host says when a **write would put a credential into a
 * file git tracks**.
 *
 * The failure this exists for was found the hard way. A mask test held a real
 * `sk-or-v1-…` key as a fixture, nothing in the harness noticed, and the literal was
 * committed and pushed — a credential in a public history that no amount of masking at the
 * *read* boundary could undo, because the masking layer guards what leaves for the provider,
 * not what lands on disk. Without this gate the only place a secret was checked was the
 * moment it was about to be *sent*, which is one step too late for a file that has already
 * been written.
 *
 * Three decisions fix the shape of the rule:
 *
 *  - **Only a file git does not ignore is gated.** The agent's own state — `agent/`, `.env`,
 *    `.moncho*` — is gitignored by construction (`bin/lib/git.sh#ensure_local_excludes`), and
 *    a session save legitimately holds credentials-shaped text. The question is never "does
 *    this contain a secret" but "could this reach a commit".
 *  - **Only what the call *adds* is scanned.** `write_file` scans its `content`; `edit_file`
 *    scans the `replace` strings (or a patched diff's added lines), never the file's existing
 *    bytes. A file that already holds a fixture — the mask suite itself — stays editable,
 *    which is what makes the gate livable rather than something to route around.
 *  - **Only a *confident* match is a finding.** `sk-or-v1-…` and every other provider prefix
 *    in `utils/secret-mask.js#PROVIDER_RULES` is a credential whoever typed it, and a
 *    registered value is one the workspace named as its own. The entropy fallback is a
 *    *heuristic*, so it is ignored here: a caller knowingly keeping a high-entropy literal is
 *    making a judgement the host is in no position to overrule.
 *
 * The enforcement level is configured (`config/constants.js#secretWriteLevel`):
 *
 *  - `off`    — nothing is checked;
 *  - `advice` — the write is refused **once** and the model is told; the next attempt,
 *               whatever it carries, is accepted. One warning per flagged write: the model has
 *               been told, and the decision is its own (with the level, and with the user's
 *               standing instruction to never leave a credential in a tracked file, in view);
 *  - `block`  — the write is refused however many times it is sent.
 *
 * The `advice` memory is **host state, never a chunk** (the `utils/read-tracker.js` pattern):
 * it lives in this module's `Map`, costs no context and is not persisted, so a resumed session
 * starts having advised nothing — the safe direction, since a refusal needs a warn to exist.
 *
 * @see docs/context/secret-write-gate
 */

/** One remembered advice: the key of a write already warned about, so it is warned once. */
const advised = new Map();

/** True when the path is inside a git repository this module can ask about. */
function isTracked(relativePath) {
  // `check-ignore -q` means "no output, the exit status is the answer": 0 is *ignored*, which
  // is the good case — the bytes could never reach a commit.
  const ignored = spawnSync('git', ['check-ignore', '-q', '--', relativePath], {
    cwd: process.cwd(),
    stdio: 'ignore',
  });
  if (ignored.status === 0) return false;
  const inside = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: process.cwd(),
    stdio: 'ignore',
  });
  return inside.status === 0;
}

/** The findings of one payload: the confident matches, deduplicated by digest and rule. */
function scanPayload(text) {
  // The live registry is deliberately *not* overridden here: a value the workspace registered
  // as its own (`.env`) is the clearest credential there is, so it counts as a finding.
  const { matches } = maskSecretsDetailed(String(text ?? ''));
  const seen = new Map();
  for (const match of matches) {
    if (!match.confident) continue;
    const key = `${match.rule}:${match.digest}`;
    if (!seen.has(key)) seen.set(key, { rule: match.rule, digest: match.digest, length: match.length });
  }
  return [...seen.values()];
}

/** Every string an edit call would add to the file, so only the added bytes are scanned. */
export function addedTextOfCall(tool, args = {}) {
  if (tool === 'write_file') return [typeof args.content === 'string' ? args.content : ''];
  if (tool !== 'edit_file') return [];

  if (typeof args.patchStr === 'string' && args.patchStr.trim() !== '') {
    // A pasted diff: the added lines are what lands in the file. `+++`/`---` headers are
    // framing, not content, and a line that only removes bytes adds none.
    return args.patchStr
      .split('\n')
      .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
      .map((line) => line.slice(1));
  }

  const edits = Array.isArray(args.edits) && args.edits.length > 0
    ? args.edits
    : [{ replace: args.replace }];
  return edits.map((edit) => (typeof edit?.replace === 'string' ? edit.replace : ''));
}

/**
 * The refusal for a write that would carry a confident secret into a tracked file, or `null`.
 *
 * @param {object} options
 * @param {string} options.tool the calling tool (`write_file` or `edit_file`)
 * @param {string} options.path the project-relative path the call names
 * @param {Array<string>} options.added the strings the call would add
 * @param {string} [options.level] the configured level; defaults to the live switch
 * @returns {object|null} the structured refusal, or `null` to let the write through
 */
export function secretWriteRefusal({ tool = '', path = '', added = [], level = secretWriteLevel() } = {}) {
  if (level === 'off') return null;
  if (typeof path !== 'string' || path.trim() === '') return null;

  // The path is resolved purely as a *shape* test: a path outside the project, an absolute
  // one or a `..` traversal is not this gate's question, and the sandbox answers it for the
  // tools that call here. Nothing is read from disk by this resolution, and a refusal to
  // resolve is a refusal to guess — never a reason to let the write through.
  let relative;
  try {
    resolveProjectPath(path);
    relative = path.replace(/\\/g, '/');
  } catch {
    return null;
  }
  if (!relative || relative.startsWith('..')) return null;
  if (!isTracked(relative)) return null;

  const findings = added.flatMap((text) => scanPayload(text));
  if (findings.length === 0) return null;

  const key = `${tool}:${relative}:${findings.map((f) => `${f.rule}:${f.digest}`).sort().join(',')}`;
  const alreadyAdvised = advised.has(key);

  if (level === 'advice' && alreadyAdvised) return null;
  advised.set(key, true);

  return {
    status: 'error',
    code: 'SECRET_IN_TRACKED_FILE',
    message: `${relative} is tracked by git, and this write would put a credential in it`
      + ` (${findings.map((f) => `${f.rule} fp=${f.digest}`).join(', ')}).`
      + ' A secret written to a tracked file is committed and pushed — masking at the read'
      + ' boundary cannot undo that.',
    guidance: level === 'block'
      ? 'This write is refused. Take the credential out of the payload and add it to the'
        + " workspace's own gitignored file (`.env` for the agent's own credentials) instead,"
        + ' then write the code that reads it.'
      : 'This is a warning, not a block: if the payload really is a fixture — a synthetic'
        + ' value a test needs — send the write again and it will go through. If it is a real'
        + ' credential, take it out and put it in the gitignored `.env` instead.',
    level,
    path: relative,
    findings,
  };
}

/** Forget every warning (a new session, and the tests' own isolation). */
export function resetSecretWriteAdvice() {
  advised.clear();
}
