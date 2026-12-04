#!/usr/bin/env bash
# Publishing a container port to the host (docs/runtime/published-ports).
#
# This is the one env-file name the *runner* reads rather than forwards. A `-p` flag
# belongs to `docker run`, so it has to exist before the container does — and the env file
# is sourced as shell (`bin/lib/env.sh#load_env_file` uses `set -a`), which is what puts
# `$MONCHO_PUBLISH` in this process's environment in time for `build_run_args`. The
# forwarding channel could never do it: `build_env_flags` emits `-e NAME`, and a variable
# passed that way is a variable *inside* the container, never a flag on the host.
#
# A bare port publishes on loopback (`127.0.0.1:P:P`) rather than `0.0.0.0:P:P`. The short
# form is the one people write, and it must not silently put a dev server on the network;
# the explicit `[ip:]host:container[/proto]` forms are taken as written.
#
# Self-contained on purpose: `start.sh` sources this library too, and that script
# deliberately does not load `common.sh` (so it has no `die`). Nothing here calls a helper
# it has not defined.

PUBLISH_FLAGS=()

# A port as docker understands one: 1–65535, digits only.
is_port_number() {
  case "${1:-}" in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ "$1" -ge 1 ] && [ "$1" -le 65535 ]
}

# One spec → the value for `docker run -p`. Prints it; returns 1 when it is unusable, so
# the caller can name the offending spec rather than a normalised guess.
#
# Accepted: `PORT`, `HOST:CONTAINER`, `IP:HOST:CONTAINER`, each with an optional
# `/tcp|/udp|/sctp`. A bare `PORT` becomes `127.0.0.1:PORT:PORT`.
normalize_publish_spec() {
  local spec="${1:-}" proto="" rest="" ip="" host="" container=""

  case "$spec" in
    */*) proto="${spec##*/}"; rest="${spec%/*}" ;;
    *) rest="$spec" ;;
  esac
  case "$proto" in
    ''|tcp|udp|sctp) ;;
    *) return 1 ;;
  esac
  [ -n "$rest" ] || return 1
  # An empty segment is a typo (`8080:`, `::80`), and it must be refused *before* the split
  # below: `read -a` drops a trailing empty field, so `8080:` would otherwise arrive as the
  # bare-port form and be published on loopback — silently, as a different mapping than written.
  case "$rest" in
    :*|*:|*::*) return 1 ;;
  esac

  local fields=()
  IFS=: read -r -a fields <<< "$rest"
  case "${#fields[@]}" in
    1) container="${fields[0]}" ;;
    2) host="${fields[0]}"; container="${fields[1]}" ;;
    3) ip="${fields[0]}"; host="${fields[1]}"; container="${fields[2]}" ;;
    *) return 1 ;;
  esac

  is_port_number "$container" || return 1
  if [ "${#fields[@]}" -ge 2 ]; then
    is_port_number "$host" || return 1
  fi
  if [ "${#fields[@]}" -eq 3 ] && [ -z "$ip" ]; then
    return 1
  fi

  local value
  if [ "${#fields[@]}" -eq 1 ]; then
    value="127.0.0.1:$container:$container"
  else
    value="$rest"
  fi
  if [ -n "$proto" ]; then
    value="$value/$proto"
  fi
  printf '%s' "$value"
}

# `MONCHO_PUBLISH` → the flags docker receives. An unusable spec is refused by name:
# silently dropping it would publish nothing while the user believed otherwise, which is
# the one failure mode worse than not starting.
build_publish_flags() {
  PUBLISH_FLAGS=()
  local raw="${MONCHO_PUBLISH:-}"
  [ -n "$raw" ] || return 0

  local old_ifs="$IFS" spec value
  IFS=','
  for spec in $raw; do
    # Whitespace around a spec is a typo, not a port: `8080, 3000` reads as two specs.
    spec="$(printf '%s' "$spec" | tr -d '[:space:]')"
    [ -n "$spec" ] || continue
    if ! value="$(normalize_publish_spec "$spec")"; then
      IFS="$old_ifs"
      publish_fail "MONCHO_PUBLISH has an unusable port spec: '$spec'
       write PORT, HOST:CONTAINER or IP:HOST:CONTAINER, with an optional /tcp or /udp"
    fi
    PUBLISH_FLAGS+=(-p "$value")
  done
  IFS="$old_ifs"
}

# The failing half of the two entry points: `moncho-cli` has `die`, `start.sh` does not.
publish_fail() {
  if command -v die >/dev/null 2>&1; then
    die "$1"
  fi
  printf 'Error: %s\n' "$1" >&2
  exit 1
}

# The specs as written, for `status` and for the mismatch warning.
describe_publish() {
  local -a flags=(${PUBLISH_FLAGS[@]+"${PUBLISH_FLAGS[@]}"})
  local i out=""
  for ((i = 0; i < ${#flags[@]}; i += 2)); do
    out="${out:+$out, }${flags[$((i + 1))]}"
  done
  printf '%s' "$out"
}

# The **host-side** ports in the configured set, sorted and space-separated — the half
# `docker port` prints, so the two can be compared.
publish_host_ports() {
  local -a flags=(${PUBLISH_FLAGS[@]+"${PUBLISH_FLAGS[@]}"})
  local i value rest out=""
  for ((i = 0; i < ${#flags[@]}; i += 2)); do
    value="${flags[$((i + 1))]}"
    rest="${value%%/*}"     # drop /tcp
    rest="${rest%:*}"       # drop the container port
    out="$out${rest##*:}"$'\n'   # what remains is the host port
  done
  printf '%s' "$out" | sort -u | tr -d ' ' | tr '\n' ' '
}

# A container is created **once**: `docker start` replays the argv it was created with
# (`bin/lib/container.sh`, the existing-container branches). So a changed `MONCHO_PUBLISH`
# cannot reach a container that already exists, and saying nothing would leave the user
# waiting on a port that will never open.
publish_mismatch_notice() {
  [ "${#PUBLISH_FLAGS[@]}" -gt 0 ] || return 0
  local expected running
  expected="$(publish_host_ports)"
  # `docker port` prints lines like `8080/tcp -> 127.0.0.1:8080`; the host port is the
  # last colon-separated field. An unreadable answer is not a mismatch worth inventing.
  running="$(docker port "$CONTAINER_NAME" 2>/dev/null \
    | sed -E 's/.*:([0-9]+)$/\1/' | grep -E '^[0-9]+$' | sort -u | tr '\n' ' ')" || return 0
  [ "$expected" = "$running" ] || {
    warn "the existing container $CONTAINER_NAME publishes a different set of ports
       (running: ${running:-none}; configured: ${expected:-none})
       ports are fixed when the container is created — 'moncho-cli stop' then run again"
  }
}
