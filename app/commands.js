import { listSessions, loadSession, describeSession, migrateStoredSession, sessionChunks, sessionStamps, sessionItems, sessionUsage, sessionModeState, sessionSkin, sessionTaskContent, sessionPlanContent, sessionTitle, sessionDir } from '../utils/session-store.js';
import { hasBoard } from '../utils/nudelblase-store.js';
import { readConversationLog, readConversationLogMeta } from '../utils/conversation-log-store.js';
import { recoverInterruptedFanOut } from './session-open.js';
import { runningVersion, sessionVerdict, sessionVersionRefusal } from '../utils/session-version.js';
import { isLive } from '../utils/session-live.js';
import { formatUsageRows, normalizeModelUsage } from '../utils/usage-stats.js';
import { workCommand } from './work-command.js';
import { compactCommand } from './compact-command.js';
import { skinsCommand } from './skins-command.js';
import { newCommand } from './new-command.js';
import { upgradeCommand } from './upgrade-command.js';
import { taskCommand } from './task-command.js';
import { refCommand } from './ref-command.js';
import { undoCommand } from './undo-command.js';

/**
 * Slash commands: the iterable registry behind `/sessions` (task.md item 4).
 *
 * A command is a small object — `{ name, description, aliases, run(ctx) }` — kept
 * in a `Map`, so adding a command later is one `register()` call and nothing else
 * in the host loop changes. `parseCommand()` recognises `/<name> <rest>` input and
 * leaves anything else alone, so ordinary prompts (and a bare `/`) fall through to
 * the model untouched.
 *
 * `run(ctx)` receives a context object supplied by the host: `{ arg, choose,
 * manager, dir }`. Commands return a plain object describing what happened
 * (`{ ok, code, lines?, message?, ... }`), which the host formats and prints —
 * commands never print directly, so both front ends behave the same way.
 */

export function createCommandRegistry() {
  const commands = new Map();

  const registry = {
    register(command) {
      if (!command || typeof command.name !== 'string' || !command.name) {
        throw new TypeError('a command needs a name');
      }
      if (typeof command.run !== 'function') {
        throw new TypeError(`command /${command.name} needs a run() function`);
      }
      const names = [command.name, ...(command.aliases || [])];
      for (const name of names) commands.set(name.toLowerCase(), command);
      return command;
    },
    get(name) {
      return commands.get(String(name ?? '').toLowerCase()) || null;
    },
    has(name) {
      return registry.get(name) !== null;
    },
    /** Every registered command once, sorted by name (for /help). */
    list() {
      const unique = new Set(commands.values());
      return [...unique].sort((a, b) => a.name.localeCompare(b.name));
    },
    /** The `/help` text, derived from the registry itself. */
    helpLines() {
      return registry.list().map((command) => `/${command.name} — ${command.description}`);
    },
  };

  return registry;
}

/**
 * Parse `/name rest of the line`. Returns null for anything that is not a command
 * invocation (so the host keeps it as a prompt).
 *
 * **A command is one line, and a line break means the input is a prompt.** This is the
 * deterministic half of "slash commands should never be interpreted from a paste block":
 * a pasted block is collapsed to a token in the box and expanded back to its bytes at
 * submission (`app/prompt-input.js#submit`), so by the time this function sees the text the
 * paste is raw again — and a block whose first byte is `/` (a path, a diff, a snippet of
 * another conversation) would otherwise be read as a command, however many lines it holds.
 *
 * The rule is not a heuristic. The input box is single-line and neo-blessed's textarea
 * strips every `\n` from its own value while reading a `\r` as Enter, and the line CLI's
 * readline hands over one line per question — so a line break in a submission can only
 * have come from a paste, which by construction always carries one
 * (`app/paste-tags.js#isPasteChunk`: a break *and* something besides it).
 */
export function parseCommand(input) {
  const text = String(input ?? '');
  // A multi-line submission is a paste, never a command (see above).
  if (/[\r\n]/.test(text)) return null;
  const match = text.match(/^\s*\/([A-Za-z][\w-]*)(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  return { name: match[1].toLowerCase(), arg: (match[2] || '').trim() };
}

/** The built-in commands, registered into a fresh registry. */
export function createDefaultCommands() {
  const registry = createCommandRegistry();
  registry.register(workCommand());
  registry.register(newCommand());
  registry.register(taskCommand());
  registry.register(refCommand());
  registry.register(sessionsCommand());
  registry.register(upgradeCommand());
  registry.register(usageCommand());
  registry.register(compactCommand());
  registry.register(skinsCommand());
  registry.register(undoCommand());
  registry.register(helpCommand(registry));
  return registry;
}

/**
 * `/usage` — what each model consumed in this session.
 *
 * The status bar shows how full the context window is *right now*; this answers
 * the other question, "how many tokens did each model use", from the accounting
 * table the loop keeps (`utils/usage-stats.js`) and the session file stores.
 */
export function usageCommand() {
  return {
    name: 'usage',
    description: 'token usage per model in this session',
    // Read-only: it formats the live accounting table, so a mid-turn answer is honest.
    busy: 'parallel',
    run(ctx = {}) {
      const table = normalizeModelUsage(
        ctx.usage
        || (typeof ctx.manager?.usageTable === 'function' ? ctx.manager.usageTable() : {}),
      );
      return { ok: true, code: 'USAGE', lines: formatUsageRows(table), usage: table };
    },
  };
}

/** `/help` — list what is available, from the registry itself. */
export function helpCommand(registry) {
  return {
    name: 'help',
    description: 'list the available commands',
    // Read-only: it renders the registry and touches no session state, so it is safe
    // to answer while a turn is in flight (app/busy-command.js).
    busy: 'parallel',
    run: () => ({ ok: true, code: 'HELP', lines: registry.helpLines() }),
  };
}

/** `/sessions` — list the stored conversations and pick one up again. */
export function sessionsCommand() {
  return {
    name: 'sessions',
    description: 'list stored conversations and continue one',
    aliases: ['resume'],
    async run(ctx = {}) {
        const { arg = '', dir = undefined, liveDir = undefined, choose, manager, version = runningVersion(), options = {}, paintRow = null } = ctx;
        const summaries = listSessions({ dir });

      if (summaries.length === 0) {
        return { ok: true, code: 'NO_SESSIONS', message: 'No stored sessions yet.' };
      }

      // `/sessions <id>` resumes directly; a bare `/sessions` opens the picker.
      let picked = null;
      if (arg) {
        const wanted = summaries.find((entry) => entry.id === arg || entry.id.startsWith(arg));
        if (!wanted) {
          return { ok: false, code: 'UNKNOWN_SESSION', message: `No stored session matches ${arg}.`, sessions: summaries };
        }
        picked = wanted;
      } else if (typeof choose === 'function') {
        // The picker's rows are painted where the front end can paint (`app/session-row.js`):
        // a screen draws the title and the date in their own colours and marks a conversation
        // a board drove, while a front end without the painter gets the plain rows.
        const labels = summaries.map((entry) => (typeof paintRow === 'function'
          ? paintRow(entry, { version, dir, options })
          : describeSession(entry, version, options)));
        const index = await choose(labels, { title: 'Sessions' });
        if (index == null) return { ok: true, code: 'CANCELLED' };
        picked = summaries[Number(index)];
      } else {
        const lines = summaries.map((entry) => describeSession(entry, version, { ...options, board: hasBoard(entry.id, { dir }) }));
        return { ok: true, code: 'LISTED', lines, sessions: summaries };
      }

      if (!picked || picked.error) {
        return { ok: false, code: 'UNREADABLE', message: `Session ${picked?.id} cannot be read (${picked?.error}).` };
      }

      // A session another process is holding cannot be claimed (`docs/runtime/session-live`).
      // This is the rule that makes parallel sessions safe: the registry is what turns "two
      // monchos, each in its own worktree" into "two monchos, each in its own conversation",
      // because the alternative is two processes saving over each other's turns. The refusal
      // names the holder so the user knows which one to go back to.
      if (isLive(picked.id, { dir: liveDir })) {
        return {
          ok: false,
          code: 'SESSION_LIVE',
          message: `Session ${picked.id} is open in another running session.`,
          sessions: summaries,
        };
      }

      // The version gate (`docs/runtime/session-version`, `docs/runtime/session-compat`).
      // It runs *before* the record is loaded and before the context window is replaced, so
      // a refused session leaves the conversation you are in exactly as it was, and the
      // chunks are never handed over.
      const verdict = sessionVerdict(picked, version, options);
      if (verdict.verdict === 'refuse') {
        return {
          ok: false,
          code: 'VERSION_LOCKED',
          message: sessionVersionRefusal(picked, version, options),
          sessions: summaries,
          monchoVersion: picked.monchoVersion ?? null,
        };
      }

      // A `migrate` verdict opens only *after* the bytes are carried forward: the migration
      // rewrites the record and re-stamps the pin, so this build now owns the session. A
      // migration that fails writes nothing, and the session is refused exactly as it would
      // have been — the refusal is the fallback, never a half-migrated record.
      if (verdict.verdict === 'migrate') {
        try {
          const done = migrateStoredSession(picked.id, { dir, version, options });
          if (!done.migrated) {
            return {
              ok: false,
              code: 'VERSION_LOCKED',
              message: sessionVersionRefusal(picked, version, options),
              sessions: summaries,
              monchoVersion: picked.monchoVersion ?? null,
            };
          }
        } catch (error) {
          return {
            ok: false,
            code: error.code || 'MIGRATION_FAILED',
            message: `Session ${picked.id} could not be migrated: ${error.message}`,
            sessions: summaries,
          };
        }
      }

      const session = loadSession(picked.id, { dir });
      const chunks = sessionChunks(session);
      const stamps = sessionStamps(session);
      // The `task.md` item each chunk was attributed to when it entered the window
      // (utils/item-collapse.js, docs/context/item-collapse). Read back with the chunks
      // because it is index-aligned with them: without it a resumed conversation arrives with
      // nothing attributed and can never collapse a solved section again.
      const items = sessionItems(session);
      // The uncompacted history, when the session kept one: `null` for a session written
      // before the log existed, in which case the live window is the best record there is
      // (docs/runtime/conversation-log). Loading it here is what makes a resumed session
      // keep the *whole* conversation in its log instead of restarting from the compacted
      // window.
      const journal = readConversationLog(session.id, { dir });
      // The provenance the log kept beside the journal — the build that wrote each chunk
      // and what it weighed (utils/chunk-meta.js, docs/runtime/chunk-provenance). Read
      // with the journal because that is the list it is aligned with.
      const journalMeta = readConversationLogMeta(session.id, { dir });
      if (!manager || typeof manager.contextWindow?.replace !== 'function') {
        return { ok: false, code: 'NO_WINDOW', message: 'This front end cannot load a session.' };
      }
      manager.contextWindow.replace(chunks, { journal, stamps, items, meta: journalMeta });
      // A fan-out the previous run never finished left the stored history with an assistant
      // chunk whose `investigate` calls have no results, which a provider refuses with a 400
      // forever (`app/subagent-recovery.js`). Closing the gap on the restored window is what
      // makes the resumed conversation usable again — and what makes the captures the children
      // wrote reachable through it.
      const recovered = recoverInterruptedFanOut(manager, { id: session.id, folder: sessionDir(session.id, { dir }) });
      // The view the host reloads must be the *repaired* window, never the stored chunks: the
      // recovered results are the chunks that close the dangling calls, so a transcript built
      // from the stored list would show the very gap the repair just closed.
      const viewChunks = recovered.repaired ? manager.contextWindow.chunks : chunks;
      // The session file is the accounting record of the conversation, so its
      // per-model table becomes the live one: resuming continues the counts
      // instead of starting them again at zero.
      const usage = sessionUsage(session);
      if (typeof manager.usage?.replace === 'function') manager.usage.replace(usage);
      return {
        ok: true,
        code: 'RESUMED',
        id: session.id,
        chunks: viewChunks.length,
        usage,
        // The host reloads the conversation view from these and keeps saving into
        // this same file, so resuming continues the conversation instead of
        // starting a parallel one (docs/interface/session-replay).
        // A resumed `work:on` session opens locked; a file written before the mode
        // existed carries `null` and leaves the session in the state it opened with
        // (docs/interface/modes).
          resumed: { id: session.id, createdAt: session.createdAt, model: session.model, chunks: viewChunks, stamps, title: sessionTitle(session) },
        resumedMode: sessionModeState(session),
        // The look the conversation was held in (`docs/interface/skins`): the loop
        // restores it so a resumed session opens in the colours it was written in.
        resumedSkin: sessionSkin(session),
        taskContent: sessionTaskContent(session),
        planContent: sessionPlanContent(session),
        message: `Resumed ${session.id} (${chunks.length} chunk(s)).`,
      };
    },
  };
}

/**
 * Run a parsed command against the registry.
 * @returns {Promise<object|null>} the command result, or null when unknown.
 */
export async function runCommand(registry, name, ctx = {}) {
  const command = registry.get(name);
  if (!command) return null;
  return command.run(ctx);
}