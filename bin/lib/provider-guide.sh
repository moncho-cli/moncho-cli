#!/usr/bin/env bash
# The provider the agent will actually call is the one the *user* configured, and moncho-cli
# has no default one to fall back on. `config/constants.js` carries a fallback endpoint so a
# bare `node main.js` still starts, but a baked-in fallback is not a choice anybody made:
# running the agent against it would send prompts to an endpoint the user never named.
#
# So this library answers three deterministic questions and nothing else:
#
#   provider_configured      does the *resolved env file* name a usable provider?
#   provider_probe           does the endpoint actually answer a chat request? (from a
#                            container — `bin/provider-probe.mjs` — because that is the only
#                            place a host Ollama is reachable)
#   ensure_provider_configured
#                            with nothing configured, guide the user to fill the three
#                            OpenAI-compatible fields, **test them**, and stop rather than
#                            start an agent that has nowhere to send its prompts.
#
# "Configured" is read from the file's own declarations (`ENV_NAMES`, exported by
# `bin/lib/env.sh#load_env_file`), never from the ambient environment: the runner forwards
# only the names the file defines, so an `OPENAI_BASE_URL` exported in the caller's shell has
# no way into the container and must not be mistaken for a working provider.
#
# The guide is deterministic on purpose — a fixed order of questions, no preselected value,
# and a non-interactive run is *told* what to write instead of being blocked on a prompt
# nobody can answer. An existing file is never rewritten: `.env.moncho` holds the other knobs
# too, and a guide that overwrote it would be a destructive "help".

# The two fields a provider cannot do without. `OPENAI_API_KEY` is deliberately absent: a
# local endpoint (Ollama) needs none, and demanding one would refuse a working setup.
PROVIDER_REQUIRED_VARS="OPENAI_BASE_URL OPENAI_MODEL"

# Where the user flow's file lives. One spelling, so the check, the prompt and the guidance
# can never disagree about which file is meant.
provider_env_file() {
  printf '%s' "$WORKSPACE/.env.moncho"
}

# A name the resolved env file declares. Case-padded so `OPENAI_MODEL` never matches a name
# it is a prefix of, and newline-to-space so the membership test is a plain shell pattern.
env_name_declared() {
  local name="$1"
  case " $(printf '%s' "${ENV_NAMES:-}" | tr '\n' ' ') " in
    *" $name "*) return 0 ;;
  esac
  return 1
}

# The value of one provider variable, trimmed, or empty. Read through an explicit case rather
# than `${!name}`: indirect expansion with a default (`${!name:-}`) is not reliable on the
# bash 3.2 that macOS ships, and this file has to run there.
provider_value() {
  local value
  case "$1" in
    OPENAI_BASE_URL) value="${OPENAI_BASE_URL:-}" ;;
    OPENAI_MODEL) value="${OPENAI_MODEL:-}" ;;
    OPENAI_API_KEY) value="${OPENAI_API_KEY:-}" ;;
    *) printf '%s' ""; return 0 ;;
  esac
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  printf '%s' "$value"
}

# Is a provider configured? Both required fields declared by the file *and* non-blank. A name
# the file mentions but leaves empty is not a provider either: the container receives no value
# for it, which is exactly the unconfigured case.
provider_configured() {
  local name
  for name in $PROVIDER_REQUIRED_VARS; do
    env_name_declared "$name" || return 1
    [ -n "$(provider_value "$name")" ] || return 1
  done
  return 0
}

# Which of the required fields are missing, space-separated and in the fixed order above, so
# the guidance can name exactly what has to be added rather than the whole file.
provider_missing_names() {
  local name out=""
  for name in $PROVIDER_REQUIRED_VARS; do
    if env_name_declared "$name" && [ -n "$(provider_value "$name")" ]; then
      continue
    fi
    out="${out}${out:+ }$name"
  done
  printf '%s' "$out"
}

# The whole contract in one screen: the three fields, where they go, and the one rule that
# matters (keep the quotes — the file is sourced as shell). Printed by every path that
# refuses for a missing provider, so the interactive and headless cases say the same thing.
provider_guidance() {
  local target="$1" missing="${2:-}"
  log ""
  log "No inference provider is configured for this project."
  [ -n "$missing" ] && log "  $target does not set: $missing"
  log ""
  log "moncho-cli has no default provider — the agent calls the endpoint you name, so the"
  log "three OpenAI-compatible fields have to be filled in. Add them to $target:"
  log ""
  log "  OPENAI_BASE_URL='https://<your-endpoint>/v1/chat/completions'"
  log "  OPENAI_API_KEY='<your-key>'    # leave empty for a local Ollama"
  log "  OPENAI_MODEL='<your-model>'    # the model that endpoint serves"
  log ""
  log "The file is sourced as shell, so the values are single-quoted: a key containing \$ or a"
  log "backtick is taken literally rather than interpreted. .env.moncho.example lists every"
  log "optional knob beside them. Then run moncho-cli again."
}

# Wrap a value for the env file so sourcing it returns the same bytes: single-quoted, with an
# embedded quote spelled `'\''`. A key containing `$`, a backtick or a quote is passed through
# literally rather than interpreted when the runner later sources the file.
shell_quote() {
  local value="${1:-}"
  value="${value//\'/\'\\\'\'}"
  printf "'%s'" "$value"
}

# Write the file the guide just collected. Only ever called when it does not exist — an
# existing `.env.moncho` is the user's, and the caller refuses rather than overwrites it.
write_provider_env_file() {
  local base_url="$1" model="$2" api_key="$3" target
  target="$(provider_env_file)"
  {
    cat <<'EOF'
# Moncho configuration for this project, written by moncho-cli.
#
# This is the user flow's file: moncho-cli reads ./.env.moncho in whatever project directory
# it is invoked from, and never a generic .env, so this project's own credentials never
# become the agent's provider. It is sourced as shell and its values travel into the
# container as -e flags, never on the command line. .env.moncho.example documents the
# optional knobs (context window, pulse, logging, clipboard) that can be added below.

EOF
    printf 'OPENAI_BASE_URL=%s\n' "$(shell_quote "$base_url")"
    printf 'OPENAI_API_KEY=%s\n' "$(shell_quote "$api_key")"
    printf 'OPENAI_MODEL=%s\n' "$(shell_quote "$model")"
  } > "$target"
  # The key is in this file, so it is readable by its owner alone. Best-effort: a filesystem
  # that refuses the chmod is not a reason to lose the provider the user just typed.
  chmod 600 "$target" 2>/dev/null || true
}

# One question, with the answer left in `PROVIDER_ANSWER` and the outcome in `PROVIDER_STATUS`.
#
# Two things make it fool-proof rather than merely convenient:
#   * EOF (Ctrl-D, or a closed pipe) *aborts* — an unanswerable question must never spin. The
#     blank line a required question would otherwise re-ask forever is exactly how a guided
#     setup hangs, so end-of-input is reported instead of looped on;
#   * a malformed answer is re-asked with the reason, so a value that cannot work is not saved.
#
# The optional validate callback returns 0 for an acceptable answer; when it refuses it prints
# the reason on stdout, which is what the reader is shown.
prompt_provider_value() {
  local label="$1" required="$2" validate="${3:-}" answer reason
  PROVIDER_ANSWER=""
  PROVIDER_STATUS="ok"
  while :; do
    printf '%s' "$label"
    if ! IFS= read -r answer; then
      # End of input. Two cases, and they differ by the question:
      #   * a *required* answer that is empty means nobody will answer it — report end-of-input
      #     and unwind, so the loop can never spin on a question that cannot be answered;
      #   * an *optional* answer that is empty is a real answer ("no key, for a local Ollama"),
      #     and so is a final line with no trailing newline, which `read` also reports as EOF.
      if [ -z "$answer" ] && [ "$required" = "1" ]; then
        PROVIDER_STATUS="eof"
        printf '\n'
        return 0
      fi
    fi
    if [ -z "$answer" ] && [ "$required" = "1" ]; then
      printf '%s\n' "  a value is required here: it is the endpoint or model the agent will call"
      continue
    fi
    if [ -n "$validate" ]; then
      if ! reason="$("$validate" "$answer")"; then
        printf '  %s\n' "$reason"
        continue
      fi
    fi
    PROVIDER_ANSWER="$answer"
    return 0
  done
}

# What the endpoint must look like to be worth *trying*. `OPENAI_BASE_URL` is used verbatim
# (`api/ollama.js` POSTs it as-is), so a bare host root is a silent 404 on every turn: the value
# has to be the full chat route. Shape only — whether the route answers is the probe's job.
validate_base_url() {
  local url="$1"
  case "$url" in
    http://*|https://*) ;;
    *) printf '%s' "the endpoint must start with http:// or https://"; return 1 ;;
  esac
  case "$url" in
    *[[:space:]]*) printf '%s' "the endpoint must not contain a space"; return 1 ;;
  esac
  case "$url" in
    https://*/*|http://*/*) ;;
    *) printf '%s' "give the full chat route, not just a host — e.g. https://<host>/v1/chat/completions"; return 1 ;;
  esac
  return 0
}

# Send one real request over a candidate configuration, from *inside a container*, and leave the
# verdict in `PROBE_MESSAGE`.
#
# In a container and not on the host, because that is the only place the endpoint the guide
# recommends is reachable: a local Ollama publishes on the host, and the host name the agent uses
# for it (`host.containers.internal`) resolves only inside the container the runner creates.
# `bin/provider-probe.mjs` is mounted read-only and handed the values as `-e NAME` — never
# `-e NAME=value` — so, exactly as in a real run, the key never reaches the process arg list.
provider_probe() {
  local base_url="$1" model="$2" api_key="$3" image probe_path out status
  ensure_base_image >/dev/null 2>&1 || { PROBE_MESSAGE="the agent image could not be prepared"; return 1; }
  image="${BASE_IMAGE:-}"
  [ -n "$image" ] || { PROBE_MESSAGE="there is no agent image to test with"; return 1; }
  probe_path="${PAYLOAD_DIR:-${MONCHO_HOME:-}}/bin/provider-probe.mjs"
  [ -f "$probe_path" ] || { PROBE_MESSAGE="the probe script is missing from $probe_path"; return 1; }

  # The inline assignments are the environment *docker* inherits; `-e NAME` then reads the value
  # from that process, so the key is neither on the command line nor left behind in this shell.
  #
  # `if !` rather than a bare assignment: the caller runs under `set -e`, and a failing provider
  # check is this function's *normal* second outcome, not an error that should end the script.
  if out="$(OPENAI_BASE_URL="$base_url" OPENAI_MODEL="$model" OPENAI_API_KEY="$api_key" \
      docker run --rm \
        --add-host=host.containers.internal:host-gateway \
        --add-host=host.docker.internal:host-gateway \
        -v "$probe_path:/opt/provider-probe.mjs:ro" \
        -e OPENAI_BASE_URL -e OPENAI_MODEL -e OPENAI_API_KEY -e MONCHO_USER_AGENT \
        "$image" \
        node /opt/provider-probe.mjs 2>&1)"; then
    status=0
  else
    status=$?
  fi

  if [ "$status" -eq 0 ]; then
    PROBE_MESSAGE="$(printf '%s' "$out" | head -n 1)"
    return 0
  fi
  # The probe's own last line is the provider's reason; a container that failed to start says
  # something else, which is still the most useful line to show.
  PROBE_MESSAGE="$(printf '%s' "$out" | tail -n 1)"
  [ -n "$PROBE_MESSAGE" ] || PROBE_MESSAGE="the check failed with exit code $status"
  return 1
}

# Ctrl-D, or a deliberate abort: say plainly that nothing was written, so a half-finished setup
# is never mistaken for a configured one.
provider_setup_aborted() {
  log ""
  log "Cancelled — nothing was written. Add OPENAI_BASE_URL, OPENAI_API_KEY and OPENAI_MODEL to"
  log "$(provider_env_file) and run moncho-cli again."
}

# The interactive path, reached only when there is a tty to read and no file to preserve: ask the
# three questions in a fixed order, **test the endpoint**, and write only once something answered.
# A value that is saved is therefore one that was proved to work, and the loaded file carries the
# provider into the very first run (`build_run_args` rebuilds the `-e` flags from it).
guide_provider_setup() {
  local target base_url model api_key choice
  target="$(provider_env_file)"
  # The test runs in a container, so docker is a precondition of the guide itself — and the
  # message for a missing or unreachable daemon is the runner's own, said once.
  require_docker
  log ""
  log "No inference provider is configured for this project, and moncho-cli has no default"
  log "one to use. Three values are written to $target; nothing is guessed or preselected, and"
  log "the endpoint is tested with one real request before anything is saved (Ctrl-D cancels)."
  log ""

  while :; do
    prompt_provider_value "  OPENAI_BASE_URL — the full OpenAI-compatible chat route: " 1 validate_base_url
    [ "$PROVIDER_STATUS" = "eof" ] && { provider_setup_aborted; exit 0; }
    base_url="$PROVIDER_ANSWER"

    prompt_provider_value "  OPENAI_MODEL — the model that endpoint serves: " 1
    [ "$PROVIDER_STATUS" = "eof" ] && { provider_setup_aborted; exit 0; }
    model="$PROVIDER_ANSWER"

    prompt_provider_value "  OPENAI_API_KEY — the key (empty for a local Ollama): " 0
    [ "$PROVIDER_STATUS" = "eof" ] && { provider_setup_aborted; exit 0; }
    api_key="$PROVIDER_ANSWER"

    log ""
    log "  Testing the endpoint with one request…"
    if provider_probe "$base_url" "$model" "$api_key"; then
      log "  OK: $PROBE_MESSAGE"
      write_provider_env_file "$base_url" "$model" "$api_key"
      log "Wrote $target"
      resolve_env_file ""
      load_env_file
      return 0
    fi

    log "  The provider did not answer: $PROBE_MESSAGE"
    log "  Nothing has been saved. What next?"
    log "    1) re-enter the values      (the endpoint or the model was probably wrong)"
    log "    2) save and stop            (you will fix the provider, then run again)"
    log "    3) abort without saving     (you write .env.moncho yourself)"
    printf 'Choice [1]: '
    if ! IFS= read -r choice; then
      # EOF with nothing read is a cancel; a final line with no newline still fills `choice`,
      # so that case falls through and is handled by the case below.
      if [ -z "$choice" ]; then
        provider_setup_aborted
        exit 0
      fi
    fi
    case "$choice" in
      2|s|save)
        write_provider_env_file "$base_url" "$model" "$api_key"
        log "Wrote $target (unverified: the endpoint did not answer, so a run may fail)"
        # "save and stop": the file is written, and the run does NOT start on a provider that
        # just failed to answer — the user fixes it and runs again.
        exit 0 ;;
      3|a|abort|q|quit)
        provider_setup_aborted
        exit 0 ;;
      *)
        continue ;;
    esac
  done
}

# The one entry point the runner calls, for the commands that actually start the agent.
ensure_provider_configured() {
  provider_configured && return 0

  local target missing
  target="$(provider_env_file)"
  missing="$(provider_missing_names)"

  # `--env <path>` is the user naming their file: it is never shadowed by a new one written
  # beside it, so the guidance names *their* file and stops.
  if [ -n "${ENV_FILE_ARG:-}" ]; then
    provider_guidance "${ENV_FILE:-$ENV_FILE_ARG}" "$missing"
    die "the provider named by --env is incomplete: set ${missing:-the OPENAI_* fields} in ${ENV_FILE:-$ENV_FILE_ARG}"
  fi

  # An existing file is the user's — it holds the other knobs too, and a guide that rewrote it
  # would destroy them. This is checked *before* the interactivity test below, because "the
  # file is already there" is a fact about the filesystem and not about who is watching: the
  # user gets the specific advice (add the fields to it) whether or not a terminal is present.
  if [ -f "$target" ]; then
    provider_guidance "$target" "$missing"
    die "$target already exists: add the fields above to it rather than overwriting it"
  fi

  # No file to preserve but nobody to answer a prompt either (`--yes`, or a detached/piped
  # run): be deterministic about it rather than blocking on a question no one can answer.
  if [ "${ASSUME_YES:-0}" = "1" ] || [ ! -t 0 ]; then
    provider_guidance "$target" "$missing"
    die "no inference provider is configured for this project"
  fi

  # A tty, no provider and no file yet: this is the case the guide exists for.
  guide_provider_setup
}
