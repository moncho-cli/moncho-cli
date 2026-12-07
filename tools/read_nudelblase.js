import { defineTool } from '../utils/tool-schema.js';
import { getSession } from '../utils/host.js';
import { readBoard } from '../utils/nudelblase-store.js';

/**
 * Read the **board** the agent is serving (`docs/protocol/nudelblase-assets`).
 *
 * This tool exists because of one concrete failure. A board was asked:
 *
 *     user:  "what assets are in the nudelblase?"
 *     agent: run_bash  ls -la
 *            run_bash  find . -iname "*asset*"
 *
 * The agent went looking in the project folder, because the project folder was the only thing
 * it had ever been told about. The board's assets are not there — they hang off the bubble,
 * and the bubble is written to disk by the endpoint that received it
 * (`utils/nudelblase-store.js#writeBoard`).
 *
 * So the answer to "what is in the board" is a tool call, not a search. It is deterministic:
 * the same board yields the same answer, and the agent never has to guess where to look.
 */

/** The failure codes this tool can explain, with the line that lets the model fix it. */
const GUIDANCE = Object.freeze({
  NO_SESSION: 'This process is not serving a board. Use read_file to inspect the project instead.',
  NO_BOARD: 'No board has been received yet. The holder sends one with the first poll.',
});

const { definition, execute } = defineTool({
  name: 'read_nudelblase',
  description: 'Read the nudelblase (board) this agent is serving: its assets, its requests and its state. '
    + 'Use this to answer anything about "the nudelblase", "the board" or "the bubble" — its assets are NOT in the '
    + 'project folder, so never search the working tree for them. Answers the board as the holder last sent it.',
  parameters: {
    properties: {},
    required: [],
  },
  async execute() {
    const session = getSession();
    const id = session?.id;
    if (!id) {
      return JSON.stringify({
        status: 'error',
        code: 'NO_SESSION',
        message: 'read_nudelblase failed: this process is not serving a board.',
        guidance: GUIDANCE.NO_SESSION,
      });
    }

    const dir = typeof session.dir === 'string' && session.dir ? session.dir : undefined;
    const board = readBoard(id, dir ? { dir } : {});
    if (!board) {
      return JSON.stringify({
        status: 'error',
        code: 'NO_BOARD',
        message: `read_nudelblase failed: no board is stored for ${id}.`,
        guidance: GUIDANCE.NO_BOARD,
        id,
      });
    }

    return JSON.stringify({
      status: 'success',
      id: board.id ?? id,
      assets: board.assets,
      requests: board.requests,
      state: board.state,
      receivedAt: board.at,
      message: board.assets.length
        ? `The board holds ${board.assets.length} asset(s).`
        : 'The board holds no assets.',
    });
  },
});

export { definition, execute };
