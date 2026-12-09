import { loadTools } from './utils/tool-loader.js';
import { ConversationManager } from './app/conversation-manager.js';
import { createCLI } from './app/cli.js';
import { createTui } from './app/tui.js';
import { AbortManager } from './app/abort-manager.js';
import { createSessionSave } from './app/session-save.js';
import { createDefaultCommands } from './app/commands.js';
import { listStoredSessions } from './app/session-recorder.js';
import { sessionsCommand } from './app/commands.js';
import { canOpenSession, runningVersion } from './utils/session-version.js';
import { markLive, clearLive, activeSessions } from './utils/session-live.js';
import { createSkinSubchat } from './app/skin-subchat.js';
import { createSkinProposer } from './app/skin-prompt.js';
import { applyProjectSkin, currentSkin } from './app/skin-host.js';
import { callOllama } from './api/ollama.js';
import { estimateMessagesTokens } from './utils/tokens.js';
import { createSessionMode } from './app/session-mode.js';
import { toolsForMode, gateForMode, NUDELBLASE_TOOLS } from './app/mode-policy.js';
import { createModeController } from './app/mode-controller.js';
import { createNoticeSink } from './app/notice-sink.js';
import { createToolEcho } from './app/tool-echo.js';
import { formatUserEcho } from './app/tui-render.js';
import { runSessionLoop, handleCommand } from './app/session-loop.js';
import { createWorkDrive } from './app/work-drive.js';
import { createDesignReview } from './app/design-review.js';
import { createBusyCommandRunner } from './app/busy-command.js';
import { createTitleMaker } from './app/title-maker.js';
import { createTitleHost } from './app/title-host.js';
import { createSubAgentService } from './app/subagent-service.js';
import { createSubAgentBar } from './app/subagent-bar.js';
import { createSubAgentBlocks } from './app/subagent-block.js';
import { TRANSCRIPT_BOTTOM } from './app/tui-layout.js';
import { takeQueuedPrompt } from './app/message-queue.js';
import { registerSession, registerTrackingNotifier, registerCollapseNotifier, registerLogger, registerSubAgentService } from './utils/host.js';
import { createLogger, logEvent } from './utils/logger.js';
import { createTrackingAnnouncer } from './app/tracking-block.js';
import { registerNudelblaseBrief } from './utils/nudelblase-brief.js';
import { readBoard } from './utils/nudelblase-store.js';
import { writeActivity } from './utils/nudelblase-activity.js';
import { createCollapseNotifier } from './app/collapse-notice.js';
import {
  CONTEXT_MAX_LENGTH_OVERRIDE, BASE_URL, API_KEY, MODEL, describeModel,
  APPROACH_MAX_REFUSALS, APPROACH_GRACE_ROUNDS, EMPTY_REPLY_MAX,
  NUDELBLASE_PORT, NUDELBLASE_TOKEN, NUDELBLASE_HOST,
} from './config/constants.js';
import { createNudelblaseHost } from './app/nudelblase-host.js';
import { openStoredSession, restoreIntoWindow, recoverInterruptedFanOut } from './app/session-open.js';
import { ensureTrackingFiles } from './utils/tracking-store.js';
import { resolveContextSize, formatContextLimit } from './utils/context-size.js';
import { describeCompactionSplit } from './utils/compaction.js';
import { readFileSync } from 'node:fs';
import { parseRunFlags, isHeadless, turnBudget, createPromptSource, STDIN_PATH } from './utils/run-flags.js';
import { readStdinPrompt } from './utils/stdin-prompt.js';

/**
 * Startup wiring.
 *
 * This module only *builds* the session — front end, tools, manager, recorder,
 * commands — and then hands the built pieces to `app/session-loop.js`, which owns
 * the one loop in the program. Keeping the wiring and the loop apart is what lets
 * the loop be tested without a terminal or a provider, and what keeps this file
 * under the line budget as the session surface grows (see
 * `docs/runtime/startup-wiring`).
 */

// The operational log (utils/logger.js, docs/runtime/logging) is built once, at
// module scope, and registered in the host registry before the session is wired: a
// startup failure then lands in the log too, which is exactly the failure an
// operator has no other record of. The deep modules (api/ollama.js,
// app/turn-runner.js, app/tool-batch.js) record what the harness *did* through
// `logEvent()`, so they never hold a logger they have no other use for.
// `LOG_LEVEL`, `LOG_FILE`, `LOG_MAX_BYTES` and `LOG_MAX_FILES` come from the
// environment; with no logger registered `logEvent()` is a silent no-op, which is
// what keeps the test suites free of side effects.
const logger = registerLogger(createLogger());

let activeTui = null;

async function main() {
  // The run flags (`--exec`, `--prompt`, `--turns`, `--mode`; docs/runtime/run-flags) are
  // parsed once
  // here, because this is the process that owns its own argv — a runner passes a command
  // line into the container, not a parsed configuration. A malformed flag is fatal on
  // purpose: each one is a silently wrong run rather than a cosmetic problem, and a run
  // that ignored `--turn 5` would report a number obtained under a budget nobody chose.
  // `process.exitCode` is set rather than `process.exit()` so the record of the startup
  // failure is flushed first.
  const flags = parseRunFlags(process.argv.slice(2));
  if (flags.errors.length) {
    for (const message of flags.errors) console.error(`moncho: ${message}`);
    console.error("moncho: run 'moncho help' for the arguments this build accepts");
    process.exitCode = 2;
    return;
  }
  const headless = isHeadless(flags);
  const maxTurns = turnBudget(flags);
  // `--exec -` reads the pipe **before** the session is wired, so a bad stdin is reported
  // beside the other argument errors and the process is never left waiting on a stream in
  // the middle of a turn. A terminal is refused rather than read: it would never end.
  let pipedPrompt = null;
  if (flags.exec === STDIN_PATH) {
    try {
      pipedPrompt = await readStdinPrompt();
    } catch (error) {
      console.error(`moncho: --exec ${STDIN_PATH}: ${error.message}`);
      process.exitCode = 2;
      return;
    }
  }

  // The prompt source is built here rather than deep in the loop: the flags name where the
  // task lives — a file, stdin (`--exec -`) or the argument itself (`--prompt`) — and the
  // loop only ever sees a source of prompts. The pipe's bytes are already in hand, so the
  // source stays synchronous, which is what `askForPrompt()` needs to tell a real prompt
  // from a spent one.
  const exec = createPromptSource({
    exec: flags.exec,
    prompt: flags.prompt,
    readFile: (path) => readFileSync(path, 'utf8'),
    readStdin: () => pipedPrompt,
  });

  // The provider/model label is read from the environment (OPENAI_BASE_URL /
  // OPENAI_MODEL) once at startup and shown in the TUI model row.
  const { label } = describeModel();
  const contextSize = await resolveContextSize({
    configured: CONTEXT_MAX_LENGTH_OVERRIDE,
    baseUrl: BASE_URL,
    model: MODEL,
    apiKey: API_KEY,
  });

  // A pty gives us the full TUI; a detached run (`./start.sh start`) has no TTY,
  // so createTui() returns null and we keep the line-based chat.
  // The interrupt hook is late-bound: the TUI is built before the AbortManager
  // exists, and Escape / Ctrl+C are forwarded to it once it is created below.
  let abortManager = null;
  // The session's intent mode (app/session-mode.js) is the one piece of state that
  // decides what may touch a file, so the TUI paints it and Tab walks it. Both hooks
  // are late-bound: the key only reports a direction, and app/mode-controller.js turns
  // that into a cycle() plus a routed refusal, which needs the notice sink built below.
  // `--mode` sets the mode the session opens in; an unrecognised name resolves the way an
  // unrecognised name always does, rather than becoming a new failure mode here.
  const sessionMode = createSessionMode({ mode: flags.mode ?? undefined });
  let modeController = null;
  // Slash commands: an iterable registry, so adding a command later needs no change in
  // the loop. Anything that is not `/<name>` stays a prompt. Built **before** the screen
  // because the input box's completion popup reads it live on every keystroke
  // (app/slash-menu.js), and handed over as a function rather than a list so the popup
  // can never hold commands that were registered later.
  const commands = createDefaultCommands();

  // The project's skin (`docs/interface/skins`), applied before the screen is built so
  // the first frame already wears it, plus the bootstrap mark that lets a resumed session
  // restore its own look afterwards (app/skin-host.js).
  const activeSkin = applyProjectSkin();
  const tui = createTui({
    modelLabel: label,
    mode: sessionMode,
    onInterrupt: () => abortManager?.interrupt(),
    onCycleMode: (options) => modeController?.cycle(options),
    commands: () => commands.list(),
  });
  activeTui = tui;
  const cli = tui || createCLI();
  const log = tui ? (...args) => tui.log(...args) : (...args) => console.log(...args);

  logger.info('startup', `moncho ${label} starting; log threshold ${logger.level}`, {
    file: logger.file,
    maxBytes: logger.maxBytes,
    maxFiles: logger.maxFiles,
  });

  // Transient notices (`app/notice-sink.js`): a retried provider failure is *news*, not
  // history, so it floats over the transcript and hides itself after a few minutes
  // instead of leaving a stale error line in the record. The same object keeps the retry
  // handle so a turn that finally succeeds can take it down at once.
  const { notify, dismissRetry } = createNoticeSink({ tui, log });

  // The refusal route for `Tab` (app/mode-controller.js): the sink above is the only
  // thing left to plug in, so the cycle hook the TUI was built with can be armed now.
  // A refused cycle is *news* — it goes to the notice bar (or one plain line) and
  // never to the transcript, exactly like a recovered provider failure.
  modeController = createModeController({
    mode: sessionMode,
    notify: (kind, text) => notify(kind, text),
  });
  log("Initializing tools...");

  // Tool results are echoed to the screen (with the call's intent) and also returned to
  // the model (`app/tool-echo.js`): a collapsible block in the TUI, plain lines in the CLI.
  const onToolResult = createToolEcho({ tui, log, width: () => process.stdout.columns || 0 });

  const { tools, toolFunctions } = await loadTools(onToolResult);
  log(`Loaded ${tools.length} tools:`, tools.map(t => t.function.name).join(', '));

  // When the TUI owns stdin (blessed reads it directly) the AbortManager must
  // not install its own keypress listener, otherwise every keystroke is
  // delivered twice. The TUI forwards Esc/Ctrl+C to us instead.
  abortManager = new AbortManager(cli.rl, {
    captureKeys: !tui,
    confirmMode: tui ? 'keys' : 'prompt',
    onExit: () => cli.exit(),
    log,
  });

  // Half 1 of the mode policy (app/mode-policy.js): the provider is only offered the
  // tools the mode allows, so a read-only session is never *invited* to write.
  // Half 1 of the mode policy (app/mode-policy.js): the provider is only offered the
  // tools the mode allows, so a read-only session is never *invited* to write.
  //
  // A **bubble** (`app/bubble-runner.js` sets the flag) is additionally offered the two
  // board tools (`app/mode-policy.js#NUDELBLASE_TOOLS`): a terminal session has no board,
  // and a tool that could only answer `NO_SESSION` costs tokens to send for nothing.
  const isBubble = Boolean(String(process.env.MONCHO_NUDELBLASE_BUBBLE ?? '').trim());
  const bubbleTools = tools.filter((tool) => NUDELBLASE_TOOLS.includes(tool?.function?.name));
  const getTools = () => {
    const offered = toolsForMode(sessionMode.mode, tools);
    return isBubble ? [...offered, ...bubbleTools] : offered;
  };
  const getAbortSignal = () => abortManager.signal;
  // The mid-turn session autosave (app/session-autosave.js), late-bound like the other
  // hooks because it writes *through* `saveSession`, which snapshots the manager: a
  // chunk change can only happen once both exist.
  let autosave = null;
  const manager = new ConversationManager(toolFunctions, getTools, getAbortSignal, {
    log,
    // The model label is the key the per-model usage table is kept under.
    model: label,
    maxTokens: contextSize.maxTokens,
    configuredTokens: contextSize.configuredTokens,
    realTokens: contextSize.realTokens,
    contextSizeSource: contextSize.source,
    // The user's own message is echoed into the conversation view too, so the
    // transcript reads as a dialogue; the chunk the model receives is untouched
    // (app/tui-render.js#formatUserEcho is display only).
    onUserMessage: (text) => log(formatUserEcho(text)),
    // The same echo on the prose route, which the TUI bands (docs/interface/prose-bands).
    onProse: tui ? (role, text) => tui.logProse(role, text) : null,
    // Recovered failures go to the overlay, never to the transcript.
    onNotice: (kind, text, options) => notify(kind, text, options),
    // What the agent is doing right now, for a board watching it (`utils/nudelblase-activity`).
    // Only a bubble has a board to tell, so a terminal session passes nothing and reports
    // nothing — the same seam, wired only where there is somebody to read it.
    onActivity: isBubble ? (activity) => writeActivity(sessions.id, activity) : null,
    // A message queued *while a turn is in flight* is injected mid-turn by the turn loop
    // (app/turn-runner.js, task-backlog item 48) instead of waiting for the turn to end,
    // so a user can steer the work as it runs. The drain rule is the queue's own
    // (app/message-queue.js#takeQueuedPrompt), so the batch order and the verbatim text
    // match the between-turns drain; the line CLI has no queue bar, so nothing is wired
    // and the injection is a no-op there.
    injectedPrompt: tui ? () => takeQueuedPrompt({
      drainAll: typeof tui.drainAll === 'function' ? () => tui.drainAll() : null,
      dequeue: typeof tui.dequeue === 'function' ? () => tui.dequeue() : null,
    }) : null,
    // Half 2 of the mode policy: every call still passes the pre-dispatch gate
    // (app/tool-guard.js), so a call named from an older prompt is refused instead of
    // touching anything. The mode is read live, so a Tab mid-turn bites at once.
    toolGate: gateForMode({ getMode: () => ({ mode: sessionMode.mode, work: sessionMode.work }) }),
    // The approach rule (docs/agent/approach-gate): the stated approach seeds the turn —
    // one short statement of intent, then as much work as the task needs. The rule is
    // forgiving as well as deterministic: a seedless batch of readers runs, and once
    // `APPROACH_GRACE_ROUNDS` of them have passed the host asks for the intent with a
    // deterministic prompt instead of refusing. The refusal is kept for the case it was
    // built for — a seedless batch that would mutate something — and the bound is what
    // keeps a model that will not speak from deadlocking the turn: after this many
    // refusals the batch runs and the skip is announced. Both come from the environment.
    approachMaxRefusals: APPROACH_MAX_REFUSALS,
    approachGraceRounds: APPROACH_GRACE_ROUNDS,
    // The empty-reply rule (docs/agent/empty-reply): an answer with no text and no tool call
    // answers nothing, so it must not end the turn silently. The bound is what keeps a model
    // that will not answer from looping forever — after this many re-asks the blank answer is
    // accepted — and it comes from `EMPTY_REPLY_MAX`.
    emptyReplyMaxReasks: EMPTY_REPLY_MAX,
    // The record follows the conversation, not the turn (app/session-autosave.js):
    // the first chunk of a turn writes it at once, and a burst of chunks in one tick
    // is coalesced into the next write instead of one write per chunk.
    onChunksChange: (reason) => autosave?.touch(reason),
    onContextChange: (stats) => {
      tui?.setTokens(stats.usage);
      tui?.notifyCompaction(stats);
    },
  });

  // The working-time row (app/work-row.js) is painted from the clock, not from the
  // window: the clock emits once a second while a span is open, so the counter
  // climbs while the model is thinking instead of jumping when the call lands. It
  // is host state and never a chunk, so nothing here reaches the provider
  // (docs/context/working-time).
  const paintWork = () => tui?.setWork(manager.workingTotals());
  manager.working.subscribe(paintWork);
  paintWork();

  // The conversation is recorded in agent/sessions/<id>/context.json — the record
  // inside the conversation's own folder: every chunk of the live window, verbatim,
  // so it can be picked up later (`/sessions`, docs/runtime/session-store).
  // `stateOf` and `skinOf` are read on every save, so the intent mode, the `work:on`
  // lock and the look travel with the conversation and a resumed session opens in the
  // state and colours it was left in (docs/interface/modes, docs/interface/skins).
  const record = createSessionSave({
    manager,
    model: label,
    stateOf: () => sessionMode.toJSON(),
    skinOf: () => currentSkin(),
    // `--session <id>` names the conversation this run belongs to (`docs/runtime/run-flags`).
    // Without it the recorder mints a timestamped id, which is right for a person at a
    // keyboard and wrong for a caller that already knows which conversation it means.
    id: flags.session ?? null,
    logger,
    log,
  });
  const sessions = record.sessions;
  const saveSession = record.saveSession;
  autosave = record.autosave;

  // Opening a **named** session is not the same as naming it. The recorder now points at the
  // id, but its window is still empty, so the first save would write that empty window over
  // the stored conversation — the file would keep the name and lose the history. Loading the
  // record and putting it in the window is what makes `--session <id>` continue a
  // conversation instead of truncating it (`app/session-open.js`).
  if (flags.session) {
    const opened = openStoredSession(flags.session);
    if (opened) {
      restoreIntoWindow(manager, opened);
      // A fan-out the previous run never finished leaves the stored history holding an
      // assistant chunk whose `investigate` calls have no results, which a provider refuses
      // with a 400 forever — and which would make the captures the children wrote unreachable
      // through the very session that needs them. Closing the gap on the restored window is
      // what makes the resume work (`app/subagent-recovery.js`).
      const recovered = recoverInterruptedFanOut(manager, opened);
      if (recovered.repaired) {
        log(`[Session] Closed ${recovered.calls.length} interrupted sub-agent call(s) (${recovered.recovered} with a capture).`);
      }
      // The identity's own facts travel with it: the start date, the model that answered and
      // the title the conversation was written with, so the record keeps saying when the
      // conversation started rather than when it was reopened.
      sessions.adopt(opened.id, {
        createdAt: opened.createdAt,
        model: opened.model,
        title: opened.title ?? undefined,
      });
      sessionMode.restore(opened.mode);
      log(`[Session] Continuing ${opened.id} (${opened.chunks.length} chunks).`);
    } else {
      // Not on disk yet: the ordinary first turn of a new conversation under a chosen id.
      log(`[Session] Starting ${flags.session}.`);
    }
  }

  // The nudelblase endpoint (app/nudelblase-host.js, docs/protocol/nudelblase-endpoint):
  // moncho as a protocol **agent**. It is built over the session recorder, the front end and
  // the abort manager, and it never touches the model path — it reads the stored session and
  // hands a remote prompt to the front end through the same seam a typed one takes. Listening
  // is opt-in (`MONCHO_NUDELBLASE_PORT`), so a session that never asked for an endpoint never
  // opens a socket.
  const nudelblase = createNudelblaseHost({
    sessions,
    tui,
    abortManager,
    token: NUDELBLASE_TOKEN,
    port: NUDELBLASE_PORT,
    host: NUDELBLASE_HOST,
    log,
  });
  nudelblase.listen();

  // The sub-agent service (app/subagent-service.js, docs/context/subagents): the seam
  // `tools/investigate.js` reaches through the registry. It is built over the parent's own
  // provider call, its read-only tool map and its abort signal, and it owns the two things a
  // spawn needs that outlive one call — the pool that bounds how many children run at once,
  // and the pinned blocks that show a running child in the conversation without any of its
  // working entering the parent's context. With no TUI the pinned bar is absent and the
  // service still runs; the tool answers NO_SUBAGENT_SERVICE only when nothing is
  // registered at all, which is the honest answer for a front end with no provider.
  const subAgentBar = tui
    ? createSubAgentBar({
      screen: tui.screen,
      // The pin floats just above the conversation's own bottom edge, which the queue bar
      // moves up while messages are pending (docs/interface/message-queue).
      bottomOf: () => TRANSCRIPT_BOTTOM + (tui.queuedCount ? tui.queueHeight : 0),
      refresh: tui.refresh,
    })
    : null;
  registerSubAgentService(createSubAgentService({
callModel: (messages, tools, signal, callOptions) => {
        // A child call is a provider call like any other, so it is metered — against the
        // session's own table and charged to the `subagent` kind, because it touches no
        // chunk of the main window. Until this seam it reached no meter at all: the child
        // path goes straight to the provider, bypassing `ConversationManager#callModel`,
        // so `/usage` could not see what a fan-out cost.
        const promptTokens = estimateMessagesTokens(messages);
        const charge = (response) => {
          try {
            manager.recordUsage(response, promptTokens, 'subagent');
          } catch {
            // Accounting is presentation-adjacent: a meter that throws must never cost
            // the child its answer.
          }
        };
        let call = null;
        try {
          call = callOllama(messages, tools, false, signal, { ...callOptions, systemPrompt: false });
          return call;
        } finally {
          // Counted whatever the answer was: a call that failed still cost the provider,
          // and the prompt it sent is the estimate when no counters come back.
          Promise.resolve(call).then(charge, () => charge(null));
        }
      },
    toolFunctions,
    getTools,
    getSignal: getAbortSignal,
    blocks: tui ? createSubAgentBlocks({ paint: (view) => subAgentBar?.paint(view) }) : null,
    log,
  }));

  // Register the session, then give its folder the two tracking files it owns
  // (agent/sessions/<id>/task.md and implementation_plan.md, docs/agent/task-tracking).
  // A fresh session inherits a root `task.md` when there is one, so an operator with a
  // checklist in the tree keeps working; the bytes written are canonical.
  registerSession(sessions);
  ensureTrackingFiles();

  // A **bubble** is handed the board its parent received, so the agent knows what it is
  // working on instead of going to look in the project folder (`utils/nudelblase-store.js`,
  // `docs/protocol/nudelblase-assets`). The file is read here, in the child, because the
  // parent that wrote it is a different process.
  if (isBubble) {
    try {
      registerNudelblaseBrief(readBoard(sessions.id));
    } catch (error) {
      log(`[Nudelblase] could not read the board for ${sessions.id}: ${error?.message ?? error}`);
    }
  }    // `--continue`: reopen the newest session of *this* era instead of starting a new one
    // (`docs/runtime/session-version`, `docs/runtime/session-compat`). The runner only says
    // it was asked for; the choice is made here because this is the process that can read
    // `agent/sessions/` and judge each pin. The verdict is the era rule, so a session the
    // releases did not break compatibility under is continued rather than skipped — a release
    // that merely moved the number no longer costs the user their history. What is skipped is
    // a session this build may not open at all; an older conversation behind a break nobody
    // can cross is reached through `/sessions`, which migrates it or names the way in.
  if (process.env.MONCHO_CONTINUE === '1') {
    // `--continue` means "open the newest session", which is only a well-defined request
    // while nothing else is running: with a session already open, "the newest" may well be
    // the one that is live, and opening it would put two processes on one conversation, each
    // saving over the other's turns (`docs/runtime/session-live`). So it refuses and names
    // what is running — the way in is `/sessions <id>`, which is a *named* choice and is
    // itself refused for a session that is live.
    const running = activeSessions();
    if (running.length > 0) {
      log(`[Session] --continue is not available while ${running.length} session(s) are running:`);
      for (const entry of running) log(`  ${entry.id} (pid ${entry.pid})`);
      log('  Open a specific one instead: /sessions <id>, or start a parallel session with `moncho-cli session <name>`.');
    } else {
      const resumable = listStoredSessions().find((entry) => canOpenSession(entry, runningVersion()));
      if (!resumable) {
        log('[Session] --continue found no session for this version; starting a new one.');
      } else {
        const result = await sessionsCommand().run({
          arg: resumable.id,
          manager,
          sessions,
          log,
          version: runningVersion(),
        });
        if (result.ok && result.code === 'RESUMED') {
            sessions.adopt(resumable.id, {
              createdAt: result.resumed?.createdAt,
              model: result.resumed?.model,
              // The title travels with the identity, so `--continue` reopens the window
              // under the name the conversation was given (docs/interface/session-title).
              title: result.resumed?.title ?? undefined,
            });
          registerSession(sessions, result.taskContent, result.planContent);
          ensureTrackingFiles();
          log(`[Session] Continuing ${resumable.id}.`);
        } else {
          log(`[Session] --continue could not open ${resumable.id}: ${result.message}`);
        }
      }
    }
  }

  // The session is settled — a fresh one or a resumed one — so it is marked live from here
  // until the process ends. This is the fact that makes `--continue` safe above and that
  // `/sessions` reads before claiming a conversation, and it is written *after* the
  // `--continue` decision so a session that declined to open does not claim the id it named.
  const liveMark = markLive(sessions.id);
  if (liveMark.code === 'ALREADY_LIVE') {
    log(`[Session] ${sessions.id} is already open in pid ${liveMark.heldBy}; this run will save over it.`);
  }
  process.on('exit', () => clearLive(sessions.id));

  // A tracking update is announced twice, both in the palette's own contrasting colour
  // (app/tracking-block.js): the `[Tracking]` rows say *what happened* ("item X done",
  // "plan reset for Y") and a titled block shows *what the files now hold* — their full
  // content (docs/interface/tracking-block). The block is TUI only: with no `logBlock`
  // the line CLI keeps just the rows. The tool reports the update via utils/host.js.
  registerTrackingNotifier(createTrackingAnnouncer({
    log,
    logBlock: tui ? (block) => tui.logBlock(block) : null,
  }));

  // A collapse is announced the way a compaction is — one `[Context]` row — so the window
  // shrinking when an item is solved is explained rather than mysterious
  // (app/collapse-notice.js, docs/interface/collapse-notice). One line, not a start/end
  // pair: the rewrite is synchronous, so there is no gap for a start line to fill. The
  // runner reports it via utils/host.js, and a bare tool call (no sink) stays silent.
  registerCollapseNotifier(createCollapseNotifier({ log }));

  // The mid-turn throttle (app/session-autosave.js) starts now, once `saveSession`
  // exists: the conversation is written as it happens — the first chunk of a turn at
  // once, a burst of chunks coalesced — instead of only when a turn ends. The loop still
  // saves after every turn and on exit, and it settles this throttle then, because that
  // save already holds the whole window.
  record.autosave.start();

  // The `work:on` self-drive (app/work-drive.js): while the lock is on, the next prompt
  // comes from `task.md` instead of the keyboard. It reads the mode live, so a `/work on`
  // typed mid-session starts driving on the very next turn and `/work off` stops it — no
  // restart and no second conversation.
  const drive = createWorkDrive({ mode: sessionMode, log });

  // The session's shorthand title (`docs/interface/session-title`): derived from the first
  // user message by one provider call, then written to the record, the terminal window and
  // the transcript. The call rides the same provider seam every other one does and opts out
  // of the agent system prompt, so the title is a label and not the agent answering. It is
  // started and forgotten on the first turn, so it never holds a turn up, and it never
  // throws — a session with no title is the ordinary case.
  const titleHost = createTitleHost({
    makeTitle: createTitleMaker({
      callModel: (messages, ctx) => callOllama(messages, [], false, ctx?.signal, { systemPrompt: false }),
      log,
    }),
    sessions,
    setTerminalTitle: tui ? (line) => tui.setTitle(line) : null,
    log,
    cwd: process.cwd(),
  });

  // The `design` review (app/design-review.js): the moment a turn stops and the session waits
  // for a person again, the checklist the design turn was writing is put on screen by the
  // **host**, not by the model — deterministic code, at the one moment it is useful. It reads
  // the live mode, so `Tab` moves the behaviour with the mode, and it is presentation only:
  // the block goes to the transcript's own sink, never to the model's context. With no TUI
  // there is no block sink, so the review is a no-op on the line CLI.
  const designReview = createDesignReview({
    mode: sessionMode,
    logBlock: tui ? (block) => tui.logBlock(block) : null,
  });

  // Mid-turn commands (app/busy-command.js): a slash command typed while a turn runs is
  // not a message for the model, so it must not enter the pending-message queue. A
  // read-only one (`/help`, `/usage`, `/task`) is answered at once — it runs through the
  // same `handleCommand()` the loop uses, so it behaves exactly as it would between
  // turns — and a command that mutates the conversation is refused with a notice, because
  // running it underneath a live turn would corrupt the window that turn is appending to.
  // Installed here because the handler needs everything above: the registry, the manager,
  // the picker and the notice sink. A front end without an input box (the line CLI) has
  // nothing to install into and is unchanged.
  // `/skins prompt` reaches the modal subchat through this one function: the model
  // call is a proposer over the live provider (`app/skin-prompt.js`), and the TUI
  // puts the proposal in a modal (`app/skin-modal.js`). With no TUI the subchat is
  // absent and `/skins prompt` refuses with its own code, leaving the look alone.
  //
  // It is **declared here**, not passed inline below, because two closures need it: the
  // loop's context *and* the mid-turn command runner installed just above
  // (`app/busy-command.js`). Naming it as an object property at the call site does not
  // create a binding in scope, so the runner's `run` closure reached an undeclared
  // identifier and every mid-turn `/task` failed with
  // `ReferenceError: skinSubchat is not defined` — a red notice for a command that was
  // not actually broken.
  const skinSubchat = tui
    ? createSkinSubchat({
      screen: tui.screen,
      inputBox: tui.inputBox,
      refresh: tui.refresh,
      proposer: createSkinProposer({
        callModel: (messages, ctx) => callOllama(messages, [], false, ctx?.signal, { systemPrompt: false }),
      }),
    })
    : null;

  tui?.setBusySubmit?.(createBusyCommandRunner({
    registry: commands,
    run: (input) => handleCommand(input, { commands, log, cli, tui, manager, sessions, mode: sessionMode, skinSubchat, contentView: tui ? (view) => tui.contentView(view) : null }),
    notify: (kind, text) => notify(kind, text),
  }));

  tui?.setTokens(manager.contextWindow.usage());
  log(`\nProvider/model: ${label}`);
  log(`Session file: ${sessions.path} (saved after every turn)`);
  log(`Context window budget: ${formatContextLimit(contextSize)} tokens (compaction keeps the newest ${describeCompactionSplit().keepLabel} and the last user message)`);

  // The interactive instructions are printed for a person at a keyboard. A headless run
  // (`--exec`/`--prompt`/`--turns`) has neither, and telling it to type `exit` would be
  // noise in the record it leaves behind — while the provider, session-file and budget
  // lines above stay, because those are what a caller reading the output needs to see.
  if (!headless) {
    log("\nChat initialized. Type 'exit' to quit.");
    log("ESC or Ctrl+C cancels a running task (press twice to confirm) and quits when idle.");
    log(`Commands: ${commands.list().map((command) => `/${command.name}`).join(', ')} (try /help)`);
    if (activeSkin && activeSkin.name !== 'default') log(`Skin: ${activeSkin.name} (change it with /skins)`);
  }

  await runSessionLoop({
    cli,
    tui,
    log,
    manager,
    commands,
    sessions,
    mode: sessionMode,
    drive,
    // `/skins prompt` reaches the modal subchat (declared above, where the mid-turn
    // command runner needs it too). With no TUI it is null and `/skins prompt` refuses
    // with its own code, leaving the look alone.
    skinSubchat,
    // `/task` opens the read-only viewer when there is a screen; without one the command
    // returns the documents as lines and the host prints them.
    contentView: tui ? (view) => tui.contentView(view) : null,
    // The `design` checklist review, shown when thinking stops and the session is waiting
    // for the user again (app/design-review.js). Declared above, beside the drive.
      designReview,
      // The session-title host: it names the conversation from its first message, once
      // (docs/interface/session-title).
      titleHost,
      abortManager,
    // The named prompt and the turn budget (`--exec`/`--prompt`/`--turns`,
    // docs/runtime/run-flags). The loop does not need to know where a prompt came from: a
    // file, a pipe and an argument are simply other sources of the same thing
    // `nextPrompt()` already accepted.
    exec,
    maxTurns,
    saveSession,
    autosave,
    // The turn landed, so whatever the provider recovered from on the way is no
    // longer worth showing: drop the retry notice now rather than at its TTL. The
    // nudelblase endpoint is told too, so a board stops seeing `state: error` the
    // moment a later turn succeeds (`noodles.md` §2).
    onTurnLanded: () => {
      dismissRetry();
      nudelblase.noteTurnLanded();
    },
    // A turn that failed is reported before the failure propagates, so the next poll
    // answers `state: error` with the reason rather than leaving a bubble looking idle.
    onTurnError: (error) => nudelblase.noteTurnError(error),
  });

  abortManager.dispose();
  // The loop is over, so nothing is left for the mid-turn throttle to write: closing it
  // also cancels a trailing timer that would otherwise fire into a closed session.
  autosave?.close();
  // The endpoint's socket is closed with the session it serves: a listener outliving the
  // conversation would answer polls about a session nobody holds any more.
  nudelblase.server?.close();
  // And the bubble processes it started go with it (`app/bubble-runner.js`): a child
  // outliving the host would keep writing turns into a conversation nobody is serving.
  nudelblase.stop();
  cli.close();
}

main().catch((error) => {
  logEvent('error', 'startup', 'fatal error; the session could not start', error);
  if (activeTui) activeTui.close();
  console.error(error);
  process.exitCode = 1;
});