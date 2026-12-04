#!/usr/bin/env bash
# Shared plumbing for bin/moncho-cli.
#
# Sourced by the entry point, never executed: the entry point owns argument parsing
# and the exit code, this file owns the one constant every other file needs, the
# logger, and the digest used for container names and image fingerprints.
#
# Everything here must survive `set -euo pipefail` from the caller.

# The installed payload. Overridable on purpose: `MONCHO_HOME=. bin/moncho-cli
# build --base` bakes the agent image straight from a checkout, with nothing staged.
MONCHO_HOME="${MONCHO_HOME:-${XDG_CONFIG_HOME:-$HOME/.config}/moncho-cli}"

# How the agent is delivered: every Monchofile opens with `FROM moncho-agent…` and
# the generated Dockerfile rewrites that line to the tag actually installed
# (distributing.md 9/D1). One name, spelled once.
BASE_IMAGE_NAME="moncho-agent"

log() { printf '%s\n' "$*"; }
warn() { printf 'Warning: %s\n' "$*" >&2; }
die() { printf 'Error: %s\n' "$*" >&2; exit 1; }

# A human-facing line from a function whose **stdout is a return value**.
#
# `log` writes to stdout, which is right for a command that prints prose and nothing else.
# It is wrong for the few functions a caller captures with `$(...)` — `create_worktree`
# returns a path, and a `log` line inside it would be captured as part of that path. Those
# functions use `note`, so the path is the only thing on stdout and the prose still reaches
# the terminal.
note() { printf '%s\n' "$*" >&2; }

# The version the payload was staged at, or `dev` when it was never staged — which
# is what makes a checkout usable without an installer run.
moncho_version() {
  local file="$MONCHO_HOME/VERSION"
  if [ -f "$file" ]; then
    tr -d '[:space:]' < "$file"
  else
    printf 'dev'
  fi
}

# Every version installed here, newest first: **the root tree** when it was staged at a
# version (`$MONCHO_HOME/VERSION`), plus every ref under `versions/`. Empty for a bare
# checkout, which has one version and no staged tree: the one it is.
#
# The root tree belongs in this list. It is where the installer stages the first version,
# and a later `versions/<ref>` does not replace it — leave it out and installing an *older*
# ref beside a newer root would make the older one look newest
# (`moncho_latest_version`). The order is the same `sort -Vr` the installer links by
# (`scripts/install.sh#link_binary`), so the link and the default run cannot disagree.
moncho_versions() {
  local dir="$MONCHO_HOME/versions"
  {
    # `moncho_version()` strips its own trailing newline (`tr -d '[:space:]'`), so the
    # newline has to be put back here or the root ref would run into the first `ls` entry
    # and produce a single bogus name like `v0.20.0v0.21.0`.
    if [ -f "$MONCHO_HOME/VERSION" ]; then printf '%s\n' "$(moncho_version)"; fi
    if [ -d "$dir" ]; then ls -1 "$dir" 2>/dev/null; fi
  } | sort -Vr
}

# The newest installed version: what /upgrade moves a session towards, and what a plain
# `moncho-cli` runs when --version names nothing.
moncho_latest_version() {
  local versions
  versions="$(moncho_versions)"
  if [ -n "$versions" ]; then
    printf '%s\n' "$versions" | head -n 1
  else
    moncho_version
  fi
}

# The version this run uses: --version when given, else the newest installed.
resolve_version() {
  if [ -n "${VERSION_ARG:-}" ]; then
    case " $(moncho_versions | tr '\n' ' ') " in
      *" $VERSION_ARG "*) ;;
      *) [ "$VERSION_ARG" = "$(moncho_version)" ] || die "version $VERSION_ARG is not installed (try: moncho-cli versions)" ;;
    esac
    printf '%s' "$VERSION_ARG"
  else
    moncho_latest_version
  fi
}

# The payload tree a version runs from, or empty when none is installed for it.
#
# A version staged by the first install lives at the root (`$MONCHO_HOME/VERSION`); every
# later ref gets a tree of its own under `versions/`, because a session is pinned to the
# version that wrote it and replacing the older tree would make its sessions unopenable
# (`docs/runtime/session-version`). So `--version <ref>` is not just a name to print — it
# decides *which files* are built into the image and mounted at /opt/moncho-cli. Returning
# the root for a ref it does not carry keeps a checkout (`MONCHO_HOME=.`, no VERSION) working
# the way it always did.
moncho_payload_dir() {
  local want="${1:-}" target
  target="$MONCHO_HOME/versions/$want"
  if [ -n "$want" ] && [ -f "$target/main.js" ]; then
    printf '%s' "$target"
    return 0
  fi
  printf '%s' "$MONCHO_HOME"
}

# A stream digest with whatever the host provides (coreutils, then perl, then
# POSIX): the runner may not assume sha256sum is installed, and a weaker digest
# used consistently is still a correct fingerprint.
digest() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256
  else
    cksum
  fi
}

# A short digest of a literal string, or of a file when the argument names one.
moncho_hash() {
  local input="${1:-}"
  if [ -n "$input" ] && [ -f "$input" ]; then
    digest < "$input" | cut -c1-16
  else
    printf '%s' "$input" | digest | cut -c1-16
  fi
}

# What the project looks like, by the markers each ecosystem leaves in a repository
# root. Detection never writes a file on its own: a wrong guess would be a silent
# mistake, so the answer only preselects the menu (`offer_templates`) and decides
# which dependency paths the runner mounts.
#
# It lives here rather than in template.sh because the *runner* needs the same
# answer: the dependency directories it must mount depend on the kind, and one
# mapping is what keeps a starter and the runner from disagreeing about where a
# language keeps its packages.
detect_kind() {
  local dir="${1:-${WORKSPACE:-.}}"
  if [ -f "$dir/package.json" ]; then printf 'node'
  elif [ -f "$dir/pyproject.toml" ] || [ -f "$dir/requirements.txt" ] || [ -f "$dir/setup.py" ]; then printf 'python'
  elif [ -f "$dir/go.mod" ]; then printf 'go'
  else printf 'minimal'
  fi
}

# Where a project of this kind keeps the dependency tree its toolchain writes, as
# container paths, one per line. The runner mounts a named volume over each one, so
# the tree the image built wins over the workspace's, survives a run (`--rm` would
# otherwise take it) and is writable by the mapped uid — the three things an
# anonymous volume gets wrong (docs/runtime/dependency-volumes).
#
# The mount is decided by the *kind*, never gated on the directory already existing in
# the checkout. The old rule gated on that, and it failed the case that matters most: a
# fresh clone has no `node_modules`, so nothing was mounted and the image's own install
# was hidden by the bind mount instead of winning over it.
#
# `minimal` mounts nothing, so a project with no toolchain never gets a directory moncho
# invented inside its checkout. Node is the one kind whose tree *is* in the workspace
# (`/app/node_modules`, the shadow `start.sh` already uses, and which the starter's
# `.dockerignore` and the project's `.gitignore` already exclude). Python and go keep
# theirs beside the image instead, so nothing is written into the checkout and a runtime
# `pip install` / `go get` lands somewhere durable rather than in a root-owned system
# directory the mapped uid cannot write.
deps_paths_for_kind() {
  case "${1:-minimal}" in
    node)   printf '%s\n' /app/node_modules ;;
    python) printf '%s\n' /opt/venv ;;
    go)     printf '%s\n' /go/pkg/mod
            printf '%s\n' /go/build-cache ;;
  esac
}

# The named volume that holds one dependency directory. Scoped to this workspace
# *and* to the path, so two workspaces never share a tree and a project that changes
# kind never hands the old tree to the new path.
#
# Docker volume names accept [A-Za-z0-9_.-]; the leading slash is dropped and every
# run of other characters becomes a single dash (`/app/node_modules` ->
# `app-node-modules`).
deps_volume_name() {
  local path="$1" slug
  slug="$(printf '%s' "$path" | sed -E 's#^/##; s#[^A-Za-z0-9]+#-#g; s#^-+##; s#-+$##')"
  printf 'moncho-deps-%s-%s' "$WORKSPACE_HASH" "$slug"
}

# Everything this session is scoped to: the project as $PWD resolves, and the
# names derived from it. One function, so no two commands can disagree about which
# container belongs to which directory.
resolve_workspace() {
  WORKSPACE="$(pwd -P)"
  WORKSPACE_HASH="$(moncho_hash "$WORKSPACE")"
  CONTAINER_NAME="moncho-$WORKSPACE_HASH"
  PROJECT_IMAGE="moncho-project:$WORKSPACE_HASH"
  STATE_VOLUME="moncho-state-$WORKSPACE_HASH"
  # The dependency directories for this project's kind, each as a `volume:path` pair
  # the runner mounts whole. `detect_kind` and `deps_paths_for_kind` are one mapping
  # in this file, so the kind a starter was written for and the paths the runner
  # mounts cannot drift apart (`docs/runtime/dependency-volumes`).
  WORKSPACE_KIND="$(detect_kind "$WORKSPACE")"
  DEPS_MOUNTS=()
  DEPS_VOLUMES=()
  local deps_path deps_volume
  while IFS= read -r deps_path; do
    [ -n "$deps_path" ] || continue
    deps_volume="$(deps_volume_name "$deps_path")"
    DEPS_VOLUMES+=("$deps_volume")
    DEPS_MOUNTS+=("$deps_volume:$deps_path")
  done < <(deps_paths_for_kind "$WORKSPACE_KIND")
  MONCHO_DIR="$WORKSPACE/.moncho"
  # The watcher that picks a selection up from the workspace and puts it on the host
  # clipboard (bin/lib/clipboard-watch.sh). Its pid lives with the rest of the runner's
  # bookkeeping, so a later `stop` finds the watcher this session's `start` left running.
  WATCH_PIDFILE="$MONCHO_DIR/clipboard-watch.pid"
  # The version this run uses, and the image that carries it. The tag is derived from the
  # *resolved* version rather than a fixed name: a fixed tag plus a moving default would
  # run the newest code on the oldest baked dependencies, with nothing reporting it.
  RUN_VERSION="$(resolve_version)"
  LATEST_VERSION="$(moncho_latest_version)"
  BASE_IMAGE="$BASE_IMAGE_NAME:$RUN_VERSION"
  # The tree that version's code lives in, which is *not* always $MONCHO_HOME once a second
  # version is installed: the payload that is baked and mounted follows the version, or
  # `--version v0.38.0` would report the new version while running the old tree's files.
  PAYLOAD_DIR="$(moncho_payload_dir "$RUN_VERSION")"
}

require_docker() {
  command -v docker >/dev/null 2>&1 || die "docker is not installed or not on PATH"
  docker info >/dev/null 2>&1 || die "the docker daemon is not reachable (is it running?)"
}

# The container is found by label, not by a state file: `.moncho/container.json` is
# a convenience a user may delete, the label is what docker itself remembers.
container_exists() {
  [ -n "$(docker ps -aq --filter "label=moncho.workspace=$WORKSPACE" 2>/dev/null)" ]
}

container_running() {
  [ -n "$(docker ps -q --filter "label=moncho.workspace=$WORKSPACE" 2>/dev/null)" ]
}
