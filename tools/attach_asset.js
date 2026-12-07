import { createHash } from 'node:crypto';

import { defineTool } from '../utils/tool-schema.js';
import { getSession } from '../utils/host.js';
import { appendAsset, recordAssetFile } from '../utils/nudelblase-store.js';
import { bubbleAssetPath } from '../utils/bubble-home.js';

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
 *
 * A project path is **published, not passed through**: the holder cannot read the agent's
 * working tree, so a bare `report/chart.svg` is a name nobody can fetch. When the uri is a
 * project path the tool records where the bytes live and hands the board the **route** that
 * serves them (`/asset/<session>/<id>`, §5.1) — which is what makes the asset reachable in
 * both directions. A URL is passed through untouched: the agent is not the one serving it.
 *
 * ## The path is recorded for the *parent*, not for this process
 *
 * A bubble runs in a home of its own (`utils/bubble-home.js`), so `report.md` means
 * `<bubble home>/report.md` to the agent that wrote it — while the endpoint that serves the
 * bytes is the **parent**, resolving against the workspace root. Recording the bare name would
 * have the parent look for the file at the repository root and find nothing, so the recorded
 * path carries the home (`bubbleAssetPath`). Outside a bubble the home is unset and the path is
 * recorded exactly as it always was.
 */

/** The failure codes this tool can explain, with the line that lets the model fix it. */
const GUIDANCE = Object.freeze({
  NO_SESSION: 'This process is not serving a board, so there is nothing to attach an asset to.',
  MISSING_URI: 'Pass `uri`: where the bytes can be fetched (a project path or a URL).',
  INVALID_ASSET: 'Pass `uri` as a non-empty string, and `kind` as a short word like "image" or "document".',
});

/** True when a uri names a scheme (`https:`, `data:`, `sha256:`) rather than a project path. */
const isAbsolute = (uri) => /^[a-z][a-z0-9+.-]*:/i.test(uri);

/**
 * A stable id for a project path, so the same file publishes to the same route.
 *
 * Derived from the path rather than counted, for the reason message ids are derived
 * (`app/nudelblase-bridge.js#messageIdFor`): attaching the same file twice must be a no-op
 * rather than a second asset, and a derived id is what makes that true.
 */
function routeIdFor(uri) {
  return `a_${createHash('sha256').update(uri).digest('hex').slice(0, 12)}`;
}

const { definition, execute } = defineTool({
  name: 'attach_asset',
  description: 'Attach an asset (a file you produced, or one the holder should see) to the nudelblase you are '
    + 'serving. The board shows assets, not prose: attach what you made rather than describing it. Pass a '
    + 'project-relative path (e.g. "report/chart.svg") and it is published at the route the holder fetches it '
    + 'from, or a URL you serve and it is used as given. Attaching the same `id` twice replaces rather than '
    + 'duplicates.',
  parameters: {
    properties: {
      uri: {
        type: 'string',
        description: 'Where the bytes are: a project-relative path (e.g. "report/chart.svg"), or a URL you serve.',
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
      const options = dir ? { dir } : {};
      const kind = typeof args.kind === 'string' && args.kind.trim() ? args.kind.trim() : undefined;
      const assetId = typeof args.id === 'string' && args.id.trim() ? args.id.trim() : undefined;

      // A URL the agent serves is passed through; a project path is published at the agent's
      // byte route, because the holder cannot read the agent's working tree (`noodles.md` §5.1).
      let published = uri;
      let assetKey = assetId;
      if (!isAbsolute(uri)) {
        const routeId = assetId ?? routeIdFor(uri);
        // Recorded for the **parent**, which serves the bytes from the workspace root: inside a
        // bubble the agent's own cwd is its home, so the home is what makes the two agree.
        recordAssetFile(id, routeId, { path: bubbleAssetPath(uri), ...(kind ? { kind } : {}) }, options);
        published = `/asset/${id}/${routeId}`;
        assetKey = routeId;
      }

      const asset = appendAsset(id, {
        uri: published,
        ...(kind ? { kind } : {}),
        ...(typeof args.label === 'string' && args.label.trim() ? { label: args.label.trim() } : {}),
        ...(assetKey ? { id: assetKey } : {}),
      }, options);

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
