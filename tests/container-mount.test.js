import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/**
 * The container's mount boundary (docs/agent/host-fence).
 *
 * The workspace is bind-mounted read-write, so a write inside the container lands on the
 * host's checkout. Two paths there are *executed* by the host — a git hook (and the config
 * that redirects the hook directory) and the env file the runner sources — so the runner
 * shadows each with a read-only mount of its own. A nested mount wins over its parent, which
 * is what makes the shadow work.
 *
 * `build_run_args()` is a shell function in `bin/lib/container.sh`, so the suite sources the
 * real library and reads the array it builds: nothing here is a copy of the logic. No docker
 * daemon is involved — the arguments are decided before `docker run` is ever called.
 */

const root = path.resolve(import.meta.dirname, '..');
const library = path.join(root, 'bin/lib/container.sh');
// `build_run_args()` ends by calling `build_env_flags()` (env.sh) and
// `build_publish_flags()` (publish.sh) — the runner sources all three, in this order
// (`bin/moncho-cli`), so the suite does too.
const envLibrary = path.join(root, 'bin/lib/env.sh');
const publishLibrary = path.join(root, 'bin/lib/publish.sh');

/** Run a bash snippet that sources the real library and prints the args it built. */
function runArgs(snippet, { workspace, files = {}, home } = {}) {
  const dir = workspace ?? fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-mount-'));
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf-8');
  }
  const script = [
    'set -euo pipefail',
    'log() { :; }',
    'die() { printf "DIE %s\\n" "$*" >&2; exit 1; }',
    'warn() { :; }',
    `WORKSPACE=${JSON.stringify(dir)}`,
    `MONCHO_HOME=${JSON.stringify(home ?? '')}`,
    'CONTAINER_NAME=moncho-test',
    'STATE_VOLUME=moncho-state-test',
    'MOUNT_MODE=bind',
    'STATE_MODE=volume',
    'PROJECT_IMAGE=moncho-test:latest',
    'ENV_FLAGS=()',
    // The runner resolves these before anything else (`bin/lib/common.sh`); the harness
    // states them, so `build_run_args` never has to guess a version.
    'RUN_VERSION=1.0.0',
    'LATEST_VERSION=1.0.0',
    'CONTINUE=0',
    `source ${JSON.stringify(envLibrary)}`,
    `source ${JSON.stringify(publishLibrary)}`,
    `source ${JSON.stringify(library)}`,
    'build_run_args',
    'printf "%s\\n" "${RUN_ARGS[@]}"',
    snippet,
  ].join('\n');
  const result = spawnSync('bash', ['-c', script], { encoding: 'utf-8', cwd: dir });
  return { dir, args: result.stdout.split('\n').filter(Boolean), status: result.status, stderr: result.stderr };
}

test('a git repository and an env file are shadowed read-only', () => {
  const { args } = runArgs('', {
    files: { '.git/config': '[core]\n', '.env.moncho': 'OPENAI_MODEL=x\n' },
  });
  const gitMount = args.find((arg) => arg.endsWith(':/app/.git:ro'));
  const envMount = args.find((arg) => arg.endsWith(':/app/.env.moncho:ro'));
  assert.ok(gitMount, `expected a read-only .git mount, got:\n${args.join('\n')}`);
  assert.ok(envMount, `expected a read-only .env.moncho mount, got:\n${args.join('\n')}`);
  assert.ok(gitMount.startsWith('/'), 'the mount names an absolute host path');
  assert.ok(envMount.startsWith('/'), 'the mount names an absolute host path');
});

test('the workspace stays read-write and the shadow mounts are nested inside it', () => {
  const { dir, args } = runArgs('', {
    files: { '.git/config': '[core]\n', '.env.moncho': 'A=1\n' },
  });
  // The parent mount is what makes the checkout live; the shadows are nested within it.
  assert.ok(args.includes(`${dir}:/app`), 'the workspace is mounted read-write');
  assert.ok(args.includes(`${dir}/.git:/app/.git:ro`), 'the shadow is nested under /app');
  assert.ok(args.includes(`${dir}/.env.moncho:/app/.env.moncho:ro`), 'the shadow is nested under /app');
  // A nested mount must come after its parent for docker to layer it on top.
  assert.ok(args.indexOf(`${dir}:/app`) < args.indexOf(`${dir}/.git:/app/.git:ro`));
});

test('git never takes its optional index lock inside the container', () => {
  const { args } = runArgs('');
  assert.ok(args.includes('GIT_OPTIONAL_LOCKS=0'), 'a read-only .git must not be asked to lock');
});

test('a workspace with no .git or env file gets no shadow mount', () => {
  const { args } = runArgs('');
  assert.ok(!args.some((arg) => arg.endsWith(':ro') && arg.includes('.git')), 'no .git to shadow');
  assert.ok(!args.some((arg) => arg.endsWith('.env.moncho:ro')), 'no env file to shadow');
  // The flag is unconditional: it is harmless and keeps the mount the boundary either way.
  assert.ok(args.includes('GIT_OPTIONAL_LOCKS=0'));
});

test('the installed payload is mounted read-only over the agent runtime', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-home-'));
  fs.writeFileSync(path.join(home, 'main.js'), '// the agent\n');
  const { args } = runArgs('', { home });

  const payloadMount = args.find((arg) => arg.endsWith(':/opt/moncho-cli:ro'));
  assert.ok(payloadMount, `expected a read-only payload mount, got:\n${args.join('\n')}`);
  assert.equal(payloadMount, `${home}:/opt/moncho-cli:ro`, 'the mount names the installed payload');
  // The dependencies are the one part the agent may write, so an anonymous volume lets
  // the image's copy win — and it sits at /opt/node_modules, *beside* the payload rather
  // than inside it. A volume mounted inside the read-only bind cannot be created at all:
  // docker fails at init with "mkdirat /opt/moncho-cli/node_modules: read-only file
  // system", which is how this shape was found. Node walks up from /opt/moncho-cli, so
  // the dependencies are still resolved.
  assert.ok(args.includes('/opt/node_modules'), 'the dependencies are a writable volume');
  assert.ok(
    !args.some((arg) => /^\/opt\/moncho-cli\/[^:]*$/.test(arg)),
    'no writable volume may be mounted inside the read-only payload'
  );
});

test('a payload that is not installed is not mounted', () => {
  // MONCHO_HOME set but no main.js: docker would create a *directory* at the mount
  // point, which is worse than no mount at all.
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-home-empty-'));
  const { args } = runArgs('', { home: empty });
  assert.ok(!args.some((arg) => arg.includes('/opt/moncho-cli')), 'nothing to shadow, nothing mounted');
});

/**
 * Drive `ensure_state_writable()` with a stub `docker` on PATH, recording the argv it
 * received. The volume docker creates is root-owned and empty, so the agent's first
 * `mkdir /app/agent/sessions/<id>` fails with EACCES while the container runs as the host
 * uid — the failure this step exists to prevent. The argv is what matters: the container
 * has to run as root, mount the state volume, and create the directory before chmodding it.
 */
function runStateWritable({ stateMode = 'volume', dockerFails = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-state-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  // Record every argv, then succeed or fail — `docker run` is the only call this makes.
  const stub = [
    '#!/bin/bash',
    'printf "%s\\n" "$*" >> "$RECORD"',
    dockerFails ? 'exit 1' : 'exit 0',
  ].join('\n');
  fs.writeFileSync(path.join(bin, 'docker'), stub, { mode: 0o755 });

  const record = path.join(dir, 'argv.txt');
  const script = [
    'set -euo pipefail',
    'log() { :; }',
    'die() { printf "DIE %s\\n" "$*" >&2; exit 1; }',
    'warn() { printf "WARN %s\\n" "$*" >&2; }',
    'STATE_VOLUME=moncho-state-test',
    'PROJECT_IMAGE=moncho-test:latest',
    `STATE_MODE=${stateMode}`,
    `source ${JSON.stringify(library)}`,
    'ensure_state_writable',
  ].join('\n');

  const result = spawnSync('bash', ['-c', script], {
    encoding: 'utf-8',
    cwd: dir,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RECORD: record },
  });
  const calls = fs.existsSync(record) ? fs.readFileSync(record, 'utf-8').trim().split('\n').filter(Boolean) : [];
  return { calls, result };
}

test('the state volume is made writable for the mapped uid before the agent starts', () => {
  const { calls, result } = runStateWritable();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(calls.length, 1, `expected exactly one docker call, got:\n${calls.join('\n')}`);

  const argv = calls[0];
  assert.match(argv, /\brun\b/, 'the step runs a container');
  assert.match(argv, /-u 0\b/, 'only root can chmod a volume root docker created');
  assert.match(argv, /--entrypoint sh\b/, 'the agent entrypoint would start the agent, not a shell');
  assert.match(argv, /-v moncho-state-test:\/app\/agent\b/, 'it mounts the state volume it fixes');
  // A fresh volume is *empty*: chmod alone would fail on a missing path.
  assert.match(argv, /mkdir -p \/app\/agent/, 'the directory is created before it is chmodded');
  assert.match(argv, /chmod a\+rwX \/app\/agent\b/, 'the volume root is made writable');
  assert.match(argv, /--rm\b/, 'the helper container does not linger');
});

test('a failed chmod warns instead of aborting the run', () => {
  // The agent's own write reports the problem far better than this step could, so the
  // step must not be the thing that kills a run.
  const { result } = runStateWritable({ dockerFails: true });
  assert.equal(result.status, 0, 'a failed chmod is not fatal');
  assert.match(result.stderr, /could not make moncho-state-test writable/, 'it says what may break');
});

test('--state-in-repo needs no volume step, so no container is started for it', () => {
  const { calls, result } = runStateWritable({ stateMode: 'repo' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(calls.length, 0, 'the state is a bind mount; nothing to chmod');
});

/**
 * Drive `sync_back()` with a stub `docker` on PATH. The stub answers `ps -aq` with a
 * container name and `cp` by copying a fixture tree, so the function's own logic — the
 * staging copy and the `agent/` removal — runs for real without a daemon.
 */
function runSyncBack({ delete: withDelete = false, rsync = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-sync-'));
  const bin = path.join(dir, 'bin');
  const workspace = path.join(dir, 'workspace');
  const source = path.join(dir, 'source');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  // What the container's /app holds: a project file and the mounted state volume.
  fs.mkdirSync(path.join(source, 'src'), { recursive: true });
  fs.writeFileSync(path.join(source, 'src/app.js'), 'export const x = 1;\n');
  fs.mkdirSync(path.join(source, 'agent/sessions/abc'), { recursive: true });
  fs.writeFileSync(path.join(source, 'agent/sessions/abc/context.json'), '{"raw":true}\n');

  // A stub docker: `ps -aq` names a container, `cp <name>:<path> <dest>` copies the fixture.
  // A stub docker: `ps -aq` names a container, `cp <name>:<path> <dest>` copies the fixture.
  // A host path is not a container path, so the staging-to-workspace step is a real `cp`.
  const stub = [
    '#!/bin/bash',
    'case "$1" in',
    '  ps) printf "fake-container\\n" ;;',
    '  cp) shift; src="$1"; dest="$2";',
    '      case "$src" in',
    '        *:/app/.) cp -a "$SOURCE/." "$dest" ;;',
    '        *) printf "docker cp needs a container path: %s\\n" "$src" >&2; exit 1 ;;',
    '      esac ;;',
    'esac',
  ].join('\n');
  fs.writeFileSync(path.join(bin, 'docker'), stub, { mode: 0o755 });
  if (rsync) {
    fs.writeFileSync(path.join(bin, 'rsync'), '#!/bin/bash\nshift; shift\ncp -a "$1/." "$2/"\n', { mode: 0o755 });
  }

  const script = [
    'set -euo pipefail',
    'log() { :; }',
    'die() { printf "DIE %s\\n" "$*" >&2; exit 1; }',
    'warn() { :; }',
    `WORKSPACE=${JSON.stringify(workspace)}`,
    'CONTAINER_NAME=moncho-test',
    'STATE_VOLUME=moncho-state-test',
    `SYNC_DELETE=${withDelete ? '1' : '0'}`,
    'MOUNT_MODE=bind',
    'STATE_MODE=volume',
    'PROJECT_IMAGE=moncho-test',
    'ENV_FLAGS=()',
    `source ${JSON.stringify(envLibrary)}`,
    `source ${JSON.stringify(publishLibrary)}`,
    `source ${JSON.stringify(library)}`,
    'sync_back',
  ].join('\n');

  const result = spawnSync('bash', ['-c', script], {
    encoding: 'utf-8',
    cwd: workspace,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SOURCE: source },
  });
  return { dir, workspace, result };
}

test('sync_back never copies the agent state back to the host', () => {
  const { workspace, result } = runSyncBack();
  assert.equal(result.status, 0, result.stderr);
  // The project file arrives; the mounted state volume does not.
  assert.ok(fs.existsSync(path.join(workspace, 'src/app.js')), 'the project file is copied back');
  assert.ok(!fs.existsSync(path.join(workspace, 'agent')), 'agent/ never reaches the host');
});

test('the --sync-delete path excludes agent/ too', () => {
  const { workspace, result } = runSyncBack({ delete: true, rsync: true });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(path.join(workspace, 'src/app.js')), 'the project file is copied back');
  assert.ok(!fs.existsSync(path.join(workspace, 'agent')), 'agent/ never reaches the host');
});

test('copy mode mounts nothing at all, so there is nothing to shadow', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-mount-'));
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  const script = [
    'set -euo pipefail',
    'log() { :; }',
    'die() { printf "DIE %s\\n" "$*" >&2; exit 1; }',
    'warn() { :; }',
    `WORKSPACE=${JSON.stringify(dir)}`,
    'CONTAINER_NAME=moncho-test',
    'STATE_VOLUME=moncho-state-test',
    'MOUNT_MODE=copy',
    'STATE_MODE=volume',
    'PROJECT_IMAGE=moncho-test:latest',
    'ENV_FLAGS=()',
    'RUN_VERSION=1.0.0',
    'LATEST_VERSION=1.0.0',
    'CONTINUE=0',
    `source ${JSON.stringify(envLibrary)}`,
    `source ${JSON.stringify(publishLibrary)}`,
    `source ${JSON.stringify(library)}`,
    'build_run_args',
    'printf "%s\\n" "${RUN_ARGS[@]}"',
  ].join('\n');
  const result = spawnSync('bash', ['-c', script], { encoding: 'utf-8', cwd: dir });
  const args = result.stdout.split('\n').filter(Boolean);
  assert.ok(!args.some((arg) => arg.includes(':/app/.git')), 'copy mode mounts no workspace');
  assert.ok(args.includes('GIT_OPTIONAL_LOCKS=0'));
});

test('the runner tells the agent which host path and branch it is for', () => {
  // Inside the container the cwd is /app, so the window title would name the mount for every
  // project; the runner mounted the host checkout, so it knows the real path — and the branch
  // is not inferable from a path at all (docs/interface/session-title).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-origin-'));
  const git = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf-8' });
  git('init', '-q');
  git('checkout', '-q', '-b', 'feature/x');

  const { args } = runArgs('', { workspace: dir });
  assert.ok(args.includes(`MONCHO_ORIGIN_PATH=${dir}`), `the host path travels, got:\n${args.join('\n')}`);
  assert.ok(args.includes('MONCHO_BRANCH=feature/x'), `the branch travels, got:\n${args.join('\n')}`);
});

test('a branch with no commit yet is still named, and a detached HEAD names nothing', () => {
  // The two states `rev-parse --abbrev-ref` gets wrong, which is why the runner reads
  // `symbolic-ref` instead: a repository whose first commit has not happened yet has a branch
  // with a name but no commit to point at, and `rev-parse` answers the literal `HEAD` there.
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-unborn-'));
  const git = (...args) => spawnSync('git', args, { cwd: fresh, encoding: 'utf-8' });
  git('init', '-q');
  git('checkout', '-q', '-b', 'feature/x');

  const unborn = runArgs('', { workspace: fresh }).args;
  assert.ok(unborn.includes('MONCHO_BRANCH=feature/x'), `an unborn branch is still named, got:\n${unborn.join('\n')}`);
  assert.ok(!unborn.includes('MONCHO_BRANCH=HEAD'), 'the literal HEAD is never painted as a branch');

  // A detached HEAD is on no branch at all, so the label keeps its path half alone.
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  fs.writeFileSync(path.join(fresh, 'a.txt'), 'one\n');
  git('add', 'a.txt');
  git('commit', '-qm', 'first');
  git('checkout', '-q', '--detach', 'HEAD');

  const detached = runArgs('', { workspace: fresh }).args;
  assert.ok(detached.includes('MONCHO_BRANCH='), `no branch means an empty value, got:\n${detached.join('\n')}`);
});

test('every prompt source turns the tty off, and the arguments reach the agent verbatim', () => {
  // A headless run must not paint a screen into whatever captured its output, so the tty is
  // only granted when there is one *and* nobody is driving (`is_headless_run`). The three
  // prompt sources are all "nobody is driving" — including `--exec -`, which is the one that
  // reads its prompt from the very stdin `-i` forwards.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-mount-'));
  const script = [
    'set -euo pipefail',
    'log() { :; }',
    'die() { printf "DIE %s\\n" "$*" >&2; exit 1; }',
    'warn() { :; }',
    `WORKSPACE=${JSON.stringify(dir)}`,
    'CONTAINER_NAME=moncho-test',
    'STATE_VOLUME=moncho-state-test',
    'MOUNT_MODE=bind',
    'STATE_MODE=volume',
    'PROJECT_IMAGE=moncho-test:latest',
    'ENV_FLAGS=()',
    'RUN_VERSION=1.0.0',
    'LATEST_VERSION=1.0.0',
    'CONTINUE=0',
    `source ${JSON.stringify(envLibrary)}`,
    `source ${JSON.stringify(publishLibrary)}`,
    `source ${JSON.stringify(library)}`,
    'for agent_args in "--exec -" "--exec /tmp/task.md" "--prompt do it" "--turns 2"; do',
    '  read -r -a AGENT_ARGS <<< "$agent_args"',
    '  if is_headless_run; then echo "HEADLESS $agent_args"; else echo "INTERACTIVE $agent_args"; fi',
    'done',
  ].join('\n');
  const result = spawnSync('bash', ['-c', script], { encoding: 'utf-8', cwd: dir });
  assert.equal(result.status, 0, result.stderr);

  for (const line of ['HEADLESS --exec -', 'HEADLESS --exec /tmp/task.md', 'HEADLESS --prompt do it', 'HEADLESS --turns 2']) {
    assert.ok(result.stdout.includes(line), `expected "${line}", got:\n${result.stdout}`);
  }
});

test('the runner forwards --prompt to the agent untouched, even one that begins with a dash', () => {
  // The courier must not reinterpret the prompt: `--prompt --debug` is a task whose first
  // word happens to look like a flag, and rewriting it would silently change the task. An
  // empty `--prompt=` value is still forwarded, because refusing it is the agent's job —
  // one parser, one answer.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-prompt-'));
  const libraryDir = path.join(root, 'bin/lib');
  const parse = spawnSync('bash', ['-c', [
    'set -euo pipefail',
    'die() { printf "DIE %s\\n" "$*" >&2; exit 1; }',
    `source ${JSON.stringify(path.join(libraryDir, 'common.sh'))}`,
    'COMMAND=""',
    'AGENT_ARGS=()',
    'ENV_FILE_ARG=""',
    'REBUILD=0; BUILD_BASE=0; BASE_ONLY=0; ASSUME_YES=0; SYNC_FILES=0; SYNC_DELETE=0',
    'SKIP_GIT=0; MOUNT_MODE=bind; STATE_MODE=volume; PURGE=0; VERSION_ARG=""; CONTINUE=0',
    // Only the argument-collecting half of the runner is under test here.
    `PARSE=$(awk '/^parse_args\\(\\) \\{/,/^}/' ${JSON.stringify(path.join(root, 'bin/moncho-cli'))})`,
    'eval "$PARSE"',
    'parse_args --prompt "--debug the thing"',
    'printf "AGENT_ARGS:%s\\n" "${AGENT_ARGS[*]}"',
    'for arg in "${AGENT_ARGS[@]}"; do printf "ARG=[%s]\\n" "$arg"; done',
  ].join('\n')], { encoding: 'utf-8' });
  assert.equal(parse.status, 0, parse.stderr);
  assert.match(parse.stdout, /AGENT_ARGS:--prompt --debug the thing/);
  assert.match(parse.stdout, /ARG=\[--prompt\]/);
  assert.match(parse.stdout, /ARG=\[--debug the thing\]/, 'the prompt is one argument, not split');
});
