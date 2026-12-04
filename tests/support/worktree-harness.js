import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/**
 * Shared harness for the session-worktree suites
 * (`docs/runtime/session-worktrees`).
 *
 * Two suites drive the same machinery and neither should reimplement it: the one that
 * covers creating, listing and removing a session's worktree, and the one that covers the
 * "ready to integrate" signal and the sync it triggers. Everything here reaches the real
 * thing — the shell libraries are sourced and called, and the subcommand is reached through
 * the real `bin/moncho-cli` with a stub `docker` on PATH — so nothing is a copy of the logic.
 */

export const root = path.resolve(import.meta.dirname, '..', '..');
export const worktreeLib = path.join(root, 'bin/lib/worktree.sh');
export const gitLib = path.join(root, 'bin/lib/git.sh');
export const cli = path.join(root, 'bin/moncho-cli');

/**
 * Source the real worktree library and run a snippet against it.
 *
 * `log`/`note`/`warn`/`die` are stubbed the way `bin/lib/common.sh` defines them: `note`
 * writes to stderr, which is what lets a function whose stdout is a return value still say
 * something to the terminal without corrupting that value.
 */
export function withWorktree(repo, snippet) {
  const script = [
    'set -euo pipefail',
    'log() { printf "LOG %s\\n" "$*"; }',
    'note() { printf "NOTE %s\\n" "$*" >&2; }',
    'warn() { printf "WARN %s\\n" "$*"; }',
    'die() { printf "DIE %s\\n" "$*" >&2; exit 1; }',
    `WORKSPACE=${JSON.stringify(repo)}`,
    `source ${JSON.stringify(gitLib)}`,
    `source ${JSON.stringify(worktreeLib)}`,
    snippet,
  ].join('\n');
  const result = spawnSync('bash', ['-c', script], { encoding: 'utf-8' });
  return { out: (result.stdout ?? '').trim(), err: (result.stderr ?? '').trim(), status: result.status };
}

/**
 * A throwaway git repository with one commit, and its path.
 *
 * The exclude patterns are seeded because every workspace moncho touches has had
 * `prepare_workspace_git()` run in it (`bin/lib/git.sh#ensure_local_excludes`). Without them
 * `.moncho/` and `agent/` read as untracked, so a checkout the user has not touched would
 * look dirty to `integrate_worktree`.
 */
export function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-session-'));
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf-8' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git('add', 'a.txt');
  git('commit', '-qm', 'first');
  withWorktree(repo, 'ensure_local_excludes >/dev/null');
  return repo;
}

/** A directory holding a stub `docker` that records its argv and exits 0. */
export function stubDocker({ running = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-docker-'));
  const body = [
    '#!/bin/sh',
    '# Record the invocation, then answer the few queries the runner makes.',
    'printf "%s\\n" "$*" >> "$DOCKER_LOG"',
    'case "$1" in',
    '  info) exit 0 ;;',
    `  ps) ${running ? 'printf "abc123\\n"' : ':'} ; exit 0 ;;`,
    '  exec|run|start|stop|rm|build|port) exit 0 ;;',
    'esac',
    'exit 0',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'docker'), `${body}\n`, { mode: 0o755 });
  return dir;
}

/** Run the real entry point in `repo`, with a stub docker, capturing the docker argv. */
export function runCli(args, repo, { running = true } = {}) {
  const dockerDir = stubDocker({ running });
  const logFile = path.join(dockerDir, 'docker.log');
  fs.writeFileSync(logFile, '');
  const result = spawnSync('bash', [cli, ...args], {
    cwd: repo,
    encoding: 'utf-8',
    env: { ...process.env, PATH: `${dockerDir}:${process.env.PATH}`, DOCKER_LOG: logFile },
  });
  return {
    out: result.stdout ?? '',
    err: result.stderr ?? '',
    status: result.status,
    dockerLog: fs.readFileSync(logFile, 'utf-8'),
  };
}

/** The host path of one session's worktree. */
export const worktreePath = (repo, name) => path.join(repo, '.moncho', 'worktrees', name);

/**
 * Give a session worktree a session folder whose `task.md` carries `status: <value>`.
 *
 * A session's store is cwd-relative, so it lives inside the worktree; the id is a date stamp
 * and the newest wins, exactly as `listSessions()` and `--continue` read it.
 */
export function seedSession(repo, name, status, { id = '2026-01-01T00-00-00-000Z' } = {}) {
  const dir = path.join(worktreePath(repo, name), 'agent', 'sessions', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'task.md'), `# Task list\n\nstatus: ${status}\n\n## Items\n\n- [x] one\n`);
  return dir;
}

/** Mark a session live by writing the marker its own registry holds. */
export function markLive(repo, name, pid, { id = '2026-01-01T00-00-00-000Z' } = {}) {
  const dir = path.join(worktreePath(repo, name), '.moncho', 'live');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, pid, at: '2026-01-01T00:00:00.000Z' }));
}
