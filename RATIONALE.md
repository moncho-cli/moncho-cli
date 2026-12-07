# Why the nudelblase shape is this shape

Rationale for `noodles.md`, split out because it explains *why* rather than *what*. Nothing
here is normative: where this file and `noodles.md` disagree, `noodles.md` wins.

Not a pitch — the decisions a reader will otherwise assume are accidents.

**Pull, not push.** The holder POSTs the whole object and receives a patch (§3). A stream would
be lower latency, and streaming is what the agent-UI protocols of this era chose — AG-UI over
SSE, Microsoft's Agent Host Protocol over JSON-RPC subscriptions. The two differ in what
survives a drop: a stream evaporates, so resuming one means keeping a log and handing it back —
a document, arrived at the hard way. A document needs no such machinery. So the exchange
survives a proxy, a restart and a dropped connection with no replay log and no store, and a
repeated reply is a no-op **by construction** (§3.3), so `204` is reachable and an idle agent
costs nothing. The cost is latency, paid deliberately.

**The conversation is the document.** There is no private agent state: what the agent knows
is what the object says. An opaque-task model shows a peer tasks and artifacts but not the
reasoning, which lives in a session the peer cannot read. Keeping the reasoning in the object
makes the bubble auditable and portable, and lets a peer decide what to say by inspecting what
it was handed (§3.3), with no server-side session to keep in sync.

**Identity is content.** A message id is derived from the chunk's own role and text, and an
asset's digest is its version (§5.3). Merging is then idempotent for free, and change
detection needs no `version`, `etag` or `modified` member. The rule is one rule, applied in
two places.

**Geometry is borrowed, semantics are not.** The node's position and size are JSON Canvas's
(§1.1), so a canvas tool can draw a board. JSON Canvas has no conversation, no agent and no
state, so everything here is additive on top of it. The converse holds too: a spatial canvas of
agent contexts is today assembled by hand — tldraw computer, ComfyUI, Miro — and this document
makes it a shape a protocol can carry.

**The board federates; the bubble does not.** `config.agentUri` is **per node** (§1.2), so a
board of ten bubbles may point at ten agents on ten networks, and no peer has to know about
the others. Routing is the holder's, not the protocol's. The many-to-many surface is the
board; the bubble stays a single addressable context, which is what keeps one bubble's
failure, credential or network from being another's problem.

**The nearest neighbour.** Microsoft's Agent Host Protocol is the closest work to this
document: an open, agent-agnostic protocol between a host and its clients, with URI-addressed
channels — including a canvas channel whose resources carry a **content URI**, a missing one
meaning the source is unavailable. That is §5's shape, reached independently, and worth naming
because a reader will ask. It answers the transport question differently — **push**, JSON-RPC
subscriptions, immutable state, pure reducers — where this is pull, so the properties above
follow from the document rather than from a connection. Its canvas channel is also marked
**experimental**: a peer cannot yet treat it as a context boundary it can rely on.

**What this shape does not do.** One agent per bubble. Capability declaration is by asset
(§5.4), not by an agent card, so discovery is a read rather than a negotiation. No permission
model beyond §5.2's credential. Agent-to-agent traffic has no channel of its own yet (§16).
