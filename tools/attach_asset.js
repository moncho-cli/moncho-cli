import { defineTool } from '../utils/tool-schema.js';
import { getSession } from '../utils/host.js';
import { appendAsset } from '../utils/nudelblase-store.js';

/**
 * Attach an asset to the **board** the agent is serving (`docs/protocol/nudelblase-assets`).
 *
 * The board cares about assets, not a transcript: a chart the agent describes in prose is not
 * a chart. This is how the agent hands one over — the file it produced is named by `uri`, and
 * the endpoint delivers it to the holder on the next poll, which merges it by `id`
 * (`noodles.md` §3.3).
 *
 * An asset is **addressed by `uri`**, and whoever creates it serves it (§5): no bytes are
 * copied into the document. So the agent publishes the file it wrote — a path under the
 * project, or a URL it serves — and the holder fetches it.
 */

/** The failure codes this tool can explain, with the line that lets the model fix it. */
const GUIDANCE = Object.freeze({
  NO_SESSION: 'This process is not serving a board, so there is nothing to attach an asset to.',
  MISSING_URI: 'Pass `uri`: where the bytes can be fetched (a project path or a URL).',
  INVALID_ASSET: 'Pass `uri` as a non-empty string, and `kind` as a short word like "image" or "document".',
});

const { definition, execute } = defineTool({
  name: 'attach_asset',
  description: 'Attach an asset (a file you produced, or one the holder should see) to the nudelblase you are '
    + 'serving. The board shows assets, not prose: attach what you made rather than describing it. The asset is '
    + 'addressed by `uri` — the holder fetches the bytes from there, so point it at a file you wrote or a URL you '
    + 'serve. Attaching the same `id` twice replaces rather than duplicates.',
  parameters: {
    properties: {
      uri: {
        type: 'string',
        description: 'Where the bytes can be fetched: a project-relative path (e.g. "report/chart.svg") or a URL.',
      },
      kind: {
        type: 'string',
        description: 'What sort of asset it is: "image", "document", "data", "code", … Defaults to "binary".',
      },
      label: {
        type: 'string',
        description: 'A short human-readable name for the asset. Defaults to the uri.',
      },
      id: {
        type: 'string',
        description: 'A stable id. Omit to let one be derived; pass the same id to replace an asset.',
      },
    },
    required: ['uri'],
  },
  async execute(args) {
    const session = getSession();
    const id = session?.id;
    if (!id) {
      return JSON.stringify({
        status: 'error',
        code: 'NO_SESSION',
        message: 'attach_asset failed: this process is not serving a board.',
        guidance: GUIDANCE.NO_SESSION,
      });
    }

    const uri = typeof args?.uri === 'string' ? args.uri.trim() : '';
    if (!uri) {
      return JSON.stringify({
        status: 'error',
        code: 'MISSING_URI',
        message: 'attach_asset failed: "uri" is required.',
        guidance: GUIDANCE.MISSING_URI,
      });
    }

    try {
      const dir = typeof session.dir === 'string' && session.dir ? session.dir : undefined;
      const asset = appendAsset(id, {
        uri,
        ...(typeof args.kind === 'string' && args.kind.trim() ? { kind: args.kind.trim() } : {}),
        ...(typeof args.label === 'string' && args.label.trim() ? { label: args.label.trim() } : {}),
        ...(typeof args.id === 'string' && args.id.trim() ? { id: args.id.trim() } : {}),
      }, dir ? { dir } : {});

      return JSON.stringify({
        status: 'success',
        asset,
        message: `Attached ${asset.id} to the board; the holder will fetch it from ${asset.uri}.`,
      });
    } catch (error) {
      return JSON.stringify({
        status: 'error',
        code: error.code || 'INVALID_ASSET',
        message: `attach_asset failed: ${error.message}`,
        guidance: GUIDANCE.INVALID_ASSET,
      });
    }
  },
});

export { definition, execute };
