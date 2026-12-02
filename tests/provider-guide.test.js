import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/**
 * The user flow has no default provider, so it guides you to name one
 * (`bin/lib/provider-guide.sh`).
 *
 * `config/constants.js` carries a fallback endpoint so a bare `node main.js` still starts,
 * but a baked-in fallback is not a choice anybody made: a `run` whose env file names no
 * provider is refused rather than sent to an endpoint the user never picked. The first run
 * in such a directory *asks* for the three OpenAI-compatible fields and writes them to
 * `./.env.moncho` — deterministically, with nothing guessed or preselected.
 *
 * `bin/` is packaging (docs/README.md), so this behaviour is proved here and by
 * `make check-shell` rather than by a spec in the docs realm. The suite drives the real
 * `bin/moncho-cli` and sources the real library, so the assertions are on what ships.
 *
 * Three properties the case exists for:
 *   * "configured" is read from the file's own declarations, never the ambient shell — the
 *     runner forwards only the names the file defines, so an exported `OPENAI_BASE_URL` has
 *     no way into the container and must not be mistaken for a working provider;
 *   * a run with no provider is refused **before** docker, which it does not need;
 *   * an existing `.env.moncho` is reported, never overwritten — it holds the other knobs too.
 */

const root = path.resolve(import.meta.dirname, '..');
const cli = path.join(root, 'bin/moncho-cli');

/** A stub `docker`: findable on PATH, but its daemon is not reachable — so a command that
 *  gets as far as docker fails on docker, and one that stops earlier never mentions it. */
const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-provider-bin-'));
fs.writeFileSync(path.join(stubDir, 'docker'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

/** A throwaway git repository, because `run`/`start` go through the git gate first. */
function tempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-provider-'));
  spawnSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

/**
 * A stub `docker` for the guided path: `info` succeeds (so the guide's precondition passes),
 * `image inspect` succeeds (an agent image "exists", so no build is attempted), and a `docker
 * run` that names the probe reports the next configured outcome. That is enough to drive the
 * guide's whole decision logic — including the probe's verdict — without a daemon, while the
 * shell under test is the real `bin/lib/provider-guide.sh`.
 *
 * `probes` is a list of outcomes, consumed one per probe invocation, so the re-enter case can
 * fail and then succeed. Each entry is `{ status, out }`; the last one is reused if there are
 * more probes than entries.
 */
let stubSeq = 0;
function dockerStub({ probes = [{ status: 0, out: '' }] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `moncho-docker-stub-${stubSeq++}-`));
  const plan = path.join(dir, 'probes.txt');
  fs.writeFileSync(plan, probes.map((p) => `${p.status}\t${p.out}`).join('\n') + '\n');
  const count = path.join(dir, 'probe-count');
  fs.writeFileSync(count, '0');
  fs.writeFileSync(path.join(dir, 'docker'), [
    '#!/bin/sh',
    'for a in "$@"; do',
    '  case "$a" in',
    '    */provider-probe.mjs)',
    `      n=$(cat "${count}" 2>/dev/null || echo 0)`,
    `      line=$(sed -n "$((n + 1))p" "${plan}")`,
    `      [ -z "$line" ] && line=$(tail -n 1 "${plan}")`,
    `      printf '%s\\n' "$((n + 1))" > "${count}"`,
    '      out=$(printf \'%s\' "$line" | cut -f2-)',
    '      st=$(printf \'%s\' "$line" | cut -f1)',
    '      [ -n "$out" ] && printf \'%s\\n\' "$out"',
    '      exit "${st:-0}" ;;',
    '  esac',
    'done',
    'case "$1" in',
    '  info|image) exit 0 ;;',
    'esac',
    'exit 0',
  ].join('\n'), { mode: 0o755 });
  return { dir, env: {} };
}
/** Run the real runner in `cwd` with the checkout as its payload (`MONCHO_HOME=.`). */
function runCli(args, { cwd, env = {}, input } = {}) {
  const result = spawnSync('bash', [cli, ...args], {
    cwd,
    encoding: 'utf-8',
    input,
    env: { ...process.env, MONCHO_HOME: root, PATH: `${stubDir}:${process.env.PATH}`, ...env },
  });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

/** Source the real libraries, then run `script` — the way the runner sources them. `docker`
 *  (from `dockerStub`) puts a stub daemon on PATH for the cases that reach the probe. */
function sourceProvider(script, { cwd, env = {}, input, docker } = {}) {
  const preamble = `
    set -euo pipefail
    export MONCHO_HOME="${root}"
    . "${root}/bin/lib/common.sh"
    . "${root}/bin/lib/env.sh"
    . "${root}/bin/lib/provider-guide.sh"
    . "${root}/bin/lib/image.sh"
    resolve_workspace
  `;
  const result = spawnSync('bash', ['-c', `${preamble}\n${script}`], {
    cwd,
    encoding: 'utf-8',
    input,
    env: {
      ...process.env,
      ...(docker ? docker.env : {}),
      PATH: `${docker ? `${docker.dir}:` : ''}${process.env.PATH}`,
      ...env,
    },
  });
  return { status: result.status, out: `${result.stdout}${result.stderr}`, stdout: result.stdout };
}

// ---------------------------------------------------------------------------
// What "configured" means
// ---------------------------------------------------------------------------

/** `provider_configured` over a scratch directory whose `.env.moncho` is `content`. */
function isConfigured(content, extraEnv = {}) {
  const dir = tempRepo();
  if (content !== null) fs.writeFileSync(path.join(dir, '.env.moncho'), content, 'utf-8');
  const result = sourceProvider(`
    resolve_env_file ""
    load_env_file
    if provider_configured; then printf 'yes'; else printf 'no'; fi
  `, { cwd: dir, env: extraEnv });
  return result.stdout.trim() === 'yes';
}

test('both required fields declared and non-blank is a configured provider', () => {
  assert.equal(isConfigured([
    'OPENAI_BASE_URL="https://openrouter.ai/api/v1/chat/completions"',
    'OPENAI_MODEL="deepseek/deepseek-v4.1-flash"',
  ].join('\n')), true);
});

test('a missing env file means no provider', () => {
  assert.equal(isConfigured(null), false);
});

test('an empty or whitespace-only value is not a provider either', () => {
  assert.equal(isConfigured('OPENAI_BASE_URL=""\nOPENAI_MODEL="m"\n'), false);
  assert.equal(isConfigured('OPENAI_BASE_URL="   "\nOPENAI_MODEL="m"\n'), false);
});

test('one field alone is not enough: both the endpoint and the model are required', () => {
  assert.equal(isConfigured('OPENAI_BASE_URL="https://x/v1/chat/completions"\n'), false);
  assert.equal(isConfigured('OPENAI_MODEL="m"\n'), false);
  // A local Ollama is a provider too: the key is deliberately not required.
  assert.equal(isConfigured([
    'OPENAI_BASE_URL="http://host.containers.internal:11434/api/chat"',
    'OPENAI_MODEL="qwen3.6:35b"',
  ].join('\n')), true);
});

test('the ambient shell cannot stand in for the file', () => {
  // The runner forwards only the names the file defines, so a name exported in the caller's
  // environment never reaches the container — it must not be counted as a provider.
  assert.equal(isConfigured('LOG_LEVEL="info"\n', {
    OPENAI_BASE_URL: 'https://ambient.example/v1/chat/completions',
    OPENAI_MODEL: 'ambient-model',
  }), false);
});

test('the missing names are reported exactly, in the fixed order', () => {
  const dir = tempRepo();
  fs.writeFileSync(path.join(dir, '.env.moncho'), 'OPENAI_BASE_URL="https://x/v1/chat/completions"\n', 'utf-8');
  const result = sourceProvider(`
    resolve_env_file ""
    load_env_file
    printf '[%s]' "$(provider_missing_names)"
  `, { cwd: dir });
  assert.match(result.stdout, /\[OPENAI_MODEL\]/, result.out);

  const dir2 = tempRepo();
  fs.writeFileSync(path.join(dir2, '.env.moncho'), 'LOG_LEVEL="info"\n', 'utf-8');
  const both = sourceProvider(`
    resolve_env_file ""
    load_env_file
    printf '[%s]' "$(provider_missing_names)"
  `, { cwd: dir2 });
  assert.match(both.stdout, /\[OPENAI_BASE_URL OPENAI_MODEL\]/, both.out);
});

// ---------------------------------------------------------------------------
// The refusal, through the real runner
// ---------------------------------------------------------------------------

test('a run with no provider is refused and names the three fields, before docker', () => {
  const dir = tempRepo();
  const result = runCli(['run'], { cwd: dir });
  assert.notEqual(result.status, 0, result.out);
  assert.match(result.out, /No inference provider is configured/, result.out);
  // The three fields are named, so the guidance is actionable rather than a bare refusal.
  for (const field of ['OPENAI_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_MODEL']) {
    assert.match(result.out, new RegExp(field), `guidance must name ${field}:\n${result.out}`);
  }
  // It stops before docker, which it never needed to reach.
  assert.doesNotMatch(result.out, /docker/, result.out);
});

test('a detached or --yes run is told what to write instead of blocking on a prompt', () => {
  const dir = tempRepo();
  // No tty (spawnSync pipes), and --yes: both are the deterministic path, and neither may
  // hang on a question nobody can answer.
  for (const args of [['run'], ['run', '--yes'], ['start']]) {
    const result = runCli(args, { cwd: dir });
    assert.notEqual(result.status, 0, result.out);
    assert.match(result.out, /No inference provider is configured/, result.out);
    assert.equal(fs.existsSync(path.join(dir, '.env.moncho')), false,
      'the guide writes nothing when it cannot ask');
  }
});

test('an existing .env.moncho is reported, never overwritten', () => {
  const dir = tempRepo();
  const file = path.join(dir, '.env.moncho');
  // An incomplete file: it holds a knob but no provider. Rewriting it would destroy the knob.
  const original = 'CONTEXT_MAX_LENGTH=256000\nLOG_LEVEL="warn"\n';
  fs.writeFileSync(file, original, 'utf-8');
  const result = runCli(['run'], { cwd: dir });
  assert.notEqual(result.status, 0, result.out);
  assert.match(result.out, /No inference provider is configured/, result.out);
  assert.match(result.out, new RegExp(file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), result.out);
  assert.equal(fs.readFileSync(file, 'utf-8'), original, 'the existing file must be left byte for byte');
  assert.doesNotMatch(result.out, /docker/, result.out);
});

test('--env names the file the user chose and refuses against that file', () => {
  const dir = tempRepo();
  const custom = path.join(dir, 'custom.env');
  fs.writeFileSync(custom, 'OPENAI_MODEL="m"\n', 'utf-8');
  const result = runCli(['--env', custom, 'run'], { cwd: dir });
  assert.notEqual(result.status, 0, result.out);
  assert.match(result.out, new RegExp(custom.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), result.out);
  assert.match(result.out, /OPENAI_BASE_URL/, result.out);
});

test('the commands that only inspect or clean up are not gated on a provider', () => {
  const dir = tempRepo();
  const status = runCli(['status'], { cwd: dir });
  assert.equal(status.status, 0, status.out);
  assert.doesNotMatch(status.out, /No inference provider/, status.out);
  // stop/shell/build still reach their own paths (build stops on docker here, not on a provider).
  const build = runCli(['build'], { cwd: dir });
  assert.doesNotMatch(build.out, /No inference provider/, build.out);
});

test('a complete provider passes the guard and the run reaches docker', () => {
  const dir = tempRepo();
  fs.writeFileSync(path.join(dir, '.env.moncho'), [
    'OPENAI_BASE_URL="https://openrouter.ai/api/v1/chat/completions"',
    'OPENAI_API_KEY="sk-x"',
    'OPENAI_MODEL="deepseek/deepseek-v4.1-flash"',
  ].join('\n') + '\n', 'utf-8');
  const result = runCli(['run'], { cwd: dir });
  assert.doesNotMatch(result.out, /No inference provider/, result.out);
  // The stub docker is on PATH but its daemon is not reachable, which is the next gate.
  assert.match(result.out, /docker daemon/, result.out);
});

// ---------------------------------------------------------------------------
// The guided write
// ---------------------------------------------------------------------------

test('the guide asks in a fixed order and writes a complete, private .env.moncho', () => {
  const dir = tempRepo();
  const answers = [
    'https://openrouter.ai/api/v1/chat/completions',
    'deepseek/deepseek-v4.1-flash',
    'sk-secret',
    '',
  ].join('\n');
  const result = sourceProvider('guide_provider_setup', { cwd: dir, input: answers, docker: dockerStub() });
  assert.equal(result.status, 0, result.out);

  const file = path.join(dir, '.env.moncho');
  assert.ok(fs.existsSync(file), 'the guide writes the file');
  const written = fs.readFileSync(file, 'utf-8');
  assert.match(written, /^OPENAI_BASE_URL='https:\/\/openrouter\.ai\/api\/v1\/chat\/completions'$/m, written);
  assert.match(written, /^OPENAI_API_KEY='sk-secret'$/m, written);
  assert.match(written, /^OPENAI_MODEL='deepseek\/deepseek-v4\.1-flash'$/m, written);

  // The key is in this file, so it is readable by its owner alone.
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the file holds a key and is 600');

  // The file it wrote is one the runner can immediately use: sourcing it yields a provider.
  const configured = sourceProvider(`
    resolve_env_file ""
    load_env_file
    if provider_configured; then printf 'yes'; else printf 'no'; fi
  `, { cwd: dir });
  assert.equal(configured.stdout.trim(), 'yes', configured.out);
});

test('a value with a quote or a dollar sign survives the write byte for byte', () => {
  const dir = tempRepo();
  const baseUrl = 'https://x.example/v1/chat/completions?q=$K';
  const model = "it's-a-model";
  const key = 'we$\'ird`key';
  const result = sourceProvider('guide_provider_setup', {
    cwd: dir,
    input: [baseUrl, model, key, ''].join('\n'),
    docker: dockerStub(),
  });
  assert.equal(result.status, 0, result.out);

  // Sourced back, the three values are exactly what was typed: the file is shell, so a key
  // with a quote, a dollar sign or a backtick must round-trip rather than be interpreted.
  const reload = sourceProvider(`
    resolve_env_file ""
    load_env_file
    printf '%s|%s|%s' "$OPENAI_BASE_URL" "$OPENAI_MODEL" "$OPENAI_API_KEY"
  `, { cwd: dir });
  assert.equal(reload.stdout, `${baseUrl}|${model}|${key}`, reload.out);
});

test('a blank answer to a required question re-asks instead of accepting it', () => {
  const dir = tempRepo();
  // Endpoint left blank once, then answered; model and key follow.
  const result = sourceProvider('guide_provider_setup', {
    cwd: dir,
    input: ['', 'https://ok.example/v1/chat/completions', 'a-model', ''].join('\n'),
    docker: dockerStub(),
  });
  assert.equal(result.status, 0, result.out);
  const written = fs.readFileSync(path.join(dir, '.env.moncho'), 'utf-8');
  assert.match(written, /^OPENAI_BASE_URL='https:\/\/ok\.example\/v1\/chat\/completions'$/m, written);
});

// ---------------------------------------------------------------------------
// Fool-proof: EOF, malformed answers, and the endpoint really being tested
// ---------------------------------------------------------------------------

test('end-of-input cancels instead of spinning on an unanswerable question', () => {
  const dir = tempRepo();
  // A required answer and then EOF: the old loop re-asked the same question forever. The read
  // must notice nobody is there and abort, writing nothing.
  const result = sourceProvider('guide_provider_setup', {
    cwd: dir,
    input: 'https://x.example/v1/chat/completions\n',
    docker: dockerStub(),
  });
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /Cancelled/, result.out);
  assert.equal(fs.existsSync(path.join(dir, '.env.moncho')), false, 'nothing is written on cancel');
});

test('a bare host is refused as an endpoint, because it is not the chat route', () => {
  const dir = tempRepo();
  // `https://openrouter.ai` and `https://openrouter.ai/api` are the mistakes this catches: the
  // runner POSTs OPENAI_BASE_URL verbatim, so a host root is a 404 on every turn.
  const result = sourceProvider('guide_provider_setup', {
    cwd: dir,
    input: [
      'openrouter.ai/api/v1/chat/completions', // no scheme
      'https://openrouter.ai',                 // no route (a bare host)
      'https://openrouter.ai/api/v1/chat/completions',
      'a-model',
      '',
    ].join('\n'),
    docker: dockerStub(),
  });
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /must start with http/, result.out);
  assert.match(result.out, /full chat route/, result.out);
  const written = fs.readFileSync(path.join(dir, '.env.moncho'), 'utf-8');
  assert.match(written, /^OPENAI_BASE_URL='https:\/\/openrouter\.ai\/api\/v1\/chat\/completions'$/m, written);
});

test('the endpoint is tested, and a healthy answer is reported before the write', () => {
  const dir = tempRepo();
  const stub = dockerStub({ probes: [{ status: 0, out: "the provider answered for model 'm'" }] });
  const result = sourceProvider('guide_provider_setup', {
    cwd: dir,
    input: ['https://x.example/v1/chat/completions', 'm', 'k', ''].join('\n'),
    docker: stub,
  });
  assert.equal(result.status, 0, result.out);
  // The test comes *before* the write: the user is told it answered, and only then is it saved.
  assert.match(result.out, /Testing the endpoint/, result.out);
  assert.match(result.out, /OK: the provider answered/, result.out);
  assert.ok(fs.existsSync(path.join(dir, '.env.moncho')), 'a tested provider is written');
});

test('a provider that did not answer is not saved until the user decides', () => {
  const dir = tempRepo();
  const stub = dockerStub({ probes: [
    { status: 1, out: 'the provider answered HTTP 401 — invalid key' },
    { status: 0, out: "the provider answered for model 'good-model'" },
  ] });
  // Choice 1 (default): re-enter. The second attempt uses a working ad-hoc stub.
  const rerun = sourceProvider('guide_provider_setup', {
    cwd: dir,
    input: [
      'https://x.example/v1/chat/completions', 'bad-model', 'bad-key', // first attempt
      '1',                                // re-enter
      'https://x.example/v1/chat/completions', 'good-model', 'good-key', '' // second
    ].join('\n'),
    docker: stub,
  });
  assert.equal(rerun.status, 0, rerun.out);
  assert.match(rerun.out, /did not answer: the provider answered HTTP 401/, rerun.out);
  assert.match(rerun.out, /re-enter the values/, rerun.out);
  // The first, refused attempt was never written: only the second survives, and only once tested.
  const written = fs.readFileSync(path.join(dir, '.env.moncho'), 'utf-8');
  assert.match(written, /^OPENAI_MODEL='good-model'$/m, written);
});

test('the failure decision offers save-anyway and abort, and abort writes nothing', () => {
  const dir = tempRepo();
  const stub = dockerStub({ probes: [
    { status: 1, out: 'no answer within 20s' },
    { status: 1, out: 'no answer within 20s' },
  ] });
  const result = sourceProvider('guide_provider_setup', {
    cwd: dir,
    input: ['https://x.example/v1/chat/completions', 'm', 'k', '3'].join('\n'),
    docker: stub,
  });
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /save and stop/, result.out);
  assert.match(result.out, /abort without saving/, result.out);
  assert.equal(fs.existsSync(path.join(dir, '.env.moncho')), false, 'abort leaves no file');

  // And the save-anyway branch: the user overrides a failed test knowingly, and is told so.
  const dir2 = tempRepo();
  const saved = sourceProvider('guide_provider_setup', {
    cwd: dir2,
    input: ['https://x.example/v1/chat/completions', 'm', 'k', '2'].join('\n'),
    docker: stub,
  });
  assert.equal(saved.status, 0, saved.out);
  assert.match(saved.out, /unverified/, saved.out);
  assert.ok(fs.existsSync(path.join(dir2, '.env.moncho')), 'save-anyway writes the file');
});

test('the guidance names the file the fields go in, so the user knows where to write them', () => {
  const dir = tempRepo();
  const file = path.join(dir, '.env.moncho');
  const result = runCli(['run'], { cwd: dir });
  assert.match(result.out, new RegExp(file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), result.out);
  assert.match(result.out, /sourced as shell/, result.out);
});
