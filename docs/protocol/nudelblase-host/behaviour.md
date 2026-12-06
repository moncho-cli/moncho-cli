# Protocol — the nudelblase host

The endpoint (`docs/protocol/nudelblase-endpoint`) is built from injected seams so its
exchange is provable without a socket, a provider or a session on disk. The **host**
(`app/nudelblase-host.js#createNudelblaseHost`) is the other half: it supplies those seams
from the running process — the stored session to read, the front end to inject a prompt
into, and the turn state to report.

## One process holds one session

A moncho process owns exactly one conversation (`utils/session-live.js`,
`docs/runtime/session-live`), so the host answers for that one and **refuses to inject into
any other**. A poll naming a different session is still *read* — `loadStoredSession()` is a
pure disk read, and a board may inventory every conversation from one endpoint — but a
prompt for a session this process does not hold is refused rather than queued, because
queueing it would start a turn in a conversation the caller did not name.

`isWorking()` and `lastError()` follow the same rule: a session this process does not hold
is never reported as working *here*, whatever it is doing somewhere else.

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
