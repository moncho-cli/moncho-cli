# Protocol — the nudelblase object

A **nudelblase** is one positioned node holding a conversation, the assets hanging off it,
and the configuration that reaches its agent. It is the unit two peers exchange: a
**holder** that owns the node and an **agent** that does the work. The normative
specification is `noodles.md`; this spec is the behavioural contract for the
implementation in `utils/nudelblase/`.

## The object is borrowed, the exchange is ours

The node's geometry and colour — `type`, `x`, `y`, `width`, `height`, `color`, with
z-order by array position — are **JSON Canvas 1.0**, not invented here. JSON Canvas
already defines a positioned node on an infinite plane, it is MIT-licensed and it is
small, so a second spelling of the same fields would buy no interoperability and cost
every reader a translation.

What JSON Canvas does not define is what this protocol exists for: it has no document
version, no exchange, no patch or merge semantics and no notion of an actor. So the
object is borrowed and the exchange is ours. A nudelblase is a JSON Canvas `group` — the
container type — which is exactly what it is: a conversation with assets hanging off it
(`utils/nudelblase/model.js#NODE_TYPE`).

## The shape

`normalizeNudelblase()` is the one place the shape is fixed. It is **lenient** on
everything except identity:

- a missing `assets` array reads as an empty one, because the holder merges leniently and
  a slightly odd document must not strand a conversation;
- a document with **no `id`** is refused, because every merge rule keys on identity
  (`utils/nudelblase/model.js#normalizeNudelblase`);
- a message whose `role` is outside the three-word vocabulary (`user`, `agent`, `system`)
  is **mapped**, never passed through — a peer with a richer internal vocabulary maps onto
  the three before sending and may carry the original in `meta`
  (`utils/nudelblase/model.js#normalizeMessage`);
- an asset's protocol members are kept and its presentation members (`angle`, `distance`,
  `width`, `height`) are gathered into a `view` sub-object, so a different view may ignore
  or replace them without touching anything a peer depends on
  (`utils/nudelblase/model.js#normalizeAsset`).

## `config` is split, and the split is normative

`config` carries two kinds of key, and the difference is not cosmetic:

| | Keys | Who must honour it |
| --- | --- | --- |
| **protocol** | `agentUri`, `pollMs`, `autoPoll`, `branchOf` | Every implementation. |
| **view** | `radius`, `layout`, `collapsed`, `locked`, `opacity`, … | Only the view that wrote them. |

`PROTOCOL_CONFIG_KEYS` and `VIEW_CONFIG_KEYS` name the two sets
(`utils/nudelblase/model.js#PROTOCOL_CONFIG_KEYS`). `branchOf` rides the protocol set
because it is what lets a child that is travelling alone still know where it came from.
The split is enforced by the **validator**, not by the normaliser: a peer is never failed
for a view key it does not know, while a reply that sets a non-protocol key is warned
about.

Position is protocol, not view: a nudelblase is a *positioned* node, so where it sits is
part of what it is.

## `state` is the agent's, and only the agent's

`state.phase` is one of `idle`, `working`, `error`, `unknown`
(`utils/nudelblase/model.js#PHASES`). An absent phase reads as **`unknown`**, never
`idle`: "we have not been told" and "the agent says it is waiting" are different facts,
and a board that painted the first as the second would show a bubble as ready when nobody
has spoken.

The holder's own observations never enter the document. When a holder cannot reach an
agent it renders that fact locally; writing it into `state` would hand the agent the
holder's opinion of it on the next poll.

## The merge is idempotent, and identity is what makes it so

A reply is a **patch**, and merging it must change nothing when it is applied twice — the
holder polls, so a repeated reply is the ordinary case rather than an edge one
(`utils/nudelblase/exchange.js#mergeReply`). The rules:

- **messages are appended by `id`** — one whose id is already present is a repeat and is
  ignored, which is what stops a repeated reply growing the conversation;
- **assets and requests are keyed by `id`** — an existing id is replaced, a new one is
  appended;
- **`state` replaces** wholesale, because a phase is a fact about now;
- **`config` merges key by key, protocol keys only**;
- **reserved members are ignored** — the holder owns identity and geometry, so a reply
  that tries to move or renumber the node changes nothing, and the members it tried to set
  are reported back so the rule is observable.

`id` is deliberately **not** in the reserved set: a reply must carry the id of the object
it answers, which is how a batch tells its entries apart. It names the node; it does not
get to renumber it (`utils/nudelblase/model.js#REPLY_RESERVED_KEYS`).

`branchOf` is reserved in `config` for the same reason: the branch relation is fixed at
creation and never changes (`utils/nudelblase/exchange.js#REPLY_RESERVED_CONFIG_KEYS`).

## Versioning is the protocol's own

`version` is the **protocol** version, deliberately independent of any implementing
application's release number: a peer must be able to tell which protocol it is dealing
with before it parses a single field, and an agent's own semver is not that fact
(`utils/nudelblase/protocol.js#PROTOCOL_VERSION_STRING`).

The protocol layer is **isolated from moncho**: `utils/nudelblase/protocol.js` imports
nothing, so the protocol definition can be read, copied or reimplemented without dragging an
application along with it. `utils/nudelblase/model.js` imports the version from there rather
than declaring its own, so the document a peer sends and the rule that judges it cannot drift
apart. The version tracks `noodles.md`'s own header, because that document is what a client
implements against.

Compatibility has **two regimes**, and which one applies is decided by the reference
version (`utils/nudelblase/protocol.js#isCompatible`):

- **while the major is `0`** — decided on `major.minor`, because a pre-1.0 minor bump MAY
  break a peer: `0.1.0` and `0.2.0` are different protocols, and only a patch bump is
  additive (`utils/nudelblase/protocol.js#isPreStable`);
- **from `1.0.0` on** — decided on the **major alone**. A minor or patch bump is additive
  and ignorable, so only a major mismatch is a refusal.

Two cases are deliberately not refusals:

- **no version at all** — accepted, because a peer that predates versioning stays usable;
  the caller stamps it on arrival;
- **a version with no numbers** — refused, because guessing what `"v2"` meant is how two
  peers silently disagree.

## Validation is the agent's job

The holder merges leniently, so calling `validateReply()` before answering is the only
place a defect becomes visible before it reaches a board
(`utils/nudelblase/validate.js#validateReply`). That asymmetry is deliberate: a holder
that refused a slightly odd document would strand a conversation, while an agent that
ships a broken patch corrupts one.

Every issue carries a `path` (`assets[2].uri`) and a `severity`:

- **error** fails the document — a missing id, an unknown role, a wrong node type, a major
  mismatch, a reserved key in a reply;
- **warning** reports something suspicious without refusing it — a duplicate id, a
  `blob:` URI, a `localhost` URI, a `kind` that contradicts the URI, a non-protocol config
  key, a large inline `data:` URI, a `sha256:` URI that disagrees with `sha256`.

A `blob:` URI is a warning rather than an error because it is *fetchable by its creator*
and merely useless to everyone else; the peer that holds local bytes must publish them at
a real URI (`utils/nudelblase/validate.js#isFetchableUri`).

The last two warnings come from §5.3. A **large inline `data:` URI** is flagged because its
bytes travel in the document on every poll — legal, but worth masking. A **`sha256:` URI
that disagrees with the `sha256` member** is flagged because the asset cannot then be
verified, which makes it unreachable (`utils/nudelblase/validate.js#isInlineDataUri`,
`#digestUriDisagrees`).

## See also

- The normative specification: `noodles.md`
- The endpoint that serves this object: `docs/protocol/nudelblase-endpoint`
- Proof: `tests/nudelblase-protocol.test.js`
