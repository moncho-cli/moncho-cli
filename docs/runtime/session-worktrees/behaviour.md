# Runtime — parallel sessions, one worktree each

Two monchos could not run in one workspace. The reason was never the agent: it holds no
lock, and sessions are already isolated per folder (`agent/sessions/<id>/`,
`docs/runtime/session-store`), so one session cannot reach into another. The reason was the
**runner**. `bin/lib/common.sh#resolve_workspace` derives the container name, the project
image and the state volume from `$PWD` alone —

```
CONTAINER_NAME="moncho-$WORKSPACE_HASH"
PROJECT_IMAGE="moncho-project:$WORKSPACE_HASH"
STATE_VOLUME="moncho-state-$WORKSPACE_HASH"
```

— and `bin/lib/container.sh#run_container` refuses to start while a container carrying that
workspace label is up. A second `moncho-cli run` therefore collides on the name before it
ever reaches the agent.

`moncho-cli session <name>` is the way through: a second agent process inside the container
that is already running, with its cwd set to a git worktree of its own.

## Why the checkout multiplies, not the container

Version A — one container, several agent processes — shares one bind mount, and a container
boundary would buy nothing there anyway: two agents in one checkout edit the same files and
run git in the same tree. So the thing that has to multiply is the **working tree**, and git
already has that: `git worktree`.

`bin/lib/worktree.sh#create_worktree` creates `<workspace>/.moncho/worktrees/<name>` on a new
branch `moncho/<name>`, off the current HEAD. Two sessions then have different files, on
different branches, off one repository, and integration is a single merge when the human is
ready for it.

Under `.moncho/` for two reasons at once: that directory is already excluded from the user's
history (`bin/lib/git.sh#ensure_local_excludes` writes the pattern into `.git/info/exclude`),
and it is inside the workspace, so the container's existing bind mount carries it in with no
extra `-v`.

## The cwd is what isolates the state

Every state path the agent uses is **relative** — `agent/sessions`, `agent/logs`,
`agent/thinking.md`, the tracking pair — and each is resolved through the sandbox against
`process.cwd()` (`utils/path-safety.js#resolveProjectPath`). With `-w` set to the session's
worktree, every one of those lands inside that worktree.

That is the whole isolation, and it is why no new environment knob was needed. The audit that
opened this work found three files shared by anything mounting the same `agent/` tree —
`agent/thinking.md` (truncated and rewritten per call by `api/ollama.js#captureThinking`),
`agent/logs/moncho.log` (appended and rotated by `utils/logger.js`) and
`.moncho/clipboard-watch.pid` — and a per-worktree cwd separates all three by construction.

## `--relative-paths` is load-bearing

The container sees the workspace at `/app`, while git writes a worktree's pointer for the
path it was created at. A default worktree writes an **absolute** `gitdir:` into its `.git`
file, which resolves to a directory that does not exist inside the container, so every git
command in the session fails.

`--relative-paths` (git 2.48+) writes `../../.git/worktrees/<name>` instead, which is correct
at either path. Measured against git 2.54.1: default → absolute, `--relative-paths` →
relative, and both survive a `cp -a` to a different absolute path. A git too old for the flag
is **refused** by name rather than used, because the failure it would produce happens later
and inside the container, where it is far harder to read.

## The agent is told which branch it is on

A model cannot infer a branch from a path, and a session that did not know another agent may
be editing the same repository would treat its tree as the only one. The runner created the
worktree and knows the branch, so it passes both through `docker exec -e`
(`MONCHO_WORKTREE`, `MONCHO_BRANCH`), and `utils/session-context.js#formatSessionBlock` states
them in the session block. It also passes the **host** path of the worktree
(`MONCHO_ORIGIN_PATH`), which is what lets the window title name the checkout rather than the
container's `/app` (`docs/interface/session-title`).

The line is **conditional**. The block is constant for a session precisely so a provider
prompt cache keeps hitting, so an ordinary session's block must stay byte-identical — no
empty line, no placeholder. The gate is the **worktree**, not the branch: the runner reports
the branch for an ordinary run too (the window title names it), and "not on the main checkout"
would be a lie there. `utils/session-version.js#sessionWorktree` reads the pair, and a
blank or absent value means "no worktree".

## One container, joined rather than created

`bin/lib/container.sh#attach_session` uses `docker exec`, not a second `docker run`: the
container is already up, and a second `docker run` in the same workspace collides on the
`$PWD`-derived name — which is the refusal this whole capability exists to get around. The
worktree is a **host** path, so the cwd is translated to its `/app/...` form rather than
passed through, and a worktree outside the workspace is refused.

The agent's own arguments (`--exec`, `--turns`, `--prompt`, `--mode`) travel **after** the
entrypoint, exactly as they do on `docker run` (`docs/runtime/run-flags`): everything before
the container name is a docker flag, so an `--exec` placed there would be read by docker
rather than by the agent. `session` itself carries this program's positional words
(`list`, `remove`, a name), which never reach `AGENT_ARGS` — the agent has no grammar for
them.

A tty is taken only when there is one, the same rule `run_container` applies: a `--exec`-style
run takes the line CLI, and a TUI painted into a pipe corrupts whatever captured it.

## The read-only `.git` shadow stays

A session worktree shares the one `.git`, and a commit writes the index, objects and refs —
all inside `.git`. It is tempting to conclude the container's read-only `.git` mount
(`bin/lib/container.sh#build_run_args`) has to become writable. It does not, because **the
agent never commits**: staging and committing are the human's, which is why the fence and the
worktree design do not conflict.

Measured with the whole `.git` tree unwritable and `GIT_OPTIONAL_LOCKS=0` set, every
operation the agent performs still succeeds — `status`, `diff`, `log`, `rev-parse`,
`branch --show-current`, `ls-files`, `show`. The two that fail are `git add` and
`git commit` (`Unable to create …/worktrees/<name>/index.lock`), which is exactly the
boundary `docs/agent/host-fence` wants.

Making it writable would buy nothing and cost the fence: it would require shadowing
`.git/hooks/` and `.git/config` read-only in turn, and those are the two host-executed paths
the fence exists to keep unwritable.

## Removal keeps the branch

`bin/lib/worktree.sh#remove_worktree` removes the worktree and **keeps the branch** by
default, because the branch is where the session's work actually lives. `--delete-branch` is
the explicit way to say the work is not wanted, and it refuses a branch holding unmerged
commits unless `--force` says so too.

The merge check runs **before** the worktree is removed, and the order is the contract: a
refusal that had already deleted the worktree would leave the tree gone and the branch behind,
with no worktree left for the `--force` retry to find. Refusing first means a refusal changes
nothing.

## Ready to integrate: the signal, and the sync it triggers

A session's work sits in its worktree **uncommitted**: inside the container `.git` is mounted
read-only, so the agent can edit but cannot stage or commit (`docs/agent/host-fence`). The host
is therefore the only thing that can turn a session's tree into a commit, and this section is
where it does that.

### The signal is the checklist's own status line

No new file is invented for this. A session already keeps a checklist, and that checklist
already carries a canonical status line: `status: done` is exactly "this work is finished",
written by the agent as it completes its own items. Reading it is deterministic — one anchored
line, a closed vocabulary — where asking a model would not be, and it needs no cooperation
beyond the tracking the agent already does.

`bin/lib/worktree.sh#worktree_ready` is that rule, and it requires **two** conditions:

1. the newest session's checklist reads `status: done`; and
2. no live marker for that session (`docs/runtime/session-live`).

The second is what keeps a sync from racing a running session: a session marked live may still
be mid-turn, and integrating a tree an agent is editing would capture a half-written state.
`worktree_checklist_done()` anchors the line at its start and matches `done` as a whole word,
so `status: done` and `status: done: something` count while `status: not done` does not.

The **newest** session folder answers for the worktree, by the same id sort `listSessions()`
and `--continue` use, so the host reads the checklist of the conversation the session was
actually in.

A session that changed nothing is **not** ready: there is nothing to merge, and committing it
would make an empty commit. That is not a failure, and the caller is told so rather than being
given a merge that does not happen.

### The sync runs on the main path

`bin/lib/worktree.sh#integrate_worktree` is the sync. The **main checkout is the one that
merges**, which is what makes it deterministic: the session's tree is committed on its own
branch and then merged here, on the branch the user is standing on.

- `worktree_commit_session()` is the step the agent cannot take — it stages and commits in the
  worktree, on the host, where `.git` is writable. A session that already committed by hand has
  nothing staged and is left alone, because an empty commit would be a lie about what happened.
- The merge is `--no-ff`, so the work arrives as a unit with something in the history to point
  at. Nothing is pushed: a push is the user's to make.
- A **dirty checkout is refused before the session is committed**, so a refusal changes nothing
  rather than leaving a commit behind for a sync the user was told did not happen.
- A conflicting merge is left **in progress** and reported, never aborted. The conflict is the
  user's to resolve, and a sync that threw the merge away would be worse than the conflict.

`--force` overrides readiness, and only the caller applies it: `worktree_ready()` answers "is
it ready" the same way wherever it is asked, so the report and the gate cannot disagree.

`moncho-cli session status` names each session's readiness with that same rule, and
`moncho-cli session sync <name>` runs the sync. Both are host operations and need no container.

## Exclusions cover a worktree's own top level

A worktree is a working tree of its own with its own top level, and it reads the one shared
exclude file. Ignore patterns are matched relative to the top level of the tree being
examined, so a pattern anchored to the workspace's path from the repository root
(`/${rel}/agent/`) matches nothing inside a session — the agent's state would show as
untracked in every parallel session.

`bin/lib/git.sh#ensure_local_excludes` therefore writes the three patterns a second time,
anchored to the top level (`/.moncho/`, `/.moncho.clipboard.*`, `/agent/`). Anchored, never
bare: a bare `agent/` would also hide `docs/agent/`. When the workspace *is* the repository
root the two sets are identical and each pattern is written once, so the ordinary case is
unchanged.

## See also

- The session store the isolation builds on: `docs/runtime/session-store`
- Which sessions are running: `docs/runtime/session-live`
- The fence the read-only `.git` belongs to: `docs/agent/host-fence`
- The arguments that travel to the agent: `docs/runtime/run-flags`
- The companion seam `session` must not fall into: `docs/runtime/cli-subcommands`
- Proof: `tests/session-worktrees.test.js`
