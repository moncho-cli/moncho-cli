import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { resolveProjectPath } from './path-safety.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * The **PROFILE.md library**: the system prompt a sub-agent runs under
 * (`docs/context/subagents`).
 *
 * A child is not the orchestrator and must not answer as it. The runtime already defaults
 * the child's prompt to `''` — silence, never Moncho's — and this module supplies the real
 * text when a spawn names a profile: `investigate({ profile: 'investigator' })`.
 *
 * Two sources, consulted in this order and never a third:
 *
 *  1. the **project's own** profile — `.moncho/profiles/<name>.md` in the workspace. The
 *     `.moncho/` tree is the project-local agent state (gitignored), so a team can shape
 *     its investigators without touching the shipped install, and a profile is data rather
 *     than code.
 *  2. the **shipped** set — `config/profiles/<name>.md` in this install. A small, generic
 *     starting point (`investigator`, `verifier`) that works everywhere.
 *
 * Three rules are deliberate:
 *
 *  - **absence is silence.** A missing, empty or unreadable profile answers `''`, exactly as
 *    `utils/project-rules.js` and `config/maintainer-prompt.md` behave: a spawn that names a
 *    profile nobody wrote is *unprofiled*, not broken, and the request goes out as it did
 *    before this module existed.
 *  - **the name is sanitised, never trusted.** A profile name reaches here from the model's
 *    arguments, so it is reduced to one path segment before it touches the filesystem:
 *    `../` and a `/` are refused, because "read me a profile" must not become "read me any
 *    file in the tree".
 *  - **the text is bounded.** The child's prompt is re-sent on every call it makes, so a
 *    runaway profile is cut at `MAX_PROFILE_CHARS` and the cut is stated rather than
 *    silent — a rule the child believes it was given and never was is the failure mode.
 *
 * Pure over an injected filesystem seam (the two directories), so every rule is provable
 * on a temp tree with no network and no live install.
 *
 * @see docs/context/subagents
 */

/** Where the project's own profiles live, inside the gitignored state tree. */
export const PROJECT_PROFILE_DIR = '.moncho/profiles';

/** Where the shipped profiles live, inside this install's config. */
export const SHIPPED_PROFILE_DIR = path.join(__dirname, '..', 'config', 'profiles');

/** How much of a profile one child prompt may carry. */
export const MAX_PROFILE_CHARS = 8000;

/** The profiles shipped as a starting point, for discovery and the error messages. */
export const SHIPPED_PROFILES = Object.freeze([
  { name: 'investigator', summary: 'Reads and searches to answer one question, and reports what it found and where.' },
  { name: 'verifier', summary: 'Checks a claim against the code and reports whether it holds, with the evidence.' },
]);

/**
 * Whether a name is safe to turn into a single path segment: one segment, no traversal,
 * no separator. A blank name is unsafe too — it names nothing.
 */
export function isProfileName(name) {
  const value = String(name ?? '').trim();
  if (value === '') return false;
  if (value.includes('/') || value.includes('\\') || value.includes('..')) return false;
  // A profile name is a file stem, so it must still be one after `.md` is appended.
  return /^[A-Za-z0-9._-]+$/.test(value);
}

/** Flatten a name to the file stem it is: no extension, so `x` and `x.md` are one profile. */
export function profileStem(name) {
  const value = String(name ?? '').trim().toLowerCase();
  return value.endsWith('.md') ? value.slice(0, -3) : value;
}

/** Bound the text and say whether it was cut, so the caller can mark it. */
export function boundProfileText(text, maxChars = MAX_PROFILE_CHARS) {
  const body = String(text ?? '').trim();
  if (body === '') return { text: '', truncated: false };
  const cap = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : MAX_PROFILE_CHARS;
  if (body.length <= cap) return { text: body, truncated: false };
  return {
    text: `${body.slice(0, cap)}\n\n(...) this profile is longer than the ${cap} characters one child prompt may carry; the rest is not included.`,
    truncated: true,
  };
}

/**
 * Read one profile file, returning `''` for anything missing, empty or unreadable.
 *
 * A directory in the profile's place, an unreadable file and a missing one are all the
 * same answer: silence. This is a prompt source, not a resource the caller must guard.
 */
function readProfileFile(absolute) {
  try {
    const stat = fs.statSync(absolute);
    if (!stat.isFile() || stat.size === 0) return '';
    return fs.readFileSync(absolute, 'utf-8');
  } catch {
    return '';
  }
}

/**
 * Resolve a profile name to the text a child should run under.
 *
 * The project's own profile wins over the shipped one, so a team overrides a shipped
 * profile by naming a file the same thing. Anything that resolves to nothing answers `''`,
 * which the runtime already reads as "do not add a system prompt".
 *
 * @param {string} name the profile name (`investigator`, a project override, or any stem)
 * @param {object} [options]
 * @param {string} [options.projectDir] the project's profile directory (injectable for tests)
 * @param {string} [options.shippedDir] the install's profile directory (injectable for tests)
 * @returns {string} the profile text, or `''` when there is none (silence)
 */
export function resolveProfile(name, {
  projectDir = PROJECT_PROFILE_DIR,
  shippedDir = SHIPPED_PROFILE_DIR,
} = {}) {
  const stem = profileStem(name);
  if (!isProfileName(stem)) return '';

  // The project's own first, so an override shadows a shipped profile of the same name.
  const projectFile = safePath(projectDir, stem);
  if (projectFile) {
    const project = readProfileFile(projectFile);
    if (project !== '') return boundProfileText(project).text;
  }

  const shippedFile = safePath(shippedDir, stem, { resolve: false });
  if (shippedFile) {
    const shipped = readProfileFile(shippedFile);
    if (shipped !== '') return boundProfileText(shipped).text;
  }

  return '';
}

/**
 * The absolute file a name resolves to, or `null` when it cannot be placed safely.
 *
 * The project directory goes through the same sandbox every file tool uses
 * (`utils/path-safety.js#resolveProjectPath`), so a project profile can never be read from
 * outside the workspace. The shipped directory is this install's own, so it is joined
 * directly — but the stem is still one sanitised segment, so it cannot climb out.
 */
function safePath(dir, stem, { resolve = true } = {}) {
  const leaf = `${stem}.md`;
  try {
    if (resolve && String(dir).startsWith('.')) {
      // A project-relative directory: the sandbox decides, exactly as for a tool path.
      return resolveProjectPath(`${dir}/${leaf}`);
    }
    return path.join(dir, leaf);
  } catch {
    return null;
  }
}

/**
 * The system message a named profile contributes, or `null` when there is none.
 *
 * `null` is the absence the runtime already understands: no profile, no message, and the
 * child runs under the plain read-only instruction alone.
 *
 * @param {string} name
 * @param {object} [options] the two directories, for a test
 * @returns {{role: 'system', content: string}|null}
 */
export function profileMessage(name, options = {}) {
  const content = resolveProfile(name, options);
  return content === '' ? null : { role: 'system', content };
}

/** The shipped profiles that exist on disk right now, for a `--list`-style view. */
export function listShippedProfiles({ shippedDir = SHIPPED_PROFILE_DIR } = {}) {
  try {
    return fs.readdirSync(shippedDir)
      .filter((file) => file.endsWith('.md'))
      .map((file) => file.slice(0, -3))
      .sort();
  } catch {
    return [];
  }
}
