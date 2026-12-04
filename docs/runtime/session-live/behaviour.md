# Runtime — which sessions are running

A session folder says a conversation *exists*. Nothing said whether a process is holding it.
While only one moncho could run, that was invisible: nothing else could be in the same
conversation. Once two sessions can run at once (`docs/runtime/session-worktrees`) the
missing fact becomes a correctness bug — `--continue` means "open the newest session", and
with one session already open "the newest" may well be *that* one, so two processes would
open one conversation and each save over the other's turns.

`utils/session-live.js` is the missing fact: a marker per running session, in a registry
directory, read before a session is claimed.

## The registry

One file per running session, named for the id:

```
.moncho/live/<id>.json      { id, pid, at }
```

Under `.moncho/` because that directory is already excluded from the user's history
(`bin/lib/git.sh#ensure_local_excludes`), and **relative** like every other state path, so it
resolves through the same sandbox (`utils/path-safety.js#resolveProjectPath`).

## It is scoped to the store it guards

The registry is deliberately **not** shared across worktrees. `listSessions()` reads
`agent/sessions` relative to the cwd, so the set of sessions a process can see is already
cwd-scoped — and a session running in a worktree has a store of its own inside that worktree
(`docs/runtime/session-worktrees`). A registry reaching across worktrees would report a
session live while the store in front of the caller could not open it anyway. Beside the
store, it answers exactly the question that matters: *is anybody holding a session I could
claim?* `MONCHO_LIVE_DIR` overrides the path for a caller whose cwd is not the store's root.

## Liveness is the pid, not the file

`liveSessions()` asks whether each marker's process still exists
(`process.kill(pid, 0)`), and reports `live` per entry. A marker whose process is gone is a
**crash**, not a live session:

- reading the file alone would let a `kill -9` leave a session permanently unclaimable, with
  no way for the user to clear it;
- so `markLive()` **replaces** a marker whose holder is dead (`STALE_REPLACED`), and refuses
  only a marker whose holder is genuinely alive (`ALREADY_LIVE`, naming the pid).

`pidAlive()` treats `EPERM` as **alive**: the process exists and belongs to somebody else,
which is not the same as it being gone.

## The claim is exclusive, and follows the identity

`markLive()` writes with `wx`, so a session cannot be silently taken over — the answer to
"who owns this session" is the one that got there first.

Three commands change which session the process holds while it keeps running: `/new` (a fresh
id), `/sessions` (an adopted one) and `/upgrade` (the id the migration moved it to). In each,
`moveLive()` frees the old id and claims the new one
(`app/session-loop.js`). Without it the conversation just left would stay marked live for as
long as the process runs, and could never be reopened.

## Where the rules are enforced

| Rule | Where |
| --- | --- |
| `--continue` refuses while any session is live | `main.js` — the check precedes the pick |
| a live session cannot be claimed | `app/commands.js#sessionsCommand` (`SESSION_LIVE`) |
| the claim follows the identity | `app/session-loop.js` (`moveLive`) |
| the registry is released on exit | `main.js` — `process.on('exit', …)` |

The **ordering** in `main.js` is the contract, not an implementation detail: the live check
runs *before* `listStoredSessions()`, because a check that ran after the pick would let two
processes both pass it and both open the same conversation. The claim is taken *after* the
decision, so a run that declined to open does not claim the id it named.

The `/sessions` check also precedes the version gate, so a refused claim loads no chunks and
leaves the conversation you are in exactly as it was.

## Pids are reused inside a container, so the registry is cleared at container start

`pidAlive()` is sound on a host and **wrong across a container boundary**: pids inside a
container start at 1 every time, so a container that was killed leaves a marker naming pid 1,
and the next container's agent *is* pid 1 — a stale claim that looks permanently live.

`bin/lib/container.sh#reset_live_registry` therefore removes the markers whenever a container
is created or started: at that moment nothing from a previous container is running, whatever
its markers say. A session worktree keeps its own registry inside the worktree, so each one is
cleared too.

## The registry may lose a fact, never a turn

Every failure is a status, not a throw: an unwritable registry, an unreadable marker and a
missing directory all degrade to "nobody is live". The worst case is then the one the module
already handles — a session that could be opened twice — where the alternative, a registry
that can refuse to start a session, would make a bookkeeping file into an outage.

## See also

- The store whose sessions these are: `docs/runtime/session-store`
- Why two sessions can run at once: `docs/runtime/session-worktrees`
- The version gate that runs beside the claim check: `docs/runtime/session-version`
- Proof: `tests/session-live.test.js`
