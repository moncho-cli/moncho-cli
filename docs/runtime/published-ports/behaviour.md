# Runtime — publishing a container port to the host

The agent runs in a container, so a server it starts — a dev server, a database, an app it
has just built — listens on a port *inside* that container. Nothing on the host can reach
it. `MONCHO_PUBLISH` is the setting that joins a container port to the host, and it is
deliberately the one env-file name the **runner** reads rather than forwards.

## Why it cannot travel the normal way

Every other name in the env file is a *variable*: `bin/lib/env.sh#build_env_flags` turns
each declared name into `-e NAME`, and docker reads the value out of the runner's process.
That channel cannot express a port. A published port is a `-p` flag on `docker run`, and it
has to exist **before** the container is created — so it is the runner itself that must read
the value (`bin/lib/publish.sh#build_publish_flags`, called from
`bin/lib/container.sh#build_run_args`).

The env file is the right home for it because it is sourced as shell
(`bin/lib/env.sh#load_env_file` uses `set -a`), which is exactly what puts
`$MONCHO_PUBLISH` in the runner's environment in time for the argument list to be built.
Both entry points read the same file for the same reason: `moncho-cli` reads the workspace's
`./.env.moncho`, and `start.sh` reads the checkout's `./.env`.

## The one rule worth stating: a bare port is loopback

`MONCHO_PUBLISH=34001` publishes on `127.0.0.1:34001:34001`, **not** `0.0.0.0`. The short
form is the one people write, and a dev server reached from a hotel network by accident is
the failure this avoids. An address that is meant to be reachable is written out:

| Written | Published |
| ------- | --------- |
| `34001` | `127.0.0.1:34001:34001` |
| `34001:3000` | `34001:3000` — taken as written, so docker's own default applies (`0.0.0.0`) |
| `0.0.0.0:34001:3000` | `0.0.0.0:34001:3000` — reachable from the network |
| `8080:80/udp` | `8080:80/udp` |

## The shape of the value

A comma-separated list of specs, each `PORT`, `HOST:CONTAINER` or `IP:HOST:CONTAINER`, with
an optional `/tcp`, `/udp` or `/sctp` (`bin/lib/publish.sh#normalize_publish_spec`). Ports
are `1`–`65535`, digits only.

- **Whitespace around a spec is a typo, not a port** — `8080, 3000` is two specs, and the
  spaces are stripped rather than refused.
- **An empty segment is refused.** `8080:` is a mistyped mapping, and it is refused
  *before* the spec is split, because a naive split drops the trailing empty field and
  would quietly publish a different mapping than the one written.
- **An unusable spec stops the run and names itself**
  (`bin/lib/publish.sh#publish_fail`). Silently dropping it would publish nothing while the
  user believed otherwise, which is the one outcome worse than not starting.

## A container is created once

`docker run` fixes the port set at creation, and `docker start` replays the argv the
container was created with (`bin/lib/container.sh#run_container`). A changed
`MONCHO_PUBLISH` therefore cannot reach a container that already exists. The runner says so
rather than leaving the user waiting on a port that will never open: the configured
host-side ports (`bin/lib/publish.sh#publish_host_ports`) are compared against the running
container's (`docker port`) and a mismatch is reported with the way out —
`moncho-cli stop`, then run again. `status` prints the resolved set
(`bin/lib/container.sh#show_status`).

## Binding inside the container

Publishing a port maps the host side to a container side; it does not make the server listen.
The process inside the container must bind `0.0.0.0` (or the container's own address), not
`127.0.0.1` — a server bound to loopback inside the container is unreachable from the mapped
host port. A Monchofile's `EXPOSE` is metadata and publishes nothing on its own.
