import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/**
 * Publishing a container port to the host (`docs/runtime/published-ports`).
 *
 * `MONCHO_PUBLISH` is the one env-file name the *runner* reads rather than forwards. A `-p`
 * flag belongs to `docker run`, so it must exist before the container does — and the env file
 * is sourced as shell (`bin/lib/env.sh#load_env_file` uses `set -a`), which is what puts the
 * value in the process's environment in time. The forwarding channel could never carry it:
 * `build_env_flags` emits `-e NAME`, which is a variable *inside* the container, never a flag
 * on the host.
 *
 * `bin/lib/publish.sh` is a shell library, so the suite sources the real file and reads what
 * it builds: nothing here is a copy of the logic. No docker daemon is involved — the argv is
 * decided before `docker run` is ever called.
 */

const root = path.resolve(import.meta.dirname, '..');
const publishLib = path.join(root, 'bin/lib/publish.sh');
const library = path.join(root, 'bin/lib/container.sh');
const envLibrary = path.join(root, 'bin/lib/env.sh');
const startSh = path.join(root, 'start.sh');

/** Source the real publish library and run a snippet against it. */
function withPublish(snippet, { value } = {}) {
  const script = [
    'set -euo pipefail',
    'die() { printf "DIE %s\\n" "$*" >&2; exit 1; }',
    'warn() { printf "WARN %s\\n" "$*" >&2; }',
    value === undefined ? ':' : `MONCHO_PUBLISH=${JSON.stringify(value)}`,
    `source ${JSON.stringify(publishLib)}`,
    snippet,
  ].join('\n');
  const result = spawnSync('bash', ['-c', script], { encoding: 'utf-8' });
  return { result, stdout: result.stdout.trim(), stderr: result.stderr };
}

/**
 * The environment a child gets: this process's, minus `MONCHO_PUBLISH`.
 *
 * The value under test is always the one the snippet *sets*, so an inherited one is noise
 * that turns an "unset" case green or red for a reason the suite never meant to test. It is
 * not hypothetical: `./start.sh` forwards every name the checkout's `.env` defines, so a
 * maintainer who publishes a port has `MONCHO_PUBLISH` exported inside the container, where
 * `npm test` runs — and the three "unset" cases below then see their own machine's config.
 */
function envWithoutPublish() {
  const env = { ...process.env };
  delete env.MONCHO_PUBLISH;
  return env;
}

/** Build the full `docker run` argv through the real `build_run_args()`. */
function runArgs(value, { snippet = '' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-publish-'));
  const script = [
    'set -euo pipefail',
    'log() { :; }',
    'die() { printf "DIE %s\\n" "$*" >&2; exit 1; }',
    'warn() { printf "WARN %s\\n" "$*" >&2; }',
    `WORKSPACE=${JSON.stringify(dir)}`,
    'MONCHO_HOME=',
    'CONTAINER_NAME=moncho-test',
    'STATE_VOLUME=moncho-state-test',
    'MOUNT_MODE=bind',
    'STATE_MODE=volume',
    'PROJECT_IMAGE=moncho-test:latest',
    'ENV_FLAGS=()',
    'RUN_VERSION=1.0.0',
    'LATEST_VERSION=1.0.0',
    'CONTINUE=0',
    value === undefined ? ':' : `MONCHO_PUBLISH=${JSON.stringify(value)}`,
    `source ${JSON.stringify(envLibrary)}`,
    `source ${JSON.stringify(publishLib)}`,
    `source ${JSON.stringify(library)}`,
    'build_run_args',
    'printf "%s\\n" "${RUN_ARGS[@]}"',
    snippet,
  ].join('\n');
  const result = spawnSync('bash', ['-c', script], { encoding: 'utf-8', cwd: dir, env: envWithoutPublish() });
  return { args: result.stdout.split('\n').filter(Boolean), status: result.status, stderr: result.stderr };
}

/** The values of every `-p` flag in an argv, in order. */
function published(args) {
  return args.filter((arg, index) => args[index - 1] === '-p');
}

test('a bare port publishes on loopback rather than every interface', () => {
  const { result, stdout } = withPublish('normalize_publish_spec "$MONCHO_PUBLISH"', { value: '34001' });
  assert.equal(result.status, 0, result.stderr);
  // The short form is the one people write, and it must not silently put a dev server on
  // the network: docker's own bare `-p 34001:34001` binds 0.0.0.0.
  assert.equal(stdout, '127.0.0.1:34001:34001');
});

test('an explicit mapping is taken as written', () => {
  const cases = {
    '34001:3000': '34001:3000',
    '0.0.0.0:34001:3000': '0.0.0.0:34001:3000',
    '8080:80/udp': '8080:80/udp',
    '127.0.0.1:34001:34001/tcp': '127.0.0.1:34001:34001/tcp',
  };
  for (const [spec, expected] of Object.entries(cases)) {
    const { result, stdout } = withPublish('normalize_publish_spec "$MONCHO_PUBLISH"', { value: spec });
    assert.equal(result.status, 0, `${spec}: ${result.stderr}`);
    assert.equal(stdout, expected, `${spec} is passed through unchanged`);
  }
});

test('a port outside 1-65535 or a non-numeric field is refused', () => {
  for (const spec of ['0', '65536', 'abc', '8080:', ':80', '8080:0', '8080:70000', '8080:80/icmp', '1:2:3:4']) {
    const { result } = withPublish('normalize_publish_spec "$MONCHO_PUBLISH"', { value: spec });
    assert.notEqual(result.status, 0, `"${spec}" must be unusable`);
  }
});

test('no MONCHO_PUBLISH publishes nothing at all', () => {
  const { args } = runArgs(undefined);
  assert.deepEqual(published(args), [], `expected no -p flag, got:\n${args.join('\n')}`);
  // And an empty value is the same as unset, rather than an empty flag.
  assert.deepEqual(published(runArgs('').args), []);
});

test('each configured port becomes one -p flag, in order', () => {
  const { args, status, stderr } = runArgs('34001, 3000:3000, 0.0.0.0:8080:80');
  assert.equal(status, 0, stderr);
  assert.deepEqual(published(args), ['127.0.0.1:34001:34001', '3000:3000', '0.0.0.0:8080:80']);
});

test('the flags are docker run flags: they precede the image name', () => {
  const { args } = runArgs('34001');
  const imageIndex = args.indexOf('moncho-test:latest');
  const flagIndex = args.indexOf('-p');
  assert.ok(imageIndex > -1, 'the image is named');
  assert.ok(flagIndex > -1 && flagIndex < imageIndex,
    `-p must come before the image or docker reads it as the command:\n${args.join('\n')}`);
});

test('an unusable MONCHO_PUBLISH stops the run and names the spec', () => {
  const { status, stderr } = runArgs('34001,abc');
  assert.notEqual(status, 0, 'an unusable spec must not be silently dropped');
  assert.match(stderr, /abc/, 'the offending spec is named');
  assert.match(stderr, /MONCHO_PUBLISH/, 'the variable is named');
});

test('status describes the resolved set, and publishes nothing when unset', () => {
  const { args } = runArgs('34001,8080:80', { snippet: 'printf "DESC:%s\\n" "$(describe_publish)"' });
  assert.ok(args.includes('DESC:127.0.0.1:34001:34001, 8080:80'), `got:\n${args.join('\n')}`);

  const empty = runArgs(undefined, { snippet: 'printf "DESC:%s\\n" "$(describe_publish)"' });
  assert.ok(empty.args.includes('DESC:'), 'an unset set describes nothing');
});

test('the host-side ports of the set are listed for comparison with the running container', () => {
  const { args } = runArgs('34001,3000:3000', { snippet: 'printf "HOSTS:%s|\\n" "$(publish_host_ports)"' });
  const line = args.find((arg) => arg.startsWith('HOSTS:'));
  assert.ok(line, `got:\n${args.join('\n')}`);
  // Sorted, deduplicated, one trailing space — the shape `docker port` is folded into.
  assert.equal(line, 'HOSTS:3000 34001 |');
});

/** Drive the real `start.sh` with a stub `docker` that prints the argv it would receive. */
function startShArgv(value) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-startsh-'));
  fs.mkdirSync(path.join(scratch, 'bin', 'lib'), { recursive: true });
  for (const lib of ['clipboard-watch.sh', 'env.sh', 'publish.sh']) {
    fs.copyFileSync(path.join(root, 'bin', 'lib', lib), path.join(scratch, 'bin', 'lib', lib));
  }
  fs.copyFileSync(startSh, path.join(scratch, 'start.sh'));
  fs.writeFileSync(path.join(scratch, '.env'), value === undefined ? '' : `MONCHO_PUBLISH="${value}"\n`);

  const binDir = path.join(scratch, 'stub-bin');
  fs.mkdirSync(binDir);
  fs.writeFileSync(path.join(binDir, 'docker'), [
    '#!/bin/sh',
    'case "$1" in',
    '  image) exit 0 ;;',
    '  run) for a in "$@"; do printf "%s\\n" "$a"; done; exit 0 ;;',
    'esac',
    'exit 0',
  ].join('\n'), { mode: 0o755 });

  const result = spawnSync('bash', [path.join(scratch, 'start.sh'), 'run'], {
    cwd: scratch,
    encoding: 'utf-8',
    // The scratch `.env` is the only source of the value here, so an inherited one must not
    // reach the script: `load_env_file` sources the file, but an already-exported variable
    // would be visible to `build_publish_flags` regardless (see `envWithoutPublish`).
    env: { ...envWithoutPublish(), PATH: `${binDir}:${process.env.PATH}` },
  });
  return result;
}

test('start.sh forwards the published ports to docker run', () => {
  const result = startShArgv('34001,3000:3000');
  assert.equal(result.status, 0, result.stderr);
  const args = result.stdout.split('\n').filter(Boolean);
  assert.deepEqual(published(args), ['127.0.0.1:34001:34001', '3000:3000'],
    `start.sh must publish what the env file configures, got:\n${result.stdout}`);
  // The image comes before the command, exactly as in the runner's argv: everything after it
  // is the *command*. `moncho` alone is ambiguous (it is also the container's name), so the
  // comparison is against `node`, the command the image is handed.
  assert.ok(args.indexOf('-p') < args.indexOf('node'), 'the flags are docker run flags');
});

test('start.sh publishes nothing when the env file does not say so', () => {
  const result = startShArgv(undefined);
  assert.equal(result.status, 0, result.stderr);
  const args = result.stdout.split('\n').filter(Boolean);
  assert.deepEqual(published(args), [], 'an unconfigured checkout joins no port to the host');
});
