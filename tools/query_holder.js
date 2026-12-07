import { createHash } from 'node:crypto';

import { defineTool } from '../utils/tool-schema.js';
import { getSession } from '../utils/host.js';
import { appendQuery } from '../utils/nudelblase-store.js';

/**
 * Ask the **holder** for something the agent does not have
 * (`docs/protocol/nudelblase-query`, `noodles.md` §6).
 *
 * The reply is the agent's only voice, and until this tool existed that voice could say
 * things but not *ask* for them. An agent that needed a file the holder was holding had no
 * way to say so: it could describe what it wanted in prose and hope, or go looking in the
 * project folder — which is the failure the board exists to prevent.
 *
 * Three kinds, and the difference between them is what the agent gets back:
 *
 *  - `fetch` — the bytes at a `uri`. The holder answers by adding an asset, or by posting to
 *    the `uploadUri` the query carries, or by inlining the bytes as `content` (§6.1).
 *  - `match` — *which* of the holder's things contain a pattern. Discovery, not delivery: the
 *    answer is a list of matches, and a match is a hint rather than the bytes (§6.2).
 *  - `branch` — ask the holder to branch the node. Kept because the protocol has it, though
 *    it is the odd one out: `fetch` and `match` are "give me information", this is "do a
 *    thing".
 *
 * The query rides the reply on **every** poll until the holder answers it, so the agent does
 * not have to ask twice — and the answer comes back as a file in the session folder with a
 * short note saying where it is, never as bytes in the conversation.
 */

/** The failure codes this tool can explain, with the line that lets the model fix it. */
const GUIDANCE = Object.freeze({
  NO_SESSION: 'This process is not serving a board, so there is no holder to ask.',
  MISSING_URI: 'Pass `uri`: what to fetch (a URL, a `sha256:<digest>`, or a name the holder knows).',
  MISSING_PATTERN: 'Pass `pattern`: the plain substring to search the holder\'s things for. It is not a regex.',
  UNKNOWN_KIND: 'Pass `kind` as "fetch", "match" or "branch".',
  INVALID_QUERY: 'Pass `kind` with the member it needs: `uri` for "fetch", `pattern` for "match".',
});

/**
 * A stable id for a query, so asking the same thing twice is one ask.
 *
 * Derived from what is being asked rather than counted, for the reason message ids are
 * derived (`app/nudelblase-bridge.js#messageIdFor`): a re-ask must land on the same query,
 * because that is what lets an agent recover a `content` payload it missed by re-issuing the
 * same id (`noodles.md` §6.3). A counter would make every re-ask a new query and the
 * recovery impossible.
 */
function queryIdFor(kind, subject) {
  return `q_${createHash('sha256').update(`${kind}:${subject}`).digest('hex').slice(0, 12)}`;
}

const { definition, execute } = defineTool({
  name: 'query_holder',
  description: 'Ask the holder of the nudelblase you are serving for something you do not have. '
    + '`kind: "fetch"` asks for the bytes at a `uri` (a URL, a `sha256:<digest>` the holder can '
    + 'resolve, or a name it knows); `kind: "match"` asks which of the holder\'s things contain a '
    + '`pattern` (a plain substring, never a regex) — use it to discover what exists before '
    + 'fetching. The ask rides every poll until it is answered, and the answer arrives as a file '
    + 'in your session folder with a note saying where: read it with read_file. Asking the same '
    + 'thing twice is one ask, so a re-ask is how you recover an answer you missed.',
  parameters: {
    properties: {
      kind: {
        type: 'string',
        description: 'What to ask for: "fetch" (the bytes at a uri), "match" (which things contain a pattern), or "branch". Defaults to "fetch".',
      },
      uri: {
        type: 'string',
        description: 'For "fetch": what to fetch. A URL, a `sha256:<digest>`, or a name the holder knows.',
      },
      pattern: {
        type: 'string',
        description: 'For "match": the plain substring to look for. Not a regex — the holder may be a plain search.',
      },
      why: {
        type: 'string',
        description: 'Why you need it, in a few words. Shown to the holder so it can judge the ask.',
      },
      deliver: {
        type: 'string',
        description: 'How the bytes should arrive: "asset" (default), "upload", or "content" (inline, for when you have no reachable route).',
      },
      uploadUri: {
        type: 'string',
        description: 'Where the holder may POST the bytes, when `deliver` is "upload".',
      },
      id: {
        type: 'string',
        description: 'A stable id. Omit to derive one from what you are asking; pass the same id to re-ask.',
      },
    },
    required: ['kind'],
  },
  async execute(args) {
    const session = getSession();
    const id = session?.id;
    if (!id) {
      return JSON.stringify({
        status: 'error',
        code: 'NO_SESSION',
        message: 'query_holder failed: this process is not serving a board.',
        guidance: GUIDANCE.NO_SESSION,
      });
    }

    const kind = typeof args?.kind === 'string' && args.kind.trim() ? args.kind.trim() : 'fetch';
    if (!['fetch', 'match', 'branch'].includes(kind)) {
      return JSON.stringify({
        status: 'error',
        code: 'UNKNOWN_KIND',
        message: `query_holder failed: "${kind}" is not a query kind.`,
        guidance: GUIDANCE.UNKNOWN_KIND,
      });
    }

    const uri = typeof args?.uri === 'string' ? args.uri.trim() : '';
    const pattern = typeof args?.pattern === 'string' ? args.pattern.trim() : '';

    // The member the kind needs, checked here rather than at the holder: an ask the holder
    // cannot act on is a turn spent for nothing, and the model can fix it in one call.
    if (kind === 'fetch' && !uri) {
      return JSON.stringify({
        status: 'error',
        code: 'MISSING_URI',
        message: 'query_holder failed: a "fetch" needs "uri".',
        guidance: GUIDANCE.MISSING_URI,
      });
    }
    if (kind === 'match' && !pattern) {
      return JSON.stringify({
        status: 'error',
        code: 'MISSING_PATTERN',
        message: 'query_holder failed: a "match" needs "pattern".',
        guidance: GUIDANCE.MISSING_PATTERN,
      });
    }

    try {
      const dir = typeof session.dir === 'string' && session.dir ? session.dir : undefined;
      const options = dir ? { dir } : {};
      const subject = kind === 'match' ? pattern : uri;
      const queryId = typeof args.id === 'string' && args.id.trim()
        ? args.id.trim()
        : queryIdFor(kind, subject);

      const query = appendQuery(id, {
        id: queryId,
        kind,
        ...(uri ? { uri } : {}),
        ...(pattern ? { pattern } : {}),
        ...(typeof args.why === 'string' && args.why.trim() ? { why: args.why.trim() } : {}),
        ...(typeof args.deliver === 'string' && args.deliver.trim() ? { deliver: args.deliver.trim() } : {}),
        ...(typeof args.uploadUri === 'string' && args.uploadUri.trim()
          ? { uploadUri: args.uploadUri.trim() }
          : {}),
      }, options);

      return JSON.stringify({
        status: 'success',
        query,
        message: `Asked the holder for ${kind === 'match' ? `matches of "${pattern}"` : uri}`
          + ` (query ${query.id}). It rides every poll until answered; the answer arrives as a`
          + ' file in your session folder with a note saying where.',
      });
    } catch (error) {
      return JSON.stringify({
        status: 'error',
        code: error.code || 'INVALID_QUERY',
        message: `query_holder failed: ${error.message}`,
        guidance: GUIDANCE.INVALID_QUERY,
      });
    }
  },
});

export { definition, execute, queryIdFor };
