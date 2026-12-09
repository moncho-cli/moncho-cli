#!/usr/bin/env bash
# The container lifecycle, deliberately the same shape as start.sh — run, start,
# stop, shell — plus the layer a repository-local script has no reason to have: the
# name, the label and the state volume are all derived from $PWD, so two projects on
# one machine never see each other's container.

RUN_ARGS=()

# The flags every invocation shares: uid mapping, host gateways, the workspace, the
# env file's values, the clock, and where the agent's own state lives.
# The two decisions the entry point makes. Defaulted here as well, so the library is
# usable on its own — a probe, a test — without the argument parser having run first.
MOUNT_MODE="${MOUNT_MODE:-bind}"
STATE_MODE="${STATE_MODE:-volume}"
# The agent's own arguments (`--exec`, `--turns`, `--mode`), defaulted the same way. The
# runner fills this array from its command line, but the library must also work when it is
# sourced on its own — by a test, or by a probe — and an unset array is a hard error under
# `set -u`, which would take the whole script down rather than simply mean "no arguments".
if [ "${AGENT_ARGS+set}" != "set" ]; then
  AGENT_ARGS=()
fi
# The dependency volumes `resolve_workspace` derives (`common.sh#deps_paths_for_kind`),
# defaulted here for the same reason: a probe or a test sources this library without the
# runner having resolved a workspace, and `${#DEPS_MOUNTS[@]}` on an unset array is an
# unbound-variable error under `set -u` rather than an empty list.
if [ "${DEPS_MOUNTS+set}" != "set" ]; then
  DEPS_MOUNTS=()
fi
if [ "${DEPS_VOLUMES+set}" != "set" ]; then
  DEPS_VOLUMES=()
fi

# The branch this run is on, or the empty string.
#
# The window title names the branch beside the checkout (`docs/interface/session-title`), and
# only the runner can see it: the container's cwd is /app, so nothing inside the agent can
# read the host's HEAD.
#
# `symbolic-ref` rather than `rev-parse --abbrev-ref`, because the two disagree exactly where
# it matters: a repository whose first commit has not happened yet has a branch with a name but
# no commit to point at, and `rev-parse` reports the literal `HEAD` there — a branch that does
# not exist. `symbolic-ref -q` names that branch, and answers nothing at all for a detached
# HEAD, which is what the label wants: no branch, no separator.
#
# Read with git directly rather than through `bin/lib/worktree.sh`, because this library is
# sourced on its own by suites and probes that never load that one.
current_branch() {
  git -C "$WORKSPACE" symbolic-ref --short -q HEAD 2>/dev/null || true
}

build_run_args() {
  RUN_ARGS=(
    --name "$CONTAINER_NAME"
    --label "moncho.workspace=$WORKSPACE"
    -u "$(id -u):$(id -g)"
    --add-host=host.containers.internal:host-gateway
    --add-host=host.docker.internal:host-gateway
  )

  case "$MOUNT_MODE" in
    bind)
      # The workspace is the user's checkout, so an edit needs no rebuild — the same
      # deal start.sh offers with its repository.
      RUN_ARGS+=(-v "$WORKSPACE:/app" -w /app)
      # The workspace is read-write, so the two paths the *host* executes are shadowed with
      # read-only mounts of their own: a git hook (or a config that redirects the hook
      # directory) and the env file the runner sources. A nested mount wins over the parent,
      # so git stays readable and runnable inside the container, but nothing the agent does —
      # through a file tool or through run_bash — can write a path the host later runs.
      # Conditional on the path existing: docker creates a *directory* at a mount point that
      # does not exist, and a directory where .env.moncho belongs is worse than no mount.
      if [ -d "$WORKSPACE/.git" ]; then
        RUN_ARGS+=(-v "$WORKSPACE/.git:/app/.git:ro")
      fi
      if [ -f "$WORKSPACE/.env.moncho" ]; then
        RUN_ARGS+=(-v "$WORKSPACE/.env.moncho:/app/.env.moncho:ro")
      fi
      # A project's dependency directories are shadowed by a named volume each, so the tree
      # the image built wins over the host's (start.sh's trick) — and so it *survives* the
      # run: an anonymous volume is deleted with the container (`--rm`), taking every package
      # the agent installed with it, and its root comes back root-owned so the mapped uid
      # cannot write one at all. The volume is scoped to this workspace and to the path
      # (`common.sh#deps_volume_name`), so two projects never share a tree.
      #
      # The pair is `volume:path`; docker creates the volume on first use, seeding it from
      # the image's directory, so a directory the image does not carry simply starts empty.
      # The list comes from the project's kind (`common.sh#deps_paths_for_kind`), the one
      # mapping it and the starters share. Conditional on the array being set, because this
      # library is sourced on its own by tests and probes, under `set -u`.
      local deps_mount
      for deps_mount in ${DEPS_MOUNTS[@]+"${DEPS_MOUNTS[@]}"}; do
        RUN_ARGS+=(-v "$deps_mount")
      done
      ;;
    copy|none)
      # No mount: /app is whatever the project image put there.
      RUN_ARGS+=(-w /app)
      ;;
  esac

  # The agent's own executable path is read-only, and that is a *mount* rather than a
  # hope about file modes. The payload is baked into the image, but the container runs
  # as the host uid — root when the host user is root — so "the files are root-owned"
  # is not a boundary: a root-run container could rewrite the very code it executes.
  # Mounting the installed payload read-only over /opt/moncho-cli is one, and it is the
  # same shadow trick the two host-executable paths use above.
  #
  # The payload's dependencies are the one part the agent may legitimately write
  # (`run_npm install`), and they live at /opt/node_modules — *beside* the module root,
  # never inside it. That placement is the whole reason this works: a volume mounted at
  # a path inside a read-only bind cannot be created, and the container dies at init
  # ("mkdirat /opt/moncho-cli/node_modules: read-only file system") before the agent
  # runs. Node walks up from /opt/moncho-cli and finds /opt/node_modules, so an
  # anonymous volume there gives the image's copy priority with no nested mount point.
  #
  # The **resolved version's** tree, not the install root: the mount is what actually shadows
  # the baked code, so mounting the root would run the first-installed version's files even
  # when `--version` named a newer one (`resolve_workspace` sets PAYLOAD_DIR per run). Every
  # reference to `MONCHO_HOME` here stays guarded (`:-`): this library is sourced by suites
  # that never source `common.sh`, under `set -u`.
  # Conditional on the payload existing, because docker creates a *directory* at a mount
  # point that does not exist.
  local payload="${PAYLOAD_DIR:-${MONCHO_HOME:-}}"
  if [ -n "$payload" ] && [ -f "$payload/main.js" ]; then
    RUN_ARGS+=(-v "$payload:/opt/moncho-cli:ro")
    RUN_ARGS+=(-v /opt/node_modules)
  fi

  # State: sessions, task.md, implementation_plan.md and the log all default under
  # agent/, so the volume only has to sit there (distributing.md 6.7). Under
  # --state-in-repo the bind mount already *is* $PWD/agent.
  if [ "$STATE_MODE" = "volume" ]; then
    RUN_ARGS+=(-v "$STATE_VOLUME:/app/agent")
  fi

  # A read-only .git makes git's optional index refresh fail noisily; this tells git to skip
  # those writes entirely. Read commands (status, diff, log) still work, and the mount stays
  # the boundary.
  RUN_ARGS+=(-e "GIT_OPTIONAL_LOCKS=0")

  # Clock parity: the zone by name, and the host's own file when there is one.
  if [ -n "${TZ:-}" ]; then
    RUN_ARGS+=(-e "TZ=$TZ")
  fi
  if [ -f /etc/localtime ]; then
    RUN_ARGS+=(-v /etc/localtime:/etc/localtime:ro)
  fi

  build_env_flags
  if [ "${#ENV_FLAGS[@]}" -gt 0 ]; then
    RUN_ARGS+=("${ENV_FLAGS[@]}")
  fi

  # Published ports, the one env-file name the runner *reads* instead of forwarding
  # (docs/runtime/published-ports, bin/lib/publish.sh). They come before the image name
  # because they are docker's flags, not the agent's arguments, and a `docker run -p` has to
  # be decided at creation — which is also why an existing container cannot be re-pointed.
  build_publish_flags
  if [ "${#PUBLISH_FLAGS[@]}" -gt 0 ]; then
    RUN_ARGS+=("${PUBLISH_FLAGS[@]}")
  fi

  # The agent has to know which version it *is* (to pin a session and to refuse another
  # version's) and which is the newest installed (what `/upgrade` moves a session to).
  # The runner knows both; the agent cannot see the installation from inside the
  # container (`docs/runtime/session-version`).
  RUN_ARGS+=(-e "MONCHO_VERSION=$RUN_VERSION")
  RUN_ARGS+=(-e "MONCHO_LATEST_VERSION=$LATEST_VERSION")

  # Where the run *is*, for the two things inside the container that cannot work it out: the
  # window title (which would otherwise name the mount, `MNCH - app | …`) and the model's own
  # session block. `$WORKSPACE` is the host path the container sees as /app, and the branch is
  # the checkout's HEAD — neither is readable from inside, where the cwd is always /app
  # (`docs/interface/session-title`, `docs/runtime/session-worktrees`).
  RUN_ARGS+=(-e "MONCHO_ORIGIN_PATH=$WORKSPACE")
  RUN_ARGS+=(-e "MONCHO_BRANCH=$(current_branch)")
  if [ "$CONTINUE" = "1" ]; then
    # Open the newest session of this version instead of a fresh one. The agent owns the
    # decision (it is the thing that can read `agent/sessions/`), so this is a request,
    # not a session id.
    RUN_ARGS+=(-e "MONCHO_CONTINUE=1")
  fi

  # The image comes before the agent's arguments, because that is docker's own grammar:
  # everything after the image name is the *command*, and the entrypoint
  # (`node /opt/moncho-cli/main.js`) receives it as its argv. That is what makes
  # `--exec`, `--turns` and `--mode` reach the agent's own parser instead of being
  # interpreted here (docs/runtime/run-flags). The runner validates nothing about them:
  # it is a courier, and the agent is the only thing that knows its own grammar.
  RUN_ARGS+=("$PROJECT_IMAGE")
  if [ "${#AGENT_ARGS[@]}" -gt 0 ]; then
    RUN_ARGS+=("${AGENT_ARGS[@]}")
  fi
}

# The state volume is created by docker **root-owned and empty**, while the agent runs as
# the host uid (`-u $(id -u):$(id -g)`). Its first write — `mkdir
# /app/agent/sessions/<id>` — therefore fails with EACCES before the TUI ever paints, and
# the run dies with a stack trace rather than an explanation.
#
# Docker populates a fresh named volume with an image directory's *contents*, not with
# that directory's own mode, so creating /app/agent in the image does not fix this: the
# volume root has to be chmodded, and only root can. One throwaway container does it,
# before the agent's own starts.
#
# Only the root is touched, not `-R`: everything the agent creates inside it is already
# its own, and a recursive chmod over a long session history would cost more than it
# could ever fix. Failures warn rather than abort — a container that is about to fail on
# its own write says so far better than this step can.
ensure_state_writable() {
  [ "$STATE_MODE" = "volume" ] || return 0
  docker run --rm -u 0 --entrypoint sh \
    -v "$STATE_VOLUME:/app/agent" \
    "$PROJECT_IMAGE" -c 'mkdir -p /app/agent && chmod a+rwX /app/agent' >/dev/null 2>&1 \
    || warn "could not make $STATE_VOLUME writable; the agent may fail to save its state"
}

# The same trap, one layer down, and the reason a dependency install fails with EACCES on a
# volume docker created: a fresh named volume is root-owned, and it is seeded from an image
# directory's *contents*, never from that directory's own mode. The project image already
# chmods the contents world-writable (the appended tail in image.sh, and Dockerfile.agent),
# but the volume **root** comes back root:root 0755 — so the mapped uid cannot `mkdir` inside
# it, and `npm install <pkg>` (or `pip`, or `go get`) fails no matter how the contents are
# moded. One throwaway container as root fixes each mount root, before the agent's own starts.
#
# Only the mount roots are touched, not `-R`: the contents are already world-writable from the
# image, and a recursive chmod over a large `node_modules` would cost more than it could ever
# fix. Failures warn rather than abort — a container that is about to fail on its own write
# says so far better than this step can.
ensure_deps_writable() {
  # Only the bind path mounts them: under copy/none the workspace is inside the image and
  # there is no volume to fix.
  [ "$MOUNT_MODE" = "bind" ] || return 0
  [ "${#DEPS_MOUNTS[@]}" -gt 0 ] || return 0
  local mount path script=""
  local -a vols=()
  for mount in "${DEPS_MOUNTS[@]}"; do
    path="${mount#*:}"
    vols+=(-v "$mount")
    # The directory is created before it is chmodded, exactly as for the state volume: a
    # fresh volume is empty, so a bare chmod would fail on a missing path.
    script="${script}mkdir -p '$path' && chmod a+rwX '$path'; "
  done
  docker run --rm -u 0 --entrypoint sh "${vols[@]}" "$PROJECT_IMAGE" -c "$script" >/dev/null 2>&1 \
    || warn "could not make the dependency volume(s) writable; installing packages may fail"
}

# A named volume is seeded from an image directory **only when it is empty**, so a rebuild
# leaves it holding the *old* image's tree for ever: the Monchofile could gain a dependency,
# the build could install it, and the running container would still resolve the stale one —
# image and code disagreeing with nothing reporting it. Removing the volumes lets docker
# re-seed each one from the new image on the next run.
#
# Announced rather than silent, because it *does* discard what the agent installed by hand
# during a session. That is the right trade for a rebuild (`--rebuild`, or a changed
# Monchofile or base image) and the wrong one for a plain run, which is why this is called
# from the build path and never from `run`. An anonymous volume had the opposite bug — it
# survived no run at all — and this is the other half of making the tree dependable.
refresh_deps_volumes() {
  local volume
  for volume in ${DEPS_VOLUMES[@]+"${DEPS_VOLUMES[@]}"}; do
    docker volume inspect "$volume" >/dev/null 2>&1 || continue
    if docker volume rm "$volume" >/dev/null 2>&1; then
      log "Refreshed dependency volume $volume from the new image"
    else
      warn "could not remove $volume; it may keep a dependency tree older than the image"
    fi
  done
}

# Is nobody watching this run?
#
# `--exec` and `--turns` are the two agent arguments that say so, and this is the only
# thing the runner knows about the agent's grammar: it does not otherwise interpret those
# arguments, because the agent is the only thing that knows what they mean
# (docs/runtime/run-flags).
is_headless_run() {
  local arg
  for arg in ${AGENT_ARGS[@]+"${AGENT_ARGS[@]}"}; do
    case "$arg" in
      --exec|--exec=*|--turns|--turns=*|--prompt|--prompt=*) return 0 ;;
    esac
  done
  return 1
}

# Clear the live-session registry of this workspace (`docs/runtime/session-live`).
#
# The registry records which session a *running* process holds, and the agent judges a
# marker stale by asking whether its pid is alive. That test is sound on a host and wrong
# across a container boundary: pids inside a container start at 1 every time, so a
# container that was killed leaves a marker naming pid 1, and the next container's agent is
# **also** pid 1 — a stale claim that looks permanently live, and a session nobody can ever
# open again.
#
# So the registry is cleared whenever a container is created or started: at that moment
# nothing from a previous container is running, whatever its markers say. `.moncho/` is
# inside the workspace, so the markers are the host's own files and are removed here rather
# than through the container. `--state-in-repo` keeps the registry in the checkout the same
# way it keeps the sessions, and the same clear applies.
#
# A **session worktree** has a registry of its own, inside the worktree (the agent's state
# is cwd-scoped, `docs/runtime/session-worktrees`), so each one is cleared too — a worktree
# left behind by a killed container would otherwise hold a marker naming pid 1 for ever.
reset_live_registry() {
  local dir
  for dir in "$WORKSPACE/.moncho/live" "$WORKSPACE"/.moncho/worktrees/*/.moncho/live; do
    [ -d "$dir" ] || continue
    rm -f "$dir"/*.json 2>/dev/null || true
  done
}

# `run`: foreground, disposable, and it refuses to fight a container that is already
# up for this workspace — start.sh's behaviour, one workspace at a time.
run_container() {
  ensure_project_image
  ensure_state_writable
  ensure_deps_writable
  # A container is about to exist, so nothing from a previous one is running: any marker
  # left behind names a pid this container will reuse (see reset_live_registry).
  reset_live_registry
  if container_running; then
    die "a container for this project is already running ($CONTAINER_NAME):
       attach to it with 'docker start -ai $CONTAINER_NAME',
       open a shell with 'moncho-cli shell',
       or stop it with 'moncho-cli stop'"
  fi
  if container_exists; then
    # A container that already exists is started, not created, so there is no command line
    # left to hand the agent's arguments to: `docker start` replays the argv the container
    # was created with. Silently ignoring `--exec` here would produce exactly the wrong run
    # — an interactive one — while the caller believed a prompt had been named, so this
    # refuses and says which command clears the way.
    if [ "${#AGENT_ARGS[@]}" -gt 0 ]; then
      die "a container for this project already exists ($CONTAINER_NAME)
       the agent's own arguments (${AGENT_ARGS[*]}) can only be given when the container
       is created, because 'docker start' replays the argv it was created with.
       remove it with 'moncho-cli stop' and run again."
    fi
    log "Reusing the existing container $CONTAINER_NAME"
    build_publish_flags
    publish_mismatch_notice
    clipboard_watch_start "$WORKSPACE" "$WATCH_PIDFILE" 0
    docker start -ai "$CONTAINER_NAME"
    clipboard_watch_stop "$WATCH_PIDFILE"
    return 0
  fi

  build_publish_flags
  publish_mismatch_notice
  build_run_args
  local -a disposable=(--rm)
  # --sync-files needs the container to outlive the run: it is the thing copied back.
  if [ "$SYNC_FILES" = "1" ]; then
    disposable=()
  fi
  # A tty gets the TUI, which is right for a person at a keyboard and wrong for a headless
  # run: the screen would paint its escape sequences into whatever captured the output.
  # `--exec`, `--prompt` and `--turns` are the agent arguments that say "nobody is watching"
  # (docs/runtime/run-flags), so they turn the tty off — the agent then takes its own line
  # CLI, which is the same path a detached run already uses. `--exec -` is among them, and it
  # is the one that makes stdin the *prompt* rather than the keyboard: `-i` without `-t` is
  # exactly what a pipe needs.
  local -a tty=(-i)
  if [ -t 0 ] && ! is_headless_run; then
    tty=(-it)
  fi

  log "Starting $CONTAINER_NAME (workspace $WORKSPACE)"
  # The watcher serves the selections made during this run, and dies with it (the
  # foreground path is the one where the lifecycle is obvious).
  clipboard_watch_start "$WORKSPACE" "$WATCH_PIDFILE" 0
  # `${arr[@]+"${arr[@]}"}` rather than `"${arr[@]}"`: `disposable` is empty under
  # --sync-files, and an empty array expansion is an unbound variable under `set -u`
  # on bash 3.2, which is what macOS ships.
  docker run ${disposable[@]+"${disposable[@]}"} "${tty[@]}" "${RUN_ARGS[@]}"
  clipboard_watch_stop "$WATCH_PIDFILE"

  if [ "$SYNC_FILES" = "1" ]; then
    sync_back
    docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
  fi
}

# `start`: detached and persistent, so `shell` or a later attach can rejoin the very
# container the agent is already running in.
start_container() {
  ensure_project_image
  ensure_state_writable
  ensure_deps_writable
  # Same reason as run_container: a started container reuses pid numbers from 1.
  reset_live_registry
  if container_running; then
    die "container $CONTAINER_NAME is already running"
  fi
  if container_exists; then
    log "Starting the existing container $CONTAINER_NAME"
    # The ports are whatever the container was *created* with: `docker start` replays that
    # argv, so a changed MONCHO_PUBLISH cannot reach it. Say so rather than leave the user
    # waiting on a port that will never open.
    build_publish_flags
    publish_mismatch_notice
    docker start "$CONTAINER_NAME" >/dev/null
    log "Started: $CONTAINER_NAME"
    clipboard_watch_start "$WORKSPACE" "$WATCH_PIDFILE" 1
    return 0
  fi

  build_run_args
  local -a flags=(-d)
  # A tty at create time is what lets a later `docker start -ai` show the TUI
  # instead of falling back to the line chat.
  if [ -t 0 ]; then
    flags+=(-t)
  fi

  docker run "${flags[@]}" "${RUN_ARGS[@]}" >/dev/null
  log "Started: $CONTAINER_NAME"
  # The container is detached, so the watcher must be too: it keeps running until a
  # `stop` ends it, and its pid lives beside the container's own bookkeeping.
  clipboard_watch_start "$WORKSPACE" "$WATCH_PIDFILE" 1
}

# `stop`: stop and remove every container labelled with this workspace.
stop_container() {
  # The watcher goes first: it serves a container that is about to disappear.
  clipboard_watch_stop "$WATCH_PIDFILE"
  if ! container_exists; then
    warn "no container for this project ($CONTAINER_NAME)"
    return 0
  fi
  local name
  for name in $(docker ps -aq --filter "label=moncho.workspace=$WORKSPACE"); do
    docker stop "$name" >/dev/null 2>&1 || true
    docker rm "$name" >/dev/null 2>&1 || true
    log "Stopped and removed $name"
  done
}

open_shell() {
  container_running || die "no container is running for this project: 'moncho-cli start' (or run) first"
  local -a flags=(-i)
  if [ -t 0 ]; then
    flags+=(-it)
  fi
  docker exec "${flags[@]}" -u "$(id -u)" "$CONTAINER_NAME" sh
}

# Run a **second** agent process inside the container that is already running, with its cwd
# set to one session's worktree (`bin/lib/worktree.sh`). This is the "run two monchos at once"
# seam: one container, several agent processes, each in its own working tree.
#
# Why `docker exec` and not a second `docker run`: the container name, image and state volume
# are all derived from `$PWD` (`bin/lib/common.sh#resolve_workspace`), so a second `docker run`
# in the same workspace collides on the name — which is exactly the refusal `run_container`
# raises. `exec` joins the container that is already up, and that is the whole mechanism: no
# new container, no new volume, no name to invent.
#
# The cwd is the load-bearing part. Every state path the agent uses is *relative*
# (`agent/sessions`, `agent/logs`, `agent/thinking.md`, the tracking pair) and is resolved
# through the sandbox against `process.cwd()` (`utils/path-safety.js`). With `-w` set to the
# session's worktree, each process's state lands inside its own worktree — so two sessions
# cannot collide on `thinking.md` or the log, and neither can reach the other's conversation.
#
# The agent's own arguments (`--exec`, `--turns`, `--prompt`, `--mode`) travel after the
# entrypoint exactly as they do on `docker run` (`docs/runtime/run-flags`): the image's
# ENTRYPOINT is `node /opt/moncho-cli/main.js`, so everything after it is the agent's argv.
attach_session() {
  local worktree="$1"
  shift
  container_running || die "no container is running for this project
       start one first: 'moncho-cli start' (or 'moncho-cli run' in another terminal)"

  # The worktree is a *host* path; the container sees the workspace at /app, so the cwd has
  # to be translated rather than passed through. `$WORKSPACE` is the host prefix of the
  # container's /app, and a worktree is always inside it.
  case "$worktree" in
    "$WORKSPACE"/*) ;;
    *) die "session worktree $worktree is not inside the workspace ($WORKSPACE)" ;;
  esac
  local container_wd="/app/${worktree#"$WORKSPACE"/}"
  # The branch the session is on, so the agent can be *told* it is on one
  # (`utils/session-context.js`). The runner created the worktree and knows the branch; the
  # agent could not infer it from the cwd, and a model that does not know another agent may
  # be editing the same repository would treat this tree as the only one.
  local branch
  branch="$(worktree_branch "${worktree##*/}")"

  local -a flags=(-i)
  # A tty only when there is one: a `--exec`-style run takes the line CLI, and a TUI painted
  # into a pipe would corrupt whatever captured it (the same rule `run_container` applies).
  if [ -t 0 ] && ! is_headless_run; then
    flags+=(-it)
  fi

  log "Joining $CONTAINER_NAME as a second session in $container_wd"
  # The clipboard watcher belongs to the *first* run; a second session writes its own
  # `.moncho.clipboard.*` files inside its worktree, and the running watcher picks them up
  # (it watches the workspace root, and a worktree is inside it).
  #
  # The agent's arguments come **after** the entrypoint, exactly as they do on `docker run`:
  # everything before the container name is a docker flag, and an `--exec` placed there would
  # be read by docker rather than by the agent. `${arr[@]+"${arr[@]}"}` because the array is
  # empty in the ordinary interactive case and an empty expansion is unbound under `set -u`
  # on bash 3.2 (macOS).
  docker exec "${flags[@]}" -u "$(id -u)" -w "$container_wd" \
    -e "MONCHO_WORKTREE=$container_wd" \
    -e "MONCHO_ORIGIN_PATH=$worktree" \
    -e "MONCHO_BRANCH=$branch" \
    "$CONTAINER_NAME" \
    node /opt/moncho-cli/main.js ${AGENT_ARGS[@]+"${AGENT_ARGS[@]}"}
}

show_status() {
  log "workspace     $WORKSPACE"
  log "container     $CONTAINER_NAME"
  log "image         $PROJECT_IMAGE"
  log "base image    $BASE_IMAGE"
  if [ "$STATE_MODE" = "volume" ]; then
    log "state         volume $STATE_VOLUME (mounted at /app/agent)"
  else
    log "state         in the checkout ($WORKSPACE/agent)"
  fi
  log "mount         $MOUNT_MODE"
  # The dependency volumes, as the `volume:path` pair docker receives
  # (`docs/runtime/dependency-volumes`). One line each: the tree the image built, kept
  # between runs and made writable for the mapped uid.
  local deps_mount
  for deps_mount in ${DEPS_MOUNTS[@]+"${DEPS_MOUNTS[@]}"}; do
    log "deps          volume ${deps_mount%%:*} (mounted at ${deps_mount#*:})"
  done
  log "env file      ${ENV_FILE:-(none: $WORKSPACE/.env.moncho is absent)}"
  build_publish_flags
  log "publish       $(describe_publish || true)"
  log "installed at  ${MONCHO_HOME:-}"
  # Which tree this run actually uses. With one version the two name the same path; with
  # several, this is the line that says which code is running.
  [ "${PAYLOAD_DIR:-${MONCHO_HOME:-}}" = "${MONCHO_HOME:-}" ] || log "running       $PAYLOAD_DIR"
}

# `--sync-files`: copy /app back into the checkout. Deletions only propagate with
# --sync-delete *and* rsync, and the script says so rather than silently keeping a
# file the user deleted inside the container.
#
# The agent's own state is **never** copied back. `docker cp` carries a mounted
# volume's contents, so `/app/agent` would otherwise travel from the state volume
# into the host's checkout — the raw transcripts and the operator's notebook landing
# on the host, which is exactly what the volume exists to prevent. The exclusion is a
# removal from the staging copy, so both branches get it without a second code path.
sync_back() {
  local name
  name="$(docker ps -aq --filter "label=moncho.workspace=$WORKSPACE" | head -n 1)"
  if [ -z "$name" ]; then
    warn "--sync-files: no container to copy from"
    return 0
  fi
  log "Copying /app back from $name into $WORKSPACE"

  if [ "$SYNC_DELETE" = "1" ] && command -v rsync >/dev/null 2>&1; then
    local tmp
    tmp="$(mktemp -d)"
    docker cp "$name:/app/." "$tmp/"
    rm -rf "$tmp/agent"
    rsync -a --delete "$tmp/" "$WORKSPACE/"
    rm -rf "$tmp"
    return 0
  fi

  if [ "$SYNC_DELETE" = "1" ]; then
    warn "--sync-delete needs rsync on the host; copying back without deletions"
  fi
  # The staging copy is a host path, so the second step is a host `cp`, not `docker cp`
  # (which needs one side to be a container). `cp` is coreutils, so unlike rsync it is
  # always there.
  local staging
  staging="$(mktemp -d)"
  docker cp "$name:/app/." "$staging/"
  rm -rf "$staging/agent"
  cp -a "$staging/." "$WORKSPACE/"
  rm -rf "$staging"
}
