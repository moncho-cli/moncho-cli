#!/usr/bin/env bash
# A **worktree per session**: the git-level answer to "run two monchos at once".
#
# Two agents in one container still share one bind mount, and a container boundary buys
# nothing there — both processes would edit the same files and run git in the same
# checkout. A git worktree is what makes the *checkouts* multiply instead: each session
# gets its own directory, on its own branch, off the same repository, so two sessions
# genuinely cannot collide and integration is one merge at the end.
#
# Why the worktrees live under `.moncho/worktrees/`: `.moncho/` is already excluded from
# the user's history (`bin/lib/git.sh#ensure_local_excludes` writes the pattern into
# `.git/info/exclude`), so a session's working tree, its `agent/` state and its scratch
# files all inherit that exclusion with no new rule to keep in step. They also sit inside
# the workspace, which matters twice over: the container's bind mount carries them in with
# no extra `-v`, and `$PWD` inside the container is the worktree, so every cwd-relative
# state path (`agent/sessions`, `agent/logs`, `agent/thinking.md`) lands there too.
#
# `--relative-paths` (git >= 2.48) is not a nicety. A default worktree writes an
# **absolute** `gitdir:` pointer into its `.git` file, and the container sees the workspace
# at `/app` while git wrote the pointer for the host's path — so an absolute pointer
# resolves to a directory that does not exist there and every git command in the worktree
# fails. The relative form (`../../.git/worktrees/<name>`) is correct at either path.
# Verified against git 2.54.1: default -> absolute, `--relative-paths` -> relative, and
# both survive a `cp -a` to a different absolute path (tests/session-worktrees.test.js,
# "the .git pointer is relative, so the worktree survives the container path").
#
# Sourced by bin/moncho-cli; never executed on its own. It needs `log`, `warn` and `die`
# from lib/common.sh and `WORKSPACE` from `resolve_workspace`, so it is sourced after both.

# Where this workspace's session worktrees live. Inside `.moncho/`, so the exclusion and
# the bind mount both already cover it.
WORKTREE_DIR_NAME="worktrees"
# The branch prefix every session branch carries, so a session's branch is distinguishable
# from the user's own in `git branch` and in a merge conflict.
WORKTREE_BRANCH_PREFIX="moncho/"

# The directory holding the worktrees of this workspace.
worktree_root() {
  printf '%s/%s/%s' "$WORKSPACE" ".moncho" "$WORKTREE_DIR_NAME"
}

# The minimum git that understands `--relative-paths`. Older git cannot produce a pointer
# that survives the container's `/app`, so the runner refuses rather than creating a
# worktree that will fail on first use inside the container.
WORKTREE_MIN_GIT_MAJOR=2
WORKTREE_MIN_GIT_MINOR=48

# Does this git support `--relative-paths`?
worktree_git_supports_relative() {
  local version major minor
  version="$(git --version 2>/dev/null)" || return 1
  # `git version 2.54.1` — take the two numbers that matter, ignoring any suffix.
  version="${version##* }"
  major="${version%%.*}"
  minor="${version#*.}"
  minor="${minor%%.*}"
  case "$major$minor" in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ "$major" -gt "$WORKTREE_MIN_GIT_MAJOR" ] && return 0
  [ "$major" -eq "$WORKTREE_MIN_GIT_MAJOR" ] && [ "$minor" -ge "$WORKTREE_MIN_GIT_MINOR" ]
}

# A session name, or `INVALID_WORKTREE_NAME`.
#
# The name becomes a path segment *and* a branch suffix, so the rule is stated once and
# both callers obey it. Deliberately strict: letters, digits, dot, underscore and dash
# only. That admits no `/` and no `..` (so the path can never escape the root), and it also
# keeps the branch name valid, since git's own rules would otherwise reject a name this
# function had already accepted. A leading dash is refused for a different reason: git
# would read it as a flag.
safe_worktree_name() {
  local name="${1:-}"
  case "$name" in
    ''|.*|-*|*/*|*..*|*\\*)
      die "'$name' is not a usable session name
       use letters, digits, dot, underscore and dash (for example: fix-parser)" ;;
  esac
  case "$name" in
    *[!A-Za-z0-9._-]*)
      die "'$name' is not a usable session name
       use letters, digits, dot, underscore and dash (for example: fix-parser)" ;;
  esac
  printf '%s' "$name"
}

# The worktree directory of one session: `<workspace>/.moncho/worktrees/<name>`.
worktree_path() {
  printf '%s/%s' "$(worktree_root)" "$(safe_worktree_name "$1")"
}

# The branch of one session: `moncho/<name>`.
worktree_branch() {
  printf '%s%s' "$WORKTREE_BRANCH_PREFIX" "$(safe_worktree_name "$1")"
}

# Is this session already registered as a worktree of this repository?
worktree_exists() {
  local path
  path="$(worktree_path "$1")"
  git -C "$WORKSPACE" worktree list --porcelain 2>/dev/null | grep -qxF "worktree $path"
}

# The base a session branches from: the current HEAD, so a session starts where the user
# is rather than where the repository's default branch happens to point.
worktree_base() {
  git -C "$WORKSPACE" rev-parse --abbrev-ref HEAD 2>/dev/null || printf 'HEAD'
}

# Create one session worktree, or fail saying which of the three reasons it was.
#
# Idempotent in the sense that matters for a session: an existing worktree is reported and
# reused rather than recreated, because the second `moncho-cli session <name>` is how a user
# rejoins the session they started a moment ago — and recreating it would throw away
# whatever that session has already done.
create_worktree() {
  local name path branch base
  name="$(safe_worktree_name "$1")"
  path="$(worktree_path "$name")"
  branch="$(worktree_branch "$name")"

  [ -n "$(workspace_git_root)" ] || die "no git repository at $WORKSPACE: a session worktree needs one"

  if worktree_exists "$name"; then
    note "Reusing the existing worktree for session '$name' ($path)"
    printf '%s' "$path"
    return 0
  fi

  # A directory at the target with no worktree registered behind it is the leftover of a
  # removed or interrupted run. `git worktree add` would refuse it; say what it is instead
  # of letting git's own message ("already exists") send the reader looking for a worktree.
  if [ -e "$path" ]; then
    die "$path exists but is not a registered worktree
       remove it, or pick another session name ('moncho-cli session list')"
  fi

  # A branch that already exists cannot be created again, and `git worktree add -b` would
  # fail on it. The likely cause is a session whose worktree was removed while its branch
  # was kept (the branch holds the work, so `remove_worktree` keeps it by default).
  if git -C "$WORKSPACE" show-ref --verify --quiet "refs/heads/$branch"; then
    die "branch '$branch' already exists
       check it out yourself with 'git worktree add $path $branch', or pick another
       session name — or delete the branch if it holds nothing you want"
  fi

  if ! worktree_git_supports_relative; then
    die "git $(git --version 2>/dev/null | sed 's/^git version //') is too old for session worktrees
       they need 'git worktree add --relative-paths' (git ${WORKTREE_MIN_GIT_MAJOR}.${WORKTREE_MIN_GIT_MINOR}+),
       because the container sees this workspace at /app and only a relative pointer survives that"
  fi

  mkdir -p "$(worktree_root)"
  base="$(worktree_base)"

  # `--relative-paths` is the whole reason this works inside the container; see the header.
  if ! git -C "$WORKSPACE" worktree add --relative-paths "$path" -b "$branch" >/dev/null; then
    die "could not create the worktree for session '$name'"
  fi

  note "Created session '$name' on branch $branch (from $base)"
  printf '%s' "$path"
}

# Every session worktree of this workspace, one name per line, sorted.
list_worktrees() {
  local root path name
  root="$(worktree_root)"
  git -C "$WORKSPACE" worktree list --porcelain 2>/dev/null \
    | sed -n 's/^worktree //p' \
    | while IFS= read -r path; do
        case "$path" in
          "$root"/*)
            name="${path#"$root"/}"
            # A nested segment cannot come from `create_worktree`, but a hand-made
            # directory could sit here; it is not a session, so it is not listed.
            case "$name" in */*) continue ;; esac
            printf '%s\n' "$name"
            ;;
        esac
      done | sort
}

# Remove one session worktree.
#
# The **branch is kept by default**, and that is the point: the branch is where the
# session's work actually lives, so removing the worktree cleans up the directory without
# discarding anything. `--delete-branch` is the explicit way to say the work is not wanted,
# and it refuses to drop a branch with unmerged commits unless `--force` says so too.
remove_worktree() {
  local name path branch delete_branch=0 force=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --delete-branch) delete_branch=1; shift ;;
      --force) force=1; shift ;;
      *) break ;;
    esac
  done
  name="$(safe_worktree_name "${1:-}")"
  path="$(worktree_path "$name")"
  branch="$(worktree_branch "$name")"

  if ! worktree_exists "$name"; then
    warn "no worktree for session '$name' ($path)"
    return 0
  fi

  # The merge check comes **before** the worktree is removed, and the order is the whole
  # point: `--delete-branch` without `--force` refuses a branch holding unmerged commits, and
  # a refusal that had already deleted the worktree would leave the session's tree gone and
  # its branch behind — with no worktree left for the `--force` retry to find, so the branch
  # could never be cleaned up. Refusing first means a refusal changes nothing.
  #
  # `git branch -d`'s own rule, stated explicitly: with no upstream configured (a session
  # branch has none) it refuses a branch that is not an ancestor of HEAD.
  if [ "$delete_branch" = "1" ] && [ "$force" != "1" ]; then
    if ! git -C "$WORKSPACE" merge-base --is-ancestor "refs/heads/$branch" HEAD 2>/dev/null; then
      die "branch '$branch' has commits that are not merged
       merge it, or pass --force to discard the work it holds"
    fi
  fi

  # `--force` because a session's worktree is dirty by definition — it is a working tree an
  # agent has been editing. The refusal it overrides is git's, and the work is on the branch.
  git -C "$WORKSPACE" worktree remove --force "$path" >/dev/null 2>&1 \
    || die "could not remove the worktree for session '$name'"

  if [ "$delete_branch" = "1" ]; then
    # The merge question was settled above, so this is the mechanical deletion: `-D` when
    # `--force` said the work is not wanted, `-d` otherwise (which re-checks, and cannot
    # refuse here — the branch was just proven merged).
    if [ "$force" = "1" ]; then
      git -C "$WORKSPACE" branch -D "$branch" >/dev/null 2>&1 || true
    else
      git -C "$WORKSPACE" branch -d "$branch" >/dev/null 2>&1 || true
    fi
    log "Removed session '$name' and its branch $branch"
    return 0
  fi

  log "Removed the worktree for session '$name'; branch $branch is kept"
}

# ---------------------------------------------------------------------------
# Ready to integrate: the deterministic signal, and the sync it triggers
# ---------------------------------------------------------------------------
#
# A session's work sits in its worktree and, because the container's `.git` is read-only
# (`docs/agent/host-fence`), it sits there **uncommitted** — the agent can edit files but
# cannot stage or commit them. So the host is the only thing that can turn a session's tree
# into a commit, and this section is where it does that.
#
# The signal is not a new file. A session already keeps a checklist, and that checklist
# already carries a **canonical status line** (`utils/tracking-format.js#isCanonicalStatus`):
# `status: done` is exactly "this work is finished", written by the agent as it completes its
# own items. Reading it is deterministic — one anchored line, a closed vocabulary — where
# asking the model would not be, and it needs no cooperation from the agent beyond the
# tracking it already does.
#
# Two conditions, both required:
#
#   1. **the newest session's checklist says `status: done`** — the work is finished; and
#   2. **no live marker for that session** — nobody is still in it (`utils/session-live.js`).
#
# The second is what keeps the sync from racing a running session: a session marked live may
# still be mid-turn, and integrating a tree an agent is editing would capture a half-written
# state.

# The sessions directory inside a session's worktree. Every state path is cwd-relative
# (`docs/runtime/session-worktrees`), so a session's store lives in its own worktree.
worktree_sessions_dir() {
  printf '%s/agent/sessions' "$(worktree_path "$1")"
}

# The checklist of the session a worktree last used: the **newest** session folder's
# `task.md`, or empty when there is none. A session id is a date stamp and sorts
# lexicographically, so the folder name's order is the date order `listSessions()` uses —
# and the host reads the checklist of the conversation the session was actually in.
worktree_latest_task() {
  local dir newest
  dir="$(worktree_sessions_dir "$1")"
  [ -d "$dir" ] || return 0
  # `sort -r` on the id: newest first. Every folder here was named by the recorder, so the
  # name *is* the date the listing sorts by.
  newest="$(find "$dir" -mindepth 1 -maxdepth 1 -type d -exec basename {} \; 2>/dev/null | sort -r | head -n 1)"
  [ -n "$newest" ] || return 0
  [ -f "$dir/$newest/task.md" ] || return 0
  printf '%s' "$dir/$newest/task.md"
}

# Is the session's checklist finished? The status line, read the way the format module
# defines it: anchored at the start of the line, and `done` as a whole word so `done`
# and `done: something` both count while `not done` does not.
worktree_checklist_done() {
  local file="$1" line
  [ -n "$file" ] && [ -f "$file" ] || return 1
  line="$(grep -m1 '^status:' "$file" 2>/dev/null || true)"
  [ -n "$line" ] || return 1
  printf '%s' "$line" | sed 's/^status:[[:space:]]*//' | grep -qiE '^done\b'
}

# Is a session's own process still running? Read through the live registry
# (`utils/session-live.js` writes `.moncho/live/<id>.json`, and the worktree keeps its own
# inside itself). A marker naming a dead pid is a crash, not a live session, so the pid is
# asked about rather than the file.
worktree_session_live() {
  local name id marker pid
  name="$1"
  for marker in "$(worktree_path "$name")"/.moncho/live/*.json; do
    [ -f "$marker" ] || continue
    pid="$(sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$marker" | head -n 1)"
    [ -n "$pid" ] || continue
    if kill -0 "$pid" 2>/dev/null; then
      return 0
    fi
  done
  return 1
}

# Is this session finished and safe to integrate? Prints a one-line reason and returns
# non-zero when it is not. `--force` in the caller is what overrides this, never this
# function: the question "is it ready" is answered the same way wherever it is asked.
worktree_ready() {
  local name path task
  name="$(safe_worktree_name "$1")"
  path="$(worktree_path "$name")"

  worktree_exists "$name" || { printf 'no worktree for session %s' "$name"; return 1; }

  if worktree_session_live "$name"; then
    printf 'session %s is still running' "$name"
    return 1
  fi

  task="$(worktree_latest_task "$name")"
  if [ -z "$task" ]; then
    printf 'session %s has no checklist to read' "$name"
    return 1
  fi
  if ! worktree_checklist_done "$task"; then
    printf 'session %s is not finished (its checklist is not "status: done")' "$name"
    return 1
  fi

  # A session that changed nothing is trivially "ready", but merging it is a no-op and
  # committing it would make an empty commit. That is not a failure — it is just nothing to
  # do — and the caller is told so rather than being given a merge that does not happen.
  if [ -z "$(git -C "$path" status --porcelain 2>/dev/null)" ] \
    && git -C "$WORKSPACE" merge-base --is-ancestor "refs/heads/$(worktree_branch "$name")" HEAD 2>/dev/null; then
    printf 'session %s has nothing to integrate' "$name"
    return 1
  fi

  return 0
}

# Commit whatever a session left in its worktree, **on its own branch**, on the host.
#
# This is the step the agent cannot take: inside the container `.git` is mounted read-only,
# so `git add` and `git commit` fail there by design (`docs/agent/host-fence`). The host
# runs as the user, with a writable `.git`, so it is the thing that turns the session's
# working tree into a commit.
#
# A session that already committed by hand has nothing staged and is left alone: an empty
# commit would be a lie about what happened.
worktree_commit_session() {
  local name path branch
  name="$(safe_worktree_name "$1")"
  path="$(worktree_path "$name")"
  branch="$(worktree_branch "$name")"

  if [ -z "$(git -C "$path" status --porcelain 2>/dev/null)" ]; then
    return 0
  fi

  git -C "$path" add -A >/dev/null 2>&1 || die "could not stage the work in session '$name'"
  # The message names the session, because the branch is where a reader will look for it.
  git -C "$path" commit -qm "moncho session $name" >/dev/null 2>&1 \
    || die "could not commit the work in session '$name'"
  log "Committed session '$name' to $branch"
}

# The sync the main path runs: integrate one finished session into the main checkout.
#
# The **main checkout is the one that does the merging**, which is what makes this
# deterministic: the session's tree is committed on its own branch and then merged here, on
# the branch the user is standing on. Nothing is pushed — a push is the user's to make, and
# this only ever moves work from a session's branch into the checkout it came from.
#
# A conflicting merge is left **in progress** and reported, never aborted: the conflict is
# the user's to resolve, and a sync that threw the merge away would be the one failure mode
# worse than a conflict. `git status` in the checkout is where they pick it up.
integrate_worktree() {
  local name force=0 reason branch before
  while [ $# -gt 0 ]; do
    case "$1" in
      --force) force=1; shift ;;
      *) break ;;
    esac
  done
  name="$(safe_worktree_name "${1:-}")"
  branch="$(worktree_branch "$name")"

  if [ "$force" != "1" ]; then
    if ! reason="$(worktree_ready "$name")"; then
      die "session '$name' is not ready to integrate: $reason
         finish it (its checklist must read 'status: done'), or pass --force to integrate anyway"
    fi
  fi

  # A merge needs a clean checkout: git refuses a dirty one for good reason, and the refusal
  # would arrive after the session was already committed, which reads as a half-done sync.
  if [ -n "$(git -C "$WORKSPACE" status --porcelain 2>/dev/null)" ]; then
    die "the workspace has uncommitted changes, so a merge would mix them with the session's
       commit them or stash them first, then run 'moncho-cli session sync $name' again"
  fi

  worktree_commit_session "$name"

  before="$(git -C "$WORKSPACE" rev-parse HEAD 2>/dev/null || true)"
  # `--no-ff` so the merge is a merge: a session's work is a unit of work, and a fast-forward
  # would erase the fact that it arrived as one, leaving nothing in the history to point at
  # when the session was integrated.
  if ! git -C "$WORKSPACE" merge --no-ff -m "Integrate moncho session $name" "$branch" >/dev/null 2>&1; then
    die "merging session '$name' into $(worktree_base) hit a conflict
       the merge is left in progress in $WORKSPACE: resolve it, then 'git commit'
       (or 'git merge --abort' to undo the sync entirely)"
  fi

  log "Integrated session '$name' into $(git -C "$WORKSPACE" rev-parse --abbrev-ref HEAD 2>/dev/null || printf 'HEAD')"
  log "  $before -> $(git -C "$WORKSPACE" rev-parse --short HEAD 2>/dev/null || printf '?')"
}
