# Runtime — dependency volumes (the tree your packages live in)

The agent works in a container whose `/app` **is** your checkout (bind mode,
`docs/agent/host-fence`). Your dependencies are not in the checkout, though: they are
installed *into the image*, because a fresh clone has no `node_modules` and the build is
the only thing that can produce one. But the bind mount over `/app` hides whatever the
image put there — so the image's tree has to be layered back on top, and it has to be
writable by the uid the container runs as.

That layering is what this spec is about. It is one mechanism, in three parts, and each
part answers a failure the other two cannot.

## The problem: an image directory behind a bind mount

Three things have to be true at once, and a plain mount satisfies none of them.

1. **The image's tree must win** over the host's. A `node_modules` on the host is built
   for the host's platform and Node version; the image's is built for the container's.
2. **The tree must survive the run.** The runner creates the container with `--rm`
   (`bin/lib/container.sh#run_container`), so anything that lives only inside it is gone
   the moment it exits — including every package installed during the session.
3. **The mapped uid must be able to write it.** The container runs as the host uid
   (`-u $(id -u):$(id -g)` in `build_run_args`), which is neither root nor in the image's
   `/etc/passwd`. A directory the image created as root is mode 0755 and refuses the
   write with `EACCES`.

An **anonymous** volume — `-v /app/node_modules`, the shape `start.sh` still uses —
solves (1) and (3) only by accident, and fails (2): docker discards it with the container.
Its root also comes back `root:root` 0755, because docker seeds a new volume from an image
directory's *contents* and never from that directory's own mode — so (3) fails too, and
`npm install` inside the run dies on `EACCES`.

## The three parts

### 1. Which paths, decided by the project's kind

`deps_paths_for_kind` (`bin/lib/common.sh`) is the one mapping from a project kind to the
container paths that hold its packages:

| kind | paths | why there |
| --- | --- | --- |
| `node` | `/app/node_modules` | the workspace's own tree; the one place a Node project resolves from, and the starter already ignores it |
| `python` | `/opt/venv` | a virtualenv *outside* the workspace, so the bind mount cannot hide it |
| `go` | `/go/pkg/mod`, `/go/build-cache` | the module cache and the build cache, kept out of the checkout |
| `minimal` | *(none)* | a project with no toolchain gets no directory moncho invented inside it |

`detect_kind` (the same file — moved there from `bin/lib/template.sh` so there is one
mapping, not two) is what names the kind, and it is the *same* function the starter menu
uses. A starter and the runner therefore cannot disagree about where a language keeps its
packages: the file the starter installs into is the path the runner mounts.

The mount is decided by the kind and **never gated on the directory already existing** in
the checkout. An earlier rule gated on that, and it failed the case that matters most: a
fresh clone has no `node_modules` at all, so nothing was mounted and the image's own
install was hidden by the bind mount instead of winning over it.

### 2. A **named** volume per path, kept between runs

`deps_volume_name` (`bin/lib/common.sh`) derives the volume name from the workspace hash
*and* the path, so two workspaces never share a tree and a project that changes kind never
hands an old tree to a new path:

```
moncho-deps-<workspace-hash>-<slugged-path>     # /app/node_modules -> app-node-modules
```

`resolve_workspace` fills `DEPS_MOUNTS` and `DEPS_VOLUMES` from that mapping, and
`build_run_args` (bind mode) mounts each as `volume:path`. Because the volume is **named**
rather than anonymous, docker keeps it after the container is removed: (2) now holds, and a
package installed in one session is still there in the next.

Docker creates the volume on first use and **seeds it from the image's directory**, so the
tree the image built wins (1) with no copy step in the runner at all.

#### Exit, stop and restart all keep the tree

The lifecycle matters as much as the mount, because "kept between runs" is only true while
nothing removes it. It is worth stating plainly which commands do and do not:

| Command | What it removes | The dependency volume |
| --- | --- | --- |
| exit a foreground run | the container (`--rm`) | **kept** — `--rm` drops only *anonymous* volumes |
| `moncho-cli stop` | the container (`docker rm`) | **kept** — a plain `rm` takes no volumes at all |
| `moncho-cli start` / `run` again | nothing | **reattached** — the name is derived, so it is the same volume |
| `moncho-cli build` / `--rebuild` | the volume (`refresh_deps_volumes`) | refreshed from the new image |
| `moncho-cli uninstall --purge` | every `moncho-deps-*` volume | removed with the install |

The distinction is docker's own grammar, and it is the whole reason the volume is named:
`docker rm` (what `stop` runs) removes no volumes; `docker rm -v` / `--volumes` and
`docker run --rm` remove only **anonymous** ones — "if a volume was specified with a name,
it will not be removed". `stop_container` and `run_container` therefore call docker without
`-v`, and nothing in the lifecycle passes it. Only `refresh_deps_volumes`, on the build
path, deletes a named volume, and only so a rebuild can re-seed it.

Because the name is a pure function of the workspace and the path (`deps_volume_name`), a
stop-then-run cycle resolves the *same* volume every time: the tree built up over earlier
sessions is reattached rather than orphaned. `tests/dependency-volumes.test.js` pins all of
this — the stop argv, the single deliberate removal, and the name's identity across runs.

### 3. The volume root made writable, and re-seeded on a rebuild

`ensure_deps_writable` (`bin/lib/container.sh`) runs one throwaway container as root —
`mkdir -p <path> && chmod a+rwX <path>` over each mounted volume — before the agent's own
starts, on both `run` and `start`. It is the exact counterpart of
`ensure_state_writable`, and it exists for the same reason: the volume root is
`root:root` 0755 and only root can change that. Only the mount root is touched, never
`-R`; the contents are already world-writable from the image, and a recursive chmod over a
large `node_modules` would cost more than it could ever fix. A failure warns rather than
aborting, because the agent's own write reports the problem far better than this step can.

That closes (3), and it brings a new hazard with it: docker seeds a named volume **only
while it is empty**, so a rebuild would leave the volume holding the *old* image's tree for
ever. The Monchofile could gain a dependency, the build could install it, and the running
container would still resolve the stale one — image and code disagreeing with nothing
reporting it. `refresh_deps_volumes` (`bin/lib/container.sh`) therefore removes them from
the **build** path (`bin/lib/image.sh#build_project_image`), so the next run re-seeds each
one from the image just built. It is called from the build and never from `run`, and it
announces what it did, because it *does* discard what the agent installed by hand — the
right trade for a rebuild, the wrong one for a plain run.

## What is *not* covered here

The **payload's own** dependencies (`/opt/node_modules`) stay an anonymous volume. That is
deliberate and is a different case: they belong to the agent's runtime rather than to your
project, the payload is mounted read-only beside them (`docs/agent/host-fence`), and
re-seeding them from the baked image on every run is exactly what is wanted there.

The dependency volumes are **not** part of your history in the way the state volume is. A
state volume holds your sessions and cannot be recovered; a dependency volume is rebuilt
from its image on the next run. `moncho-cli uninstall` leaves both in place and
`--purge --yes` removes both — the message says which is which.

## See also

- Implementation: `bin/lib/common.sh`, `bin/lib/container.sh`, `bin/lib/image.sh`
- The mount boundary this is layered on: `docs/agent/host-fence`
- The state volume's equivalent step: `bin/lib/container.sh#ensure_state_writable`
- Which starter a kind gets: `templates/README.md`
- Proof: `tests/dependency-volumes.test.js`, `tests/templates.test.js`
