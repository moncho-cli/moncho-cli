import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/**
 * The dependency volumes (docs/runtime/dependency-volumes).
 *
 * The workspace is bind-mounted over /app, so the tree the image installed is hidden
 * unless a volume is layered back on top — and that layer must be writable by the mapped
 * uid and must outlive the run. `start.sh` uses an anonymous volume
 * (`-v /app/node_modules`) and gets all three wrong, which is the shape this suite exists
 * to keep the runner from returning to.
 *
 * The mapping is real code (`bin/lib/common.sh`, `bin/lib/container.sh`), so the suite
 * sources it and reads what it builds: nothing here is a copy of the logic. No docker
 * daemon is involved — the argv is decided before `docker run` is ever called.
 */

const root = path.resolve(import.meta.dirname, '..');
// The kind -> path -> volume mapping lives in common.sh, beside `detect_kind`, so the
// suite sources it rather than restating it.
const commonLibrary = path.join(root, 'bin/lib/common.sh');
const library = path.join(root, 'bin/lib/container.sh');
// `build_run_args()` ends by calling `build_env_flags()` (env.sh) and
// `build_publish_flags()` (publish.sh) — the runner sources all three, in this order
// (`bin/moncho-cli`), so the suite does too.
const envLibrary = path.join(root, 'bin/lib/env.sh');
const publishLibrary = path.join(root, 'bin/lib/publish.sh');

/** Run a snippet against the real common.sh + container.sh, with a workspace of `files`. */
function runDeps(snippet, { files = {}, mountMode = 'bind' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-deps-'));
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf-8');
  }
  const script = [
    'set -euo pipefail',
    'log() { printf "LOG %s\\n" "$*"; }',
    'die() { printf "DIE %s\\n" "$*" >&2; exit 1; }',
    'warn() { printf "WARN %s\\n" "$*" >&2; }',
    `WORKSPACE=${JSON.stringify(dir)}`,
    'MONCHO_HOME=',
    'WORKSPACE_HASH=testhash',
    'CONTAINER_NAME=moncho-test',
    'STATE_VOLUME=moncho-state-test',
    `MOUNT_MODE=${mountMode}`,
    'STATE_MODE=volume',
    'PROJECT_IMAGE=moncho-test:latest',
    'ENV_FLAGS=()',
    'RUN_VERSION=1.0.0',
    'LATEST_VERSION=1.0.0',
    'CONTINUE=0',
    `source ${JSON.stringify(commonLibrary)}`,
    // resolve_workspace needs a git-less workspace, and the runner's env/publish builders
    // are what build_run_args ends by calling.
    'resolve_workspace',
    `source ${JSON.stringify(envLibrary)}`,
    `source ${JSON.stringify(publishLibrary)}`,
    `source ${JSON.stringify(library)}`,
    snippet,
  ].join('\n');
  const result = spawnSync('bash', ['-c', script], { encoding: 'utf-8', cwd: dir });
  return { dir, result, stdout: result.stdout, stderr: result.stderr };
}

test("a project's dependency directory is a named volume, not an anonymous one", () => {
  // A named volume is what makes the tree survive the run: docker keeps it after `--rm`
  // removes the container, while an anonymous one goes with the container. The name is
  // derived (moncho-deps-<hash>-<slug>), so the assertion is on the shape of the mount.
  const { stdout, result } = runDeps([
    'build_run_args',
    'for arg in "${RUN_ARGS[@]}"; do printf "ARG %s\\n" "$arg"; done',
  ].join('\n'), { files: { 'package.json': '{}\n' } });
  assert.equal(result.status, 0, result.stderr);

  // resolve_workspace derives the hash from the workspace path, so the name is asserted by
  // shape: moncho-deps-<hash>-<slug>.
  const deps = stdout.split('\n').filter((line) => /^ARG moncho-deps-[0-9a-f]+-app-node-modules:/.test(line));
  assert.equal(deps.length, 1, `expected one named dependency mount, got:\n${stdout}`);
  assert.match(deps[0], /^ARG moncho-deps-[0-9a-f]+-app-node-modules:\/app\/node_modules$/, deps[0]);
  // The anonymous shape start.sh still uses would be a bare `-v /app/node_modules`, whose
  // next argument is the image name rather than a `volume:path` pair.
  assert.ok(!stdout.includes('ARG /app/node_modules'), 'the mount must not be anonymous');
});

test('the dependency volume is scoped to the workspace and to the path', () => {
  // Two slugs for two paths of the same kind (go has a module cache and a build cache), so
  // the volume name is per path; the workspace hash keeps two projects from sharing a tree.
  const { stdout, result } = runDeps([
    'printf "PATHS %s\\n" "$(deps_paths_for_kind go | tr "\\n" " ")"',
    'printf "NODE %s\\n" "$(deps_volume_name /app/node_modules)"',
    'printf "VENV %s\\n" "$(deps_volume_name /opt/venv)"',
    'printf "KIND %s\\n" "$WORKSPACE_KIND"',
  ].join('\n'), { files: { 'go.mod': 'module x\n' } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(stdout, /PATHS \/go\/pkg\/mod \/go\/build-cache/, 'go mounts both caches');
  assert.match(stdout, /KIND go/);
  assert.match(stdout, /NODE moncho-deps-[0-9a-f]+-app-node-modules/);
  assert.match(stdout, /VENV moncho-deps-[0-9a-f]+-opt-venv/);
  // The leading slash becomes a dash-safe slug, and the two paths cannot collide.
  assert.notEqual(
    stdout.match(/NODE (\S+)/)[1],
    stdout.match(/VENV (\S+)/)[1],
    'a volume name is derived per path'
  );
});

test('a minimal project mounts no dependency directory at all', () => {
  // Nothing is mounted for a project with no toolchain, so moncho never invents a
  // directory inside a checkout that has no use for one.
  const { stdout, result } = runDeps('build_run_args; printf "N %s\\n" "${#DEPS_MOUNTS[@]}"');
  assert.equal(result.status, 0, result.stderr);
  assert.match(stdout, /N 0/);
});

/** Drive `ensure_deps_writable()` with a stub docker recording the argv it received. */
function runDepsWritable({ mountMode = 'bind' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-depsw-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const record = path.join(dir, 'argv.txt');
  const stub = [
    '#!/bin/bash',
    'printf "%s\\n" "$*" >> "$RECORD"',
    'exit 0',
  ].join('\n');
  fs.writeFileSync(path.join(bin, 'docker'), stub, { mode: 0o755 });
  const script = [
    'set -euo pipefail',
    'log() { :; }',
    'die() { printf "DIE %s\\n" "$*" >&2; exit 1; }',
    'warn() { printf "WARN %s\\n" "$*" >&2; }',
    'PROJECT_IMAGE=moncho-test:latest',
    `MOUNT_MODE=${mountMode}`,
    'DEPS_MOUNTS=("moncho-deps-testhash-app-node-modules:/app/node_modules")',
    'DEPS_VOLUMES=("moncho-deps-testhash-app-node-modules")',
    `source ${JSON.stringify(library)}`,
    'ensure_deps_writable',
  ].join('\n');
  const result = spawnSync('bash', ['-c', script], {
    encoding: 'utf-8',
    cwd: dir,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RECORD: record },
  });
  const calls = fs.existsSync(record) ? fs.readFileSync(record, 'utf-8').trim().split('\n').filter(Boolean) : [];
  return { calls, result };
}

/**
 * Drive `stop_container()` with a stub `docker` on PATH, recording every argv it ran.
 *
 * The stub answers `ps -aq` with a container name so the removal loop has something to
 * remove, and records the rest. `clipboard_watch_stop` is stubbed out: it is the host
 * clipboard watcher, not part of what this suite is checking.
 */
function runStop() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-stop-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const record = path.join(dir, 'argv.txt');
  const stub = [
    '#!/bin/bash',
    'printf "%s\\n" "$*" >> "$RECORD"',
    'case "$1 $2" in',
    '  "ps -aq") printf "fake-container\\n" ;;',
    'esac',
    'exit 0',
  ].join('\n');
  fs.writeFileSync(path.join(bin, 'docker'), stub, { mode: 0o755 });
  const script = [
    'set -euo pipefail',
    'log() { :; }',
    'die() { printf "DIE %s\\n" "$*" >&2; exit 1; }',
    'warn() { printf "WARN %s\\n" "$*" >&2; }',
    'clipboard_watch_stop() { :; }',
    `WORKSPACE=${JSON.stringify(dir)}`,
    'CONTAINER_NAME=moncho-test',
    'WATCH_PIDFILE=/tmp/moncho-test.pid',
    'DEPS_VOLUMES=("moncho-deps-testhash-app-node-modules")',
    `source ${JSON.stringify(commonLibrary)}`,
    `source ${JSON.stringify(library)}`,
    'stop_container',
  ].join('\n');
  const result = spawnSync('bash', ['-c', script], {
    encoding: 'utf-8',
    cwd: dir,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RECORD: record },
  });
  const calls = fs.existsSync(record) ? fs.readFileSync(record, 'utf-8').trim().split('\n').filter(Boolean) : [];
  return { calls, result };
}

test('the dependency mount roots are made writable for the mapped uid before the agent starts', () => {
  // A fresh named volume is root:root 0755 — docker seeds its *contents* from the image,
  // never its own mode — so `npm install` as the mapped uid fails on the volume root even
  // though the image chmodded what is inside it.
  const { calls, result } = runDepsWritable();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(calls.length, 1, `expected exactly one docker call, got:\n${calls.join('\n')}`);
  const argv = calls[0];
  assert.match(argv, /\brun\b/, 'the step runs a container');
  assert.match(argv, /-u 0\b/, 'only root can chmod a volume root docker created');
  assert.match(argv, /--entrypoint sh\b/, 'the agent entrypoint would start the agent, not a shell');
  assert.match(argv, /-v moncho-deps-testhash-app-node-modules:\/app\/node_modules\b/, 'it mounts the volume it fixes');
  assert.match(argv, /mkdir -p '\/app\/node_modules'/, 'the directory is created before it is chmodded');
  assert.match(argv, /chmod a\+rwX '\/app\/node_modules'/, 'the volume root is made writable');
  assert.match(argv, /--rm\b/, 'the helper container does not linger');
});

test('copy mode has no dependency volume to make writable', () => {
  // Under copy/none the workspace is inside the image: there is no bind mount to shadow,
  // so there is no volume and the step must do nothing rather than start a container.
  const { calls, result } = runDepsWritable({ mountMode: 'copy' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(calls.length, 0, 'no volume is mounted, so nothing is chmodded');
});

test('a failed dependency chmod warns instead of aborting the run', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-depsw-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'docker'), '#!/bin/bash\nexit 1\n', { mode: 0o755 });
  const script = [
    'set -euo pipefail',
    'log() { :; }',
    'die() { printf "DIE %s\\n" "$*" >&2; exit 1; }',
    'warn() { printf "WARN %s\\n" "$*" >&2; }',
    'PROJECT_IMAGE=moncho-test:latest',
    'MOUNT_MODE=bind',
    'DEPS_MOUNTS=("moncho-deps-testhash-app-node-modules:/app/node_modules")',
    `source ${JSON.stringify(library)}`,
    'ensure_deps_writable',
  ].join('\n');
  const result = spawnSync('bash', ['-c', script], {
    encoding: 'utf-8',
    cwd: dir,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
  assert.equal(result.status, 0, 'a failed chmod is not fatal');
  assert.match(result.stderr, /could not make the dependency volume\(s\) writable/, 'it says what may break');
});

test('a rebuild removes the dependency volume so the new image re-seeds it', () => {
  // Docker seeds a named volume only while it is empty, so without this a rebuild would
  // leave the old image's tree shadowing the new one for ever.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-refresh-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const record = path.join(dir, 'argv.txt');
  const stub = [
    '#!/bin/bash',
    'printf "%s\\n" "$*" >> "$RECORD"',
    // `volume inspect` succeeds (the volume exists); every other call succeeds too.
    'exit 0',
  ].join('\n');
  fs.writeFileSync(path.join(bin, 'docker'), stub, { mode: 0o755 });
  const script = [
    'set -euo pipefail',
    'log() { printf "LOG %s\\n" "$*"; }',
    'warn() { printf "WARN %s\\n" "$*" >&2; }',
    'die() { printf "DIE %s\\n" "$*" >&2; exit 1; }',
    'DEPS_VOLUMES=("moncho-deps-testhash-app-node-modules" "moncho-deps-testhash-opt-venv")',
    `source ${JSON.stringify(library)}`,
    'refresh_deps_volumes',
  ].join('\n');
  const result = spawnSync('bash', ['-c', script], {
    encoding: 'utf-8',
    cwd: dir,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RECORD: record },
  });
  assert.equal(result.status, 0, result.stderr);
  const calls = fs.readFileSync(record, 'utf-8').trim().split('\n');
  const removed = calls.filter((call) => call.startsWith('volume rm '));
  assert.deepEqual(removed, [
    'volume rm moncho-deps-testhash-app-node-modules',
    'volume rm moncho-deps-testhash-opt-venv',
  ], `each volume is removed so it re-seeds, got:\n${calls.join('\n')}`);
  assert.match(result.stdout, /Refreshed dependency volume moncho-deps-testhash-app-node-modules/);
});

test('status names each dependency volume and where it is mounted', () => {
  // The pair is what a reader needs to find the tree on the host (`moncho-cli status`).
  const { stdout, result } = runDeps([
    'DEPS_MOUNTS=("moncho-deps-testhash-app-node-modules:/app/node_modules")',
    'show_status',
  ].join('\n'), { files: { 'package.json': '{}\n' } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(stdout, /deps {10}volume moncho-deps-testhash-app-node-modules \(mounted at \/app\/node_modules\)/);
});

test('--purge removes the dependency volumes as well as the state volumes', () => {
  // The uninstaller's docker half is driven through a stub that records each argv, so the
  // removal is asserted on what it would run rather than on a live daemon.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-purge-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const record = path.join(dir, 'argv.txt');
  const stub = [
    '#!/bin/bash',
    'printf "%s\\n" "$*" >> "$RECORD"',
    '# volume ls prints one name per kind so the two removals are distinguishable.',
    'case "$1 $2" in',
    '  "volume ls") printf "moncho-deps-testhash-app-node-modules\\n" ;;',
    '  "image ls"|"ps -aq") printf "" ;;',
    'esac',
    'exit 0',
  ].join('\n');
  fs.writeFileSync(path.join(bin, 'docker'), stub, { mode: 0o755 });
  const script = [
    'set -euo pipefail',
    'log() { printf "LOG %s\\n" "$*"; }',
    'warn() { printf "WARN %s\\n" "$*" >&2; }',
    'die() { printf "DIE %s\\n" "$*" >&2; exit 1; }',
    `source ${JSON.stringify(path.join(root, 'bin/lib/uninstall.sh'))}`,
    'uninstall_purge',
  ].join('\n');
  const result = spawnSync('bash', ['-c', script], {
    encoding: 'utf-8',
    cwd: dir,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RECORD: record },
  });
  assert.equal(result.status, 0, result.stderr);
  const calls = fs.readFileSync(record, 'utf-8');
  assert.match(calls, /volume rm moncho-deps-testhash-app-node-modules/, 'the dependency volume is removed');
  assert.match(result.stdout, /dependency volume\(s\): rebuilt on the next run/);
});

test('the library survives being sourced on its own, with no workspace resolved', () => {
  // `bin/lib/container.sh` promises it works for a probe or a test that never ran the
  // runner's parser. The deps arrays are the trap: `${#DEPS_MOUNTS[@]}` on an unset array
  // is an unbound-variable error under `set -u`, not an empty list, so a bare source would
  // die before the agent ever started.
  const script = [
    'set -euo pipefail',
    'log() { :; }',
    'die() { printf "DIE %s\\n" "$*" >&2; exit 1; }',
    'warn() { printf "WARN %s\\n" "$*" >&2; }',
    'WORKSPACE=/tmp/moncho-standalone',
    'MONCHO_HOME=',
    'CONTAINER_NAME=moncho-test',
    'STATE_VOLUME=moncho-state-test',
    'STATE_MODE=volume',
    'PROJECT_IMAGE=moncho-test:latest',
    'ENV_FLAGS=()',
    'RUN_VERSION=1.0.0',
    'LATEST_VERSION=1.0.0',
    'CONTINUE=0',
    `source ${JSON.stringify(envLibrary)}`,
    `source ${JSON.stringify(publishLibrary)}`,
    `source ${JSON.stringify(library)}`,
    'build_run_args >/dev/null',
    'ensure_deps_writable',
    'printf "survived\\n"',
  ].join('\n');
  const result = spawnSync('bash', ['-c', script], { encoding: 'utf-8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /survived/);
});

test('stop removes the container but never asks docker to take its volumes', () => {
  // The whole point of a *named* volume is that it outlives the container. That only holds
  // while the removal stays a plain `docker rm`: with `-v`/`--volumes` docker drops the
  // container's volumes, and the tree the image seeded — and the session's own installs —
  // would be gone the moment the user ran `moncho-cli stop`.
  const { calls, result } = runStop();
  assert.equal(result.status, 0, result.stderr);

  const removals = calls.filter((call) => /^rm /.test(call));
  assert.ok(removals.length >= 1, `expected the container to be removed, got:\n${calls.join('\n')}`);
  for (const call of removals) {
    assert.doesNotMatch(call, /(^|\s)-v(\s|$)/, `docker rm must not take volumes: ${call}`);
    assert.doesNotMatch(call, /--volumes/, `docker rm must not take volumes: ${call}`);
  }
  // And nothing in the stop path removes a volume by name either.
  assert.ok(
    !calls.some((call) => /volume\s+(rm|prune)/.test(call)),
    `stop must not remove a volume, got:\n${calls.join('\n')}`
  );
});

test('the only volume removal in the lifecycle is the deliberate rebuild refresh', () => {
  // A source-level guard, because the failure it prevents is silent: a `-v` sneaked onto a
  // removal line would not fail any test until a user lost a dependency tree or a session.
  const source = fs.readFileSync(library, 'utf-8');
  for (const line of source.split('\n')) {
    if (!/\bdocker\s+rm\b/.test(line)) continue;
    assert.doesNotMatch(line, /(^|\s)-v(\s|$)/, `docker rm must not take volumes: ${line}`);
    assert.doesNotMatch(line, /--volumes/, `docker rm must not take volumes: ${line}`);
  }
  const volumeRemovals = [...source.matchAll(/docker volume rm/g)];
  assert.equal(volumeRemovals.length, 1, 'refresh_deps_volumes is the one removal, on the build path');
});

test('the same workspace resolves to the same volumes, so a restart reattaches its tree', () => {
  // Identity, not just shape: `stop` then `run` must name the *same* volumes, or the tree
  // built up over earlier sessions would be orphaned and a fresh empty one mounted instead.
  // `deps_volume_name` is a pure function of the workspace hash and the path, and this
  // proves it directly: the same input twice, never a fresh value.
  const script = [
    'set -euo pipefail',
    'WORKSPACE_HASH=testhash',
    `source ${JSON.stringify(commonLibrary)}`,
    'deps_volume_name /app/node_modules',
  ].join('\n');
  const run = () => spawnSync('bash', ['-c', script], { encoding: 'utf-8' });
  const first = run();
  const second = run();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(first.stdout.trim(), 'moncho-deps-testhash-app-node-modules');
  assert.equal(first.stdout, second.stdout, 'the name a restart resolves is the same one');
});