# Protocol — the nudelblase host

The endpoint (`docs/protocol/nudelblase-endpoint`) is built from injected seams so its
exchange is provable without a socket, a provider or a session on disk. The **host**
(`app/nudelblase-host.js#createNudelblaseHost`) is the other half: it supplies those seams
from the running process — the stored session to read, the front end to inject a prompt
into, and the turn state to report.

## One process holds one session, and every other bubble gets its own

A moncho process owns exactly one conversation (`utils/session-live.js`,
`docs/runtime/session-live`), so the session it holds is driven through the front end. A
bubble naming any **other** id is not refused: it is given its own process
(`app/bubble-runner.js`), which claims the id itself, keeps its own window and writes its own
session file. Isolation is what a separate process already is, so the invariant is honoured
rather than weakened to get it.

A poll naming a different session is still *read* — `loadStoredSession()` is a pure disk read,
and a board may inventory every conversation from one endpoint.

`isWorking()` and `lastError()` follow the same split: the held session's turn state is this
process's own, and a bubble's is its child process's, which is why the runner is asked.

## A bubble's home, and why both halves must agree

A bubble's child runs in `agent/bubbles/<id>` (`utils/bubble-home.js`), so its session folder,
its board, its inbox and its logs live under that home rather than in the shared
`agent/sessions/`. That is what keeps a board-raised conversation from contaminating the
repository: before it, the child inherited the app checkout as its cwd, and every state path in
the app is cwd-relative, so a bubble dropped its session folder into the shared store and its
work product into the repository root.

The board travels between the two processes, so **this** process has to resolve those same
paths or the board would be written to one place and read from another — a bubble that
silently never sees what it was asked to work on. The rule is decided from the id alone, before
any spawn, because the endpoint records the board *before* it hands the prompt over: a set of
"bubbles I have spawned" would be empty on a bubble's very first poll, which is exactly the
poll that writes the board the child then reads.

## The injection seam is the front end

A remote prompt reaches the loop through the path a typed one takes. The host submits it
through `tui.promptInput.submit()`, which settles an armed question when the session is
idle — exactly the loop awaiting `cli.question()` — and queues the message when a turn is
in flight (`app/prompt-input.js`). A remote prompt and a typed one therefore cannot behave
differently.

## The dedup window, and why the host owns it

The endpoint dedupes against the **stored** session, and the store lags: a prompt that has
been injected but whose turn has not yet written its first chunk is not in the record, so
the next poll would look like new work and the same turn would start twice. The host
remembers what it handed over (`app/nudelblase-host.js#createNudelblaseHost`), which closes
that window — and it is the host's job because only the host knows what it actually
injected.

`reset()` forgets the set, so a resumed conversation is not deduped against prompts from
before the resume.

## Turn state is reported, and cleared

`noteTurnError(error)` records a failed turn, so the next poll answers `state: error` with
the reason in prose; `noteTurnLanded()` clears it, because a later turn that succeeded means
the failure is no longer the state of the conversation. The loop calls both
(`app/session-loop.js#onTurnError`, `#onTurnLanded`) — the error hook was added for this,
and it is additive: with no hook the throw is exactly what it was.

A failure is news a board has to see. A bubble that silently stopped working is worse than
one that says why.

## Listening is opt-in, and the socket dies with the session

`listen()` returns `null` unless a port was asked for
(`config/constants.js#NUDELBLASE_PORT`), so a session that never wanted an endpoint never
opens a socket. The server it returns is exposed as `server`, and startup closes it when the
loop ends: a listener outliving the conversation would answer polls about a session nobody
holds any more.

## The bind interface, and why it defaults to loopback

The host binds the interface it is given (`config/constants.js#NUDELBLASE_HOST`), which
defaults to loopback. That default is what keeps an endpoint nobody meant to expose off the
network, and it is also the reason a published port alone reaches nothing: `MONCHO_PUBLISH`
maps a host port to a container one, but a server bound to `127.0.0.1` *inside* the container
is still unreachable from the mapped host port (`docs/runtime/published-ports`). Reaching it
from outside therefore takes all three settings — a port to listen, `0.0.0.0` to bind beyond
loopback, and a published port to join the two. Once it is reachable, the token below stops
being optional.

The bearer token (`config/constants.js#NUDELBLASE_TOKEN`) is checked in the `authorize` seam,
and `401` is told apart from `403` — "who are you" and "not you" are different answers
(`noodles.md` §8).

## See also

- The normative specification: `noodles.md`
- The endpoint this host binds: `docs/protocol/nudelblase-endpoint`
- The session record it reads: `docs/runtime/session-store`
- Proof: `tests/nudelblase-host.test.js`
