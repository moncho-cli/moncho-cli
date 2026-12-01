/**
 * Best-effort, deterministic masking of secret-looking values in text.
 *
 * A tool result is the one place where the contents of the workspace become model
 * context. `blob .` on a checkout hands back its `.env`, `grep` walks a config
 * directory, `run_bash` echoes whatever a command printed — and any of those can carry
 * a live credential to the provider. This module is the filter that sits on that
 * boundary, and it is deliberately the *only* one: masking at one choke point cannot
 * be forgotten by the next tool someone adds.
 *
 * ## What "deterministic" buys
 *
 * The mask is derived from the **value**, never from a counter or a mapping table:
 *
 *     «REDACTED:<rule>:<sha256(value)[0..8]>:<length>»
 *
 * So the same secret masks to the same token on every read, in every batch, in every
 * session, and the model can still tell that two occurrences are the *same* credential
 * without seeing either. There is no state to keep in order, so nothing depends on what
 * was scanned before. And masking is idempotent — masked text re-masks to itself —
 * which is what makes a second pass at the boundary safe.
 *
 * The value is **not recoverable** from the mask, and that is deliberate. Reversible
 * placeholders exist so a gateway can rehydrate for an end user; here there is no end
 * user, and rehydration would keep the plaintext in the very process the model drives.
 *
 * ## Best effort, and its limits
 *
 * Detection is layered, most-certain first:
 *
 *  1. **`denied` values** — exact strings registered by the caller from the workspace's
 *     own secret sources. The only layer that is *certain*, and the only one that
 *     catches a short, low-entropy secret.
 *  2. **provider prefixes** — `sk-`, `ghp_`, `AKIA`, `xoxb-`, PEM blocks, JWTs, URLs
 *     with inline credentials. High precision, cheap.
 *  3. **the context-keyed generic rule** (gitleaks' `generic`) — a keyword near an
 *     assignment operator.
 *  4. **an entropy fallback** — Shannon entropy over a long, base64-shaped run, for the
 *     secrets that have no known format at all.
 *
 * A secret that is short, has no keyword beside it and is not a registered value is
 * indistinguishable from prose, and is **not** caught. Masking is also not access
 * control: a tool that can read a file can still read a secret. What this reduces is
 * *accidental* transit, which is the threat it is aimed at.
 *
 * Layers 3 and 4 are heuristics and they are the noisy ones, so the **allowlist applies
 * to them alone**: a placeholder word or a template reference must not be masked, but a
 * value that matched a known provider prefix is masked even if it happens to look like
 * one. An allowlist wide enough to silence `AKIA…` would be the allowlist that leaks.
 *
 * Pure string work — no `fs`, no network, no terminal — so the whole rule is unit tested
 * on plain strings (`tests/secret-mask.test.js`).
 */

import { createHash } from 'node:crypto';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** A boolean env knob, read the way `config/constants.js` reads its own: blank is unset. */
function envFlag(name, fallback) {
  const raw = String(process.env[name] ?? '').trim();
  if (raw === '') return fallback;
  return /^(?:1|true|yes|on)$/i.test(raw);
}

/** A numeric env knob; anything unparseable or out of range falls back rather than throws. */
function envNumber(name, fallback, { min = -Infinity, max = Infinity } = {}) {
  const raw = String(process.env[name] ?? '').trim();
  if (raw === '') return fallback;
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

/** The whole filter is on by default; `SECRET_MASK=0` turns it off for a debugging session. */
export const MASK_ENABLED = envFlag('SECRET_MASK', true);

/**
 * Shannon entropy a base64-shaped run must reach to be treated as a secret.
 *
 * 4.0 rather than the 4.5 a sliding window uses, because the score here is taken over
 * the whole run: a 24-character key is diluted by its own length, and the structural
 * check below (`looksRandom`) is what keeps ordinary prose out.
 */
export const ENTROPY_THRESHOLD = envNumber('SECRET_MASK_ENTROPY', 4.0, { min: 1, max: 8 });

/** A run shorter than this is too easy to hit by accident; longer than the max is a blob. */
export const ENTROPY_MIN_RUN = 20;
export const ENTROPY_MAX_RUN = 512;

/**
 * Bare hex runs are **off by default**, and this is a deliberate trade rather than an
 * oversight. In this workspace a 40- or 64-character hex string is overwhelmingly a git
 * object id or a content hash — things the agent needs verbatim to do its work — while a
 * secret in that shape is rare. Masking them by default would break more than it
 * protects, so the layer is a knob: `SECRET_MASK_HEX=1` turns it on.
 */
export const HEX_RUNS_ENABLED = envFlag('SECRET_MASK_HEX', false);

/** A registered value shorter than this is not masked: masking `1` would gut every read. */
export const MIN_DENIED_LENGTH = 8;

/** The mask's own framing. The guillemets are not in any scanned charset, so it cannot nest. */
export const MASK_PREFIX = '«REDACTED:';
export const MASK_SUFFIX = '»';

// ---------------------------------------------------------------------------
// Entropy
// ---------------------------------------------------------------------------

/**
 * Shannon entropy of a string, in bits per character.
 *
 * This is the one signal that survives a secret whose format nobody anticipated, which is
 * why the fallback layer is built on it — but it is a **weak** signal on short strings,
 * and the honest number matters: a 130-character English sentence scores around 4.2,
 * *above* the threshold, because it holds few characters and most of them appear once.
 * Entropy only becomes discriminating over a long, space-free run, which is exactly why
 * the fallback layer also demands 20+ characters from a key's alphabet and a digit beside
 * a letter. On its own it would mask prose.
 */
export function shannonEntropy(value) {
  const text = String(value ?? '');
  if (text.length === 0) return 0;
  const counts = new Map();
  for (const ch of text) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / text.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/**
 * True when a run has the *shape* of a key rather than the shape of a path or a word.
 *
 * A digit beside a letter, or a case change, is what a credential almost always has and
 * what `docs/agent/tool-multicall/behaviour` does not. It is a cheap structural gate that
 * does more for precision than raising the entropy threshold does.
 */
/**
 * True when a run has the *shape* of a key rather than the shape of an identifier.
 *
 * A digit beside a letter is what a credential almost always has and what a camel-cased
 * identifier almost never does. Demanding **both** is what keeps this layer off
 * `getUserAuthenticationTokenFromCache`, a 36-character run that a case-change test alone
 * would happily call a secret. The cost is the digit-free key, which the prefix layer and
 * the denylist are there to catch; the saving is every long identifier in the tree.
 */
export function looksRandom(run) {
  const text = String(run ?? '');
  return /[0-9]/.test(text) && /[A-Za-z]/.test(text);
}

// ---------------------------------------------------------------------------
// The allowlist — heuristics only
// ---------------------------------------------------------------------------

/**
 * Values that look like secrets to a heuristic and are not secrets.
 *
 * These are checked against layers 3 and 4 **only**. A confident match (a registered
 * value, a known provider prefix) is masked whatever it resembles, because the failure
 * modes are not symmetric: a false positive costs the agent a line of context, a false
 * negative ships a credential to a provider.
 */
const ALLOWLIST = [
  /^«REDACTED:/,                                        // our own output, never re-masked
  /^(?:redacted|changeme|change_me|placeholder|example|dummy|fake|sample|todo)$/i,
  /^(?:true|false|null|undefined|none|nan|infinity)$/i,
  /^[0-9]+$/,                                           // a bare number is not a secret
  /^(.)\1+$/s,                                          // one character, repeated
  /^\$\{[^}]*\}$/,                                      // ${VAR}
  /^\$[A-Za-z_][A-Za-z0-9_]*$/,                         // $VAR
  /^\{\{[^}]*\}\}$/,                                    // {{var}}
  /^<[A-Za-z_][A-Za-z0-9_]*>$/,                         // <VAR>
  /^%[A-Za-z_][A-Za-z0-9_]*%$/,                         // %VAR%
  /^(?:process\.env|os\.environ|import\.meta\.env)/i,   // a reference, not a value
];

/** True when a heuristic match is a known-benign shape and must be left alone. */
export function isAllowlisted(value) {
  const text = String(value ?? '');
  if (text === '') return true;
  return ALLOWLIST.some((pattern) => pattern.test(text));
}

// ---------------------------------------------------------------------------
// The rule catalog
// ---------------------------------------------------------------------------

/**
 * Formats that identify a credential by itself, with no context needed.
 *
 * Every one of these is a `confident` rule: the prefix *is* the evidence. The order
 * matters only for readability — overlaps are resolved by position and length below, so
 * a longer rule beating a shorter one at the same offset does not depend on this list.
 */
const PROVIDER_RULES = [
  {
    id: 'private-key',
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  },
  { id: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  // user:password inside a URL. The lookbehind anchors it to a scheme so a bare
  // `foo:bar` in prose is not a match.
  { id: 'url-credentials', pattern: /(?<=[a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+(?=@)/gi },
  { id: 'openrouter-key', pattern: /\bsk-or-v1-[A-Za-z0-9]{32,}\b/g },
  { id: 'anthropic-key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { id: 'openai-key', pattern: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  { id: 'oc-key', pattern: /\boc_sk_[A-Za-z0-9_-]{16,}\b/g },
  { id: 'github-token', pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b/g },
  { id: 'github-pat', pattern: /\bgithub_pat_[A-Za-z0-9_]{60,}\b/g },
  { id: 'aws-access-key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: 'slack-token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { id: 'slack-webhook', pattern: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/g },
  { id: 'google-api-key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { id: 'gitlab-token', pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
  { id: 'npm-token', pattern: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { id: 'sendgrid-key', pattern: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/g },
  { id: 'huggingface-token', pattern: /\bhf_[A-Za-z0-9]{34}\b/g },
  { id: 'digitalocean-token', pattern: /\bdop_v1_[a-f0-9]{64}\b/g },
  { id: 'stripe-key', pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
  { id: 'square-token', pattern: /\bsq0atp-[A-Za-z0-9_-]{22}\b/g },
];

/**
 * The generic rule: a secret named by its context.
 *
 * Adapted from gitleaks' `generic` — a keyword, an assignment operator, then the value
 * as a capture group. The value is what gets masked; the keyword and operator stay, so
 * the agent still reads `OPENAI_API_KEY = «REDACTED:…»` and knows what it was looking at.
 *
 * The entropy gate on the captured value is what keeps this from firing on every
 * `key = "some-long-identifier"` in the tree.
 */
const GENERIC_RULE = {
  id: 'generic',
  minEntropy: 3.5,
  // The same shape gate the entropy layer uses, and for the same reason: a digit beside a
  // letter is what a credential has and what `authenticationHeaderValue` does not. Without
  // it this rule masks every long camelCased value assigned in the tree. A digit-free
  // secret is left to the prefix layer and the denylist, which are the certain ones.
  requireRandom: true,
  // No leading `\b` on the keyword, and that is deliberate: a keyword is very often a
  // *suffix* of a camelCase identifier, so `clientSecret = "…"` must still match, and a
  // word boundary in front of `secret` would skip it. The pattern starts the match at the
  // keyword and lets the prefix stay readable, which is why the mask lands on the value.
  pattern:
    /(?:access|auth|api|credential|creds|key|passwd|password|secret|token)[A-Za-z0-9_.-]{0,20}[ \t'"]{0,3}(?:=|>|:=|::=|\|\||:|=>|\?=|,)[`'"\s=]{0,5}([A-Za-z0-9_.=+-]{10,150}|[a-z0-9][a-z0-9+/]{11,}={0,3})/gi,
  group: 1,
};

/** A base64-shaped run: the alphabet a key is drawn from, long enough to be one. */
const ENTROPY_RUN = /[A-Za-z0-9+/=_-]{20,512}/g;

/** The mask we emit, matched so an already-masked span is never scanned again. */
const MASK_SPAN = /«REDACTED:[^»]*»/g;

// ---------------------------------------------------------------------------
// Candidate collection
// ---------------------------------------------------------------------------

/** `[start, end]` pairs for every occurrence of `pattern` in `text`. */
function spansOf(text, pattern) {
  const spans = [];
  const re = new RegExp(pattern.source, pattern.flags);
  let match;
  while ((match = re.exec(text)) !== null) {
    if (match[0] === '') {
      re.lastIndex += 1;
      continue;
    }
    spans.push([match.index, match.index + match[0].length]);
  }
  return spans;
}

/**
 * Every occurrence of every registered value.
 *
 * Exact string search rather than a pattern, because the registered values are known
 * secrets: matching them is certain, and a regex built from one would be a small
 * injection surface for no benefit.
 */
function deniedCandidates(text, denied) {
  const found = [];
  for (const raw of denied) {
    const value = String(raw ?? '');
    if (value.length < MIN_DENIED_LENGTH) continue;
    let index = text.indexOf(value);
    while (index !== -1) {
      found.push({ start: index, end: index + value.length, value, rule: 'denied', confident: true, priority: 4 });
      index = text.indexOf(value, index + value.length);
    }
  }
  return found;
}

/** Matches for one catalog rule, resolved through the `d` flag so a capture's offsets are exact. */
function ruleCandidates(text, rule, confident, priority, order = 0) {
  const found = [];
  const flags = rule.pattern.flags.includes('d') ? rule.pattern.flags : `${rule.pattern.flags}d`;
  const re = new RegExp(rule.pattern.source, flags);
  const group = rule.group ?? 0;
  let match;
  while ((match = re.exec(text)) !== null) {
    if (match[0] === '') {
      re.lastIndex += 1;
      continue;
    }
    const value = match[group] ?? match[0];
    const [start, end] = match.indices?.[group] ?? [match.index, match.index + match[0].length];
    if (value === '') continue;
    if (rule.minEntropy != null && shannonEntropy(value) < rule.minEntropy) continue;
    if (rule.requireRandom && !looksRandom(value)) continue;
    found.push({ start, end, value, rule: rule.id, confident, priority, order });
  }
  return found;
}

/** Long, random-looking runs — the layer that catches what no format describes. */
function entropyCandidates(text, hexRuns) {
  const found = [];
  const re = new RegExp(ENTROPY_RUN.source, 'g');
  let match;
  while ((match = re.exec(text)) !== null) {
    const run = match[0];
    if (run.length < ENTROPY_MIN_RUN || run.length > ENTROPY_MAX_RUN) continue;
    if (/^[0-9a-f]+$/i.test(run)) {
      if (!hexRuns || run.length < 32 || shannonEntropy(run) < 3.0) continue;
      found.push({ start: match.index, end: match.index + run.length, value: run, rule: 'hex-run', confident: false, priority: 1 });
      continue;
    }
    if (!looksRandom(run) || shannonEntropy(run) < ENTROPY_THRESHOLD) continue;
    found.push({ start: match.index, end: match.index + run.length, value: run, rule: 'entropy', confident: false, priority: 1 });
  }
  return found;
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

/**
 * Drop the candidates that lose to another, leaving a set that can be spliced in order.
 *
 * The sort is the whole determinism argument for overlaps, and it orders by
 * **specificity, not by where the rules happened to be collected**: a registered value
 * first, then a confident provider match, then the generic rule, then the entropy
 * fallback. A match earlier in the text wins over a later one at the same priority, a
 * longer match wins at the same offset, and **the catalog's own order decides** a match of
 * the identical span — because two provider rules can both match the same credential
 * (`sk-or-v1-…` satisfies the OpenRouter rule and the looser `sk-…` one), and the more
 * specific rule is the one listed first. Sorting by rule id there would report
 * `openai-key` for an OpenRouter credential: a mask that is still correct, but names the
 * wrong provider. The rule id is only the final tiebreak.
 */
function resolveCandidates(candidates, protectedSpans) {
  const sorted = [...candidates].sort(
    (a, b) =>
      (b.priority ?? 0) - (a.priority ?? 0) ||
      a.start - b.start ||
      b.end - a.end ||
      (a.order ?? 0) - (b.order ?? 0) ||
      String(a.rule).localeCompare(String(b.rule)),
  );
  const kept = [];
  let cursor = 0;
  for (const candidate of sorted) {
    if (candidate.start < cursor) continue;
    if (protectedSpans.some(([start, end]) => candidate.start < end && candidate.end > start)) continue;
    kept.push(candidate);
    cursor = candidate.end;
  }
  return kept;
}

/**
 * The stable fingerprint of one value: the first 8 hex characters of its SHA-256.
 *
 * Eight characters is 32 bits, which is ample for *distinguishing* the handful of
 * credentials a workspace holds — and being derived from the value alone, it is what
 * lets the model see that two occurrences are the same secret without seeing either.
 */
export function fingerprint(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex').slice(0, 8);
}

/** The mask for one value: stable, comparable across reads, and not reversible. */
export function maskFor(rule, value) {
  return `${MASK_PREFIX}${rule}:${fingerprint(value)}:${String(value).length}${MASK_SUFFIX}`;
}

/** Splice the masks into the text, in position order. */
function applyMasks(text, spans) {
  let out = '';
  let cursor = 0;
  for (const span of spans) {
    out += text.slice(cursor, span.start) + maskFor(span.rule, span.value);
    cursor = span.end;
  }
  return out + text.slice(cursor);
}

// ---------------------------------------------------------------------------
// The registry of known values
// ---------------------------------------------------------------------------

/**
 * Values known to be secret, registered by the caller at startup from the workspace's own
 * sources (`.env` and friends). Kept sorted so the layer is order-independent: the set of
 * masks a text produces must not depend on the order values were registered in.
 */
const registry = new Set();

/** Register one known-secret value; too-short values are ignored rather than trusted. */
export function addDeniedValue(value) {
  const text = String(value ?? '');
  if (text.length >= MIN_DENIED_LENGTH) registry.add(text);
}

/** Replace the registry wholesale, from an iterable of values. */
export function setDeniedValues(values) {
  registry.clear();
  for (const value of values ?? []) addDeniedValue(value);
}

/** The registered values, sorted — the deterministic view the filter scans with. */
export function deniedValues() {
  return [...registry].sort();
}

// ---------------------------------------------------------------------------
// The filter
// ---------------------------------------------------------------------------

  /**
   * Mask the secrets in `text`, reporting what was masked.
   *
   * `options.denied` overrides the registry for one call and `options.hex` overrides the
   * bare-hex-run knob, which is what makes the function pure enough to test: same text
   * plus the same deny set gives the same result, always, with no process-wide state
   * involved in the answer.
   *
   * @returns {{ text: string, matches: Array<{ rule: string, digest: string, length: number, confident: boolean }> }}
   */
  export function maskSecretsDetailed(text, options = {}) {
    const input = typeof text === 'string' ? text : String(text ?? '');
    const empty = { text: input, matches: [] };
    if (!MASK_ENABLED || options.enabled === false || input === '') return empty;

    const denied = options.denied ?? deniedValues();
    const hexRuns = options.hex ?? HEX_RUNS_ENABLED;
    const protectedSpans = spansOf(input, MASK_SPAN);

    const candidates = [
      ...deniedCandidates(input, denied),
      ...PROVIDER_RULES.flatMap((rule, index) => ruleCandidates(input, rule, true, 3, index)),
      ...ruleCandidates(input, GENERIC_RULE, false, 2),
      ...entropyCandidates(input, hexRuns),
    ].filter((candidate) => candidate.confident || !isAllowlisted(candidate.value));

  const kept = resolveCandidates(candidates, protectedSpans);
  if (kept.length === 0) return empty;

  return {
    text: applyMasks(input, kept),
    matches: kept.map((span) => ({
      rule: span.rule,
      digest: fingerprint(span.value),
      length: span.value.length,
      // Whether the *shape* was the whole evidence, as opposed to a heuristic that happened
      // to fire. The write gate (`utils/secret-write-guard.js`) refuses only a confident
      // match: `sk-or-v1-…` is a credential whoever wrote it, while a high-entropy run in
      // prose is exactly the false positive a caller may knowingly keep.
      confident: Boolean(span.confident),
    })),
  };
}

/**
 * The masking itself: the same text in, with every secret-looking value replaced.
 *
 * Idempotent by construction — the protected-span check means text that is already
 * masked is returned unchanged, so a value can be masked at the tool boundary and again
 * on the way out without the second pass corrupting the first.
 */
export function maskSecrets(text, options = {}) {
  return maskSecretsDetailed(text, options).text;
}

/** True when masking is active for this process (`SECRET_MASK`). */
export function maskingEnabled() {
  return MASK_ENABLED;
}

/**
 * One message or chunk with every string field that can carry prose masked.
 *
 * Both fields matter, and the second one was a real gap rather than a theoretical one:
 *
 *  - **`content`** is the obvious one — a tool result, the user's message, the reply.
 *  - **a tool call's `arguments`** are a JSON *string*, and a model routinely writes a
 *    credential into one (`{"command":"export KEY=sk-…"}`). The earlier design left them
 *    alone on the grounds that rewriting them would "desynchronise the pair" — that was
 *    simply wrong: the provider pairs a call with its result by **`id`** and `tool_call_id`
 *    (`api/provider-analysis.js#analyzeToolPairing`), never by the arguments. Masking the
 *    arguments string leaves the id, the function name and the JSON itself intact, because
 *    the mask token contains no quote and cannot break the string it sits inside.
 *
 * The tool already ran with the real arguments — masking happens on the way *out* and on
 * the way to disk, never between a call and its execution — so the model sees a masked
 * record of its own earlier call, which is exactly the intent.
 *
 * Private on purpose: callers reach it through `maskChunks()` / `maskMessages()`, which are
 * the two boundaries the project actually has.
 */
function maskMessageFields(message) {
  let out = message;

  if (typeof message.content === 'string') {
    const masked = maskSecrets(message.content);
    if (masked !== message.content) out = { ...out, content: masked };
  }

  if (Array.isArray(message.tool_calls)) {
    let changed = false;
    const calls = message.tool_calls.map((call) => {
      const args = call?.function?.arguments;
      if (typeof args !== 'string') return call;
      const masked = maskSecrets(args);
      if (masked === args) return call;
      changed = true;
      return { ...call, function: { ...call.function, arguments: masked } };
    });
    if (changed) out = { ...out, tool_calls: calls };
  }

  return out;
}
/**
 * Mask the chunks a session is about to write to disk.
 *
 * The tool boundary covers a *tool result*, but the window holds two other sources that
 * never pass it: the **user's own message** and the **assistant's reply**. Both are written
 * to `context.json` and `conversation.json` verbatim, so without this pass a key a user pastes
 * into a prompt — or a key a model repeats back — is persisted in the clear even though the
 * request that carried it was masked.
 *
 * Masking at *this* boundary is the right one because it is the same value the model was
 * shown: the file and the request agree, so a resumed conversation cannot resurrect a secret
 * the model never saw in the clear.
 *
 * Both fields of a chunk are masked — `content` and a tool call's `arguments` — so a
 * credential a model wrote into a call is not persisted either. A chunk is copied only when
 * something really changed, so one the caller holds by identity is not gratuitously
 * replaced.
 *
 * Pure and structural: a non-array and a non-object entry pass through as they were.
 *
 * @param {any[]} chunks
 * @returns {any[]} a new array; entries are copied only when their content changed
 */
export function maskChunks(chunks) {
  if (!Array.isArray(chunks)) return chunks;
  return chunks.map((chunk) => {
    if (!chunk || typeof chunk !== 'object') return chunk;
    return maskMessageFields(chunk);
  });
}
/**
 * Mask the string `content` of every message on its way **out** to the provider.
 *
 * This is the second line of the same defence (`app/tool-batch.js` is the first). A tool
 * result is masked as it becomes context, so it should already be clean by the time it is
 * re-sent; this pass exists because the window is not the only source of a message — a
 * session resumed from disk, a chunk restored by compaction, or a front end injecting one
 * can all reach the request without having passed the batch. Idempotence is what makes the
 * overlap free: an already-masked result re-masks to itself.
 *
 * The one thing deliberately **not** touched is the **system prompt**, which is this
 * project's own text and never a secret source — masking it could only damage an instruction.
 * A tool call's `arguments` *are* masked, by id-paired protocol that does not depend on them.
 *
 * Pure and structural: a message that is not an object is returned as it was, so a
 * multimodal or already-structured message is never mangled.
 *
 * Pure and structural: a message that is not an object, or whose `content` is not a string,
 * is returned as it was, so a multimodal or already-structured message is never mangled.
 *
 * @param {Array<{ role?: string, content?: unknown }>} messages
 * @returns {Array} a new array; message objects are copied only when their content changed
 */
export function maskMessages(messages) {
  if (!Array.isArray(messages)) return messages;
  return messages.map((message) => {
    if (!message || typeof message !== 'object') return message;
    return maskMessageFields(message);
  });
}