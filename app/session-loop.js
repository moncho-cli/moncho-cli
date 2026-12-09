import { nextPrompt } from './message-queue.js';
import { parseCommand, runCommand } from './commands.js';
import { formatCommandResult } from './json-display.js';
import { reloadConversation } from './session-replay.js';
import { registerSession, clearSession } from '../utils/host.js';
import { ensureTrackingFiles } from '../utils/tracking-store.js';
import { moveLive } from '../utils/session-live.js';
import { rememberAppliedSkin, restoreSessionSkin } from './skin-host.js';
import { readChecklist } from './work-drive.js';
import { LOOP_REASK_MAX } from '../config/constants.js';
import {
  LOOP_REASK_EXHAUSTED_NOTICE,
  LOOP_REASK_NOTICE,
  formatReaskPrompt,
  needsReask,
  pendingItems,
} from './loop-guard.js';

/**
 * The host turn loop, kept out of `main.js` so startup stays wiring.
 *
 * `main.js` builds the pieces (front end, tools, manager, recorder, abort manager)
 * and hands them here; this module owns the only loop in the program: ask for a
 * prompt, answer it if it is a command, otherwise run one turn against the model,
 * and save the conversation once the turn lands.
 *
 * The loop is front-end agnostic — it talks to the `{ question, exit }` surface
 * both `createCLI()` and `createTui()` expose — so the line CLI and the TUI are
 * driven by exactly the same code (`docs/interface/line-cli`).
 *
 * Three behaviours are load-bearing and are proven by `tests/session-loop.test.js`:
 *
 *  - the prompt of every turn comes from `nextPrompt()`, i.e. from the
 *    pending-message queue first and from the front end only when it is empty, and
 *    it is asked *between* turns so an injected message can never split an
 *    assistant `tool_calls` message from its `tool` results;
 *  - `exit` (and the `exit()` sentinel of both front ends) leaves the loop through
 *    one path that saves the session with the `exit` reason;
 *  - an abort ends the current turn quietly — the informational line only — and the
 *    `finally` block always clears the task and stops the spinner.
 */

/**
 * The prompt for the next turn: the named file's, the `work:on` self-drive's, or the
 * front end's question.
 *
 * The order is the whole contract of the lock (`docs/interface/modes`): `nextPrompt()`
 * drains the pending-message queue *before* calling this, so a message typed mid-run
 * steers the next turn; when nothing is queued and the lock is engaged, the next
 * `task.md` item becomes the prompt; otherwise the user types.
 *
 * A prompt named on the command line (`--exec`, docs/runtime/run-flags) comes first,
 * ahead of the drive: a caller that named a file asked for that file, and an explicit
 * prompt outranking an implicit one is the only order that makes `--exec` predictable
 * on a session whose lock happens to be on.
 *
 * The drive prints its own progress line, so the hand-out is visible without the loop
 * knowing what a checklist is.
 */
export function askForPrompt({ drive = null, cli = null, tui = null, exec = null } = {}) {
  if (typeof exec === 'function') {
    const named = exec();
    if (named != null && String(named).trim()) return named;
    // The named prompt has been used. A caller that named a file asked for that file and
    // nothing else, so there is no further turn to take — and it must NOT fall through
    // to the drive or the keyboard, because with `--exec` there is usually no front end
    // to ask: falling through would either raise on a null `cli` or turn a one-shot run
    // into an interactive one. The `exit` sentinel is the loop's own way of being told
    // to stop, so it stops through the ordinary save — the literal, as in the three other
    // places this module reads the sentinel, rather than importing a TUI module for one
    // constant (`app/input-hint.js` owns it for the input box, not for the loop).
    return 'exit';
  }
  const next = typeof drive?.next === 'function' ? drive.next() : null;
  if (next && String(next.prompt ?? '').trim()) return next.prompt;
  return cli.question(tui ? '> ' : '\n> ');
}

/** True when the user asked to leave (the `exit` sentinel both front ends emit). */
export function isExitInput(input) {
  return String(input ?? '').trim().toLowerCase() === 'exit';
}

/** True for an abort in any of the shapes the providers and the manager throw. */
export function isAbortError(error) {
  return error?.name === 'AbortError'
    || error?.code === 'ABORTED'
    || String(error?.message ?? '').toLowerCase().includes('aborted');
}

/**
 * Answer one slash command, or return false when the input is a prompt.
 *
 * A command never reaches the model. Resuming a session is the one command with a
 * side effect on the view: the transcript is replaced *before* the result is
 * printed, so the reload cannot wipe the confirmation it belongs with, and the
 * conversation view is rebuilt from the chunks (blocks in the TUI, header + body in
 * the line CLI) — see `docs/interface/session-replay`.
 *
 * @returns {Promise<boolean>} true when the input was consumed as a command
 */
export async function handleCommand(input, {
  commands,
  log = () => {},
  cli = null,
  tui = null,
  manager = null,
  sessions = null,
  mode = null,
  // The `/skins prompt` modal subchat (`docs/interface/skins`): the host supplies the
  // function, so a front end without one (the line CLI) refuses with its own code.
  skinSubchat = null,
  // The read-only viewer `/task` opens (`docs/interface/task-viewer`): the host supplies
  // the screen-bound function, so a front end without one prints the documents instead.
  contentView = null,
  // How a command asks for the process to end. `/upgrade` needs it: the running container
  // cannot become the version it just pinned the session to, so the conversation has to be
  // reopened in a fresh start (`docs/runtime/session-version`). The loop supplies a
  // function that raises the same flag the `exit` sentinel raises, so there is one way out.
  closeRequested = null,
} = {}) {
  const parsed = parseCommand(input);
  if (!parsed) return false;

  const result = await runCommand(commands, parsed.name, {
    arg: parsed.arg,
    log,
    choose: typeof cli?.choose === 'function' ? (labels, options) => cli.choose(labels, options) : null,
    // The painter for a session picker row (`app/session-row.js`), supplied only by a front end
    // that can paint. `/sessions` draws the painted row when it is here and the plain row when
    // it is not, so the line CLI — which prints through `console.log` — is unchanged.
    paintRow: typeof tui?.paintRow === 'function' ? tui.paintRow : null,
    // A yes/no question, for the commands that replace something (`/ref`). The same
    // contract on both front ends: `true` only for an explicit yes.
    confirm: typeof cli?.confirm === 'function' ? (question, options) => cli.confirm(question, options) : null,
    manager,
    dir: sessions?.dir,
    // The session itself, so `/upgrade` can read the pin it is moving and the id it is
    // moving it from (`docs/runtime/session-version`). Absent in a front end with no
    // session, and the command refuses with its own code rather than guessing.
    sessions,
    // The live mode (`app/session-mode.js`), so `/work on|off` moves the very state
    // the gate and the label read. Absent in a front end without modes.
    mode,
    // `/skins` reads the project's skins from its own store and, for `prompt`, opens
    // the modal subchat the host built (`app/skin-modal.js`).
    skinSubchat,
    // `/task` shows the tracking pair in a read-only modal; without one the command
    // returns the documents as lines and the host prints them.
    contentView,
    // After `/skins` moved the palette the chrome has to be re-read: the TUI repaints
    // the border, the brand mark and the live rows in place; the line CLI has no
    // colours to repaint, so it has nothing to do. The applied skin is also remembered
    // as the *project's*, so the next launch opens in it — that is the link between the
    // look and the session, and `applySkin()` has already recorded the name the session
    // save reads (`docs/interface/skins`).
    onApply: (skin) => rememberAppliedSkin(skin, {
      repaint: typeof tui?.repaintTheme === 'function' ? () => tui.repaintTheme() : null,
    }),
  });

  if (result === null) {
    log(`Unknown command /${parsed.name}. Try /help.`);
    return true;
  }

  if (result.ok && result.code === 'UPGRADED') {
    // `/upgrade` moved the session to a new id on disk and pinned it to the running
    // version (`docs/runtime/session-version`). Two things follow, and they are the whole
    // reason the command ends the process:
    //
    //  - the recorder must continue the *moved* session, so the exit save below lands at
    //    the new id with the new pin rather than re-creating the old folder; and
    //  - the running container cannot become the new version, so the only way to open the
    //    upgraded conversation is to start again. `close` is how a command says so, and
    //    the loop honours it through the same save-and-exit path the `exit` sentinel uses.
    if (typeof sessions?.adopt === 'function' && result.id) {
      const previousId = sessions.id;
      sessions.adopt(result.id, { createdAt: result.createdAt ?? undefined, pin: result.monchoVersion });
      // The process now holds a different conversation, so the live marker follows it
      // (`docs/runtime/session-live`): the old id is freed and the moved one claimed.
      moveLive(previousId, result.id);
    }
    for (const line of formatCommandResult(result)) log(line);
    if (result.close && typeof closeRequested === 'function') closeRequested();
    return true;
  }

  if (result.ok && result.code === 'NEW_SESSION') {
    // `/new` starts a second conversation beside the first (the command has already
    // emptied the window and the accounting table). The host owns the rest of the
    // identity: a fresh id on the recorder, so the next turn is saved into a new file;
    // a new pair of tracking files for that id; and an emptied view, so the screen no
    // longer shows a dialogue that is no longer live. The previous conversation is left
    // untouched on disk and `/sessions` still lists it.
    let newId = null;
    if (typeof sessions?.rotate === 'function') {
      const previousId = sessions.id;
      newId = sessions.rotate();
      // `/new` starts a second conversation, so the process is no longer holding the first:
      // the marker moves with the identity, or the session just left would stay marked live
      // for as long as this process runs and could never be reopened
      // (`docs/runtime/session-live`).
      moveLive(previousId, newId);
      // The registry still points at the *previous* session object, so it is cleared
      // before the fresh one is registered: otherwise `ensureTrackingFiles()` would
      // re-seed the old folder and the new session would have no checklist of its own.
      clearSession();
      registerSession(sessions);
      ensureTrackingFiles();
    }
    // An emptied window is replayed like any other: the transcript is replaced and the
    // meter is repainted below, so a new session looks like a new session at once.
    if (typeof tui?.reload === 'function') tui.reload([], {});
    else reloadConversation([], { log });
    for (const line of formatCommandResult(result)) log(line);
    if (newId) log(`[Session] Started ${newId}; new turns are saved there.`);
    // The meter belongs to the window that was just emptied, so it is repainted from the
    // (now empty) window rather than left showing the old conversation's fill.
    if (typeof tui?.setTokens === 'function') tui.setTokens(manager?.contextWindow?.usage());
    return true;
  }

  if (result.ok && result.code === 'RESUMED') {
    // The skin the conversation was held in comes back with it (`docs/interface/skins`).
    // Restoring, not applying: the look the session recorded is what it *was*, exactly like
    // the stored mode. A record written before the field existed carries no skin and leaves
    // the current look alone.
    if (result.resumedSkin) {
      restoreSessionSkin(result.resumedSkin, {
        repaint: typeof tui?.repaintTheme === 'function' ? () => tui.repaintTheme() : null,
      });
    }
    // The stored append times travel with the chunks they belong to
    // (docs/interface/session-stamps): a reloaded row shows when it was written, and a
    // record written before they existed carries one `null` per chunk.
    const stamps = result.resumed?.stamps || [];
    const chunks = result.resumed?.chunks || manager?.chunks || [];
    // The stored intent mode is *restored*, never requested: `/sessions` brings back the
    // state the conversation was left in, and `setMode()` would be refused while a
    // resumed `work:on` lock is on (app/session-mode.js#restore). A file written before
    // the mode existed restores nothing, so the session keeps the state it opened with.
    mode?.restore?.(result.resumedMode);
    if (typeof tui?.reload === 'function') tui.reload(chunks, { stamps });
    else reloadConversation(chunks, { log, stamps });

      if (result.resumed?.id && typeof sessions?.adopt === 'function') {
        const previousId = sessions.id;
        sessions.adopt(result.resumed.id, {
          createdAt: result.resumed.createdAt,
          model: result.resumed.model,
          // The conversation's shorthand title travels with its identity
          // (`docs/interface/session-title`): a resumed session keeps the name it was
          // written with, and the title host paints the window from it without spending a
          // second call to re-derive what the record already knows.
          title: result.resumed.title ?? undefined,
        });
      // The claim moved to the conversation just opened (`docs/runtime/session-live`).
      moveLive(previousId, result.resumed.id);
      // Register the resumed session with the host so task/plan content is available
      if (result.taskContent !== undefined || result.planContent !== undefined) {
        registerSession(sessions, result.taskContent, result.planContent);
      }
      // Then give the resumed conversation its own pair of tracking files, re-seeded
      // from the record it just carried (utils/tracking-store.js).
      ensureTrackingFiles();
    }
    for (const line of formatCommandResult(result)) log(line);
    if (result.resumed?.id) {
      log(`[Session] Continuing ${result.resumed.id}; new turns are saved there.`);
    }
    // Repaint the meter from the reloaded window; a front end without one (the
    // line CLI) has nothing to repaint.
    if (typeof tui?.setTokens === 'function') tui.setTokens(manager?.contextWindow?.usage());
    return true;
  }

  if (result.ok && result.code === 'UNDONE') {
    // `/undo` rewound the window to the user's last message (`docs/interface/undo`). The
    // command moved the window; the *view* is the host's, exactly as it is for a resume:
    // the transcript is replaced from the chunks that are left, so the abandoned turn is
    // gone from the screen as well as from the context, and the meter is repainted from
    // the smaller window.
    const chunks = manager?.chunks || [];
    const stamps = manager?.contextWindow?.stamps || [];
    if (typeof tui?.reload === 'function') tui.reload(chunks, { stamps });
    else reloadConversation(chunks, { log, stamps });
    for (const line of formatCommandResult(result)) log(line);
    if (typeof tui?.setTokens === 'function') tui.setTokens(manager?.contextWindow?.usage());
    // The message goes back where it came from: the input box, armed so the caret is live
    // on it. A front end without a box (the line CLI) prints it instead, so the text is
    // never lost — the user can still copy it and send it again.
    const filled = typeof tui?.fillPrompt === 'function' && tui.fillPrompt(result.prompt);
    if (!filled && result.prompt) {
      log('');
      log('[Undo] your last message, ready to send again:');
      for (const line of String(result.prompt).split('\n')) log(`> ${line}`);
    }
    return true;
  }

  for (const line of formatCommandResult(result)) log(line);
  return true;
}

/**
 * The text of the last assistant chunk in the window, or `''`.
 *
 * This is how the loop guard reads "what the model just said": the reply is an ordinary
 * chunk (`app/manager-turn.js#storeFinalResponse`), so the guard needs no extra plumbing —
 * it reads the conversation, which is the record the model itself can see. Defensive: a
 * manager without a window, or a window with no assistant chunk yet, answers `''`, which
 * the guard reads as "no stated need" rather than as a failure.
 */
function lastReplyText(manager) {
  const chunks = manager?.contextWindow?.chunks;
  if (!Array.isArray(chunks)) return '';
  for (let i = chunks.length - 1; i >= 0; i -= 1) {
    const chunk = chunks[i];
    if (chunk?.role === 'assistant' && typeof chunk.content === 'string') return chunk.content;
  }
  return '';
}

/**
 * Run the session until the user leaves it.
 *
 * @param {object} options
 * @param {object} options.cli the front end (`{ question, exit, choose? }`)
 * @param {object|null} [options.tui] the TUI, when stdout is a TTY
 * @param {Function} options.log the host logger
 * @param {object} options.manager the ConversationManager
 * @param {object} options.commands the slash-command registry
 * @param {object} [options.sessions] the session recorder
 * @param {object} options.abortManager the AbortManager
 * @param {Function} [options.saveSession] called with the reason ('turn'/'exit')
 * @param {Function} [options.onTurnLanded] hook after a successful turn
 * @param {object|null} [options.designReview] the `design` checklist reviewer
 *   (`app/design-review.js`); the loop shows its block the moment thinking stops and the
 *   session is waiting for a person again — after a turn lands, or after an abort
 * @param {Function} [options.exec] the named prompt source (`--exec`,
 *   docs/runtime/run-flags): answers once, then `null`, which ends the run
 * @param {number} [options.maxTurns] how many turns this process may take; 0 is unbounded
 * @returns {Promise<'exit'|'turns'>} how the loop ended
 */
export async function runSessionLoop({
  cli,
  tui = null,
  log = () => {},
  manager,
  commands,
  sessions = null,
  mode = null,
  drive = null,
  skinSubchat = null,
  contentView = null,
  designReview = null,
  // The session-title host (`app/title-host.js`, docs/interface/session-title): it derives
  // the conversation's shorthand title from the first user message, once, and puts it in
  // the record, the terminal window and the transcript. Absent in a front end with no
  // provider, where it is a silent no-op.
  titleHost = null,
  abortManager = null,
  exec = null,
  maxTurns = 0,
  saveSession = () => null,
  autosave = null,
  onTurnLanded = null,
  // A turn that failed, reported before the failure propagates. The loop still throws —
  // a failed turn is not a turn — but a front end that has to *report* the failure later
  // (the nudelblase endpoint says `state: error` on the next poll, `noodles.md` §2) needs
  // to have been told. Additive and optional: with no hook the throw is exactly what it was.
  onTurnError = null,
} = {}) {
  // Every save the loop makes holds the whole window, so it *supersedes* whatever the
  // mid-turn autosave had queued: settling here drops that write instead of repeating
  // it, and restarts the throttle from this save (`app/session-autosave.js`).
  const commit = (reason) => {
    const record = saveSession(reason);
    autosave?.settle?.();
    return record;
  };

  // A command may ask to end the process (`/upgrade`). The flag is read after the command
  // returns, so the exit is one path: save the session, then leave — the same route the
  // `exit` sentinel takes, and the reason a resumed-then-upgraded conversation is written
  // to its new id instead of the old folder.
  let closing = false;
  const requestClose = () => {
    closing = true;
  };

  // How many turns this process has taken (`--turns`, docs/runtime/run-flags). Counted
  // here rather than by the caller, because "a turn" is the loop's own unit: a slash
  // command is answered without one, and an aborted turn leaves the count where it was.
  let turnsTaken = 0;

  // The work-mode loop guard's state (app/loop-guard.js): the re-ask prompt waiting to be
  // handed to the next turn, how many times the guard has re-asked for the current set of
  // pending items, and the signature of that set — progress resets the counter.
  let reaskPrompt = null;
  let loopReasks = 0;
  let loopSignature = null;
  const loopReaskMax = LOOP_REASK_MAX;

  while (true) {
    // Between two turns -- and only there -- the pending-message queue is drained
    // (app/message-queue.js#nextPrompt): a message typed while the last turn was in
    // flight becomes the next prompt. Draining here, and never inside a tool chain,
    // is what keeps an assistant `tool_calls` message together with its results.
    // The queue is emptied **as a batch**: several notes typed during one turn are one
    // instruction the user wants addressed together, and handing them over one turn at a
    // time would work the first before the second was even read. `drainAll` is offered
    // only when the front end really has one — `nextPrompt()` prefers it, so a stand-in
    // that merely returns `[]` would silently swallow the messages `dequeue` holds.
      // A re-ask the loop guard queued (`app/loop-guard.js`) rides the *same* seam as every
      // other prompt, so the queue still wins: a message typed while the guard was deciding
      // steers the turn instead of the re-ask, exactly as it would have without the guard.
      const pendingReask = reaskPrompt;
      reaskPrompt = null;
      const userInput = await nextPrompt({
        drainAll: typeof tui?.drainAll === 'function' ? () => tui.drainAll() : null,
        dequeue: () => tui?.dequeue(),
        // The keyboard is the *third* source of a prompt: the queue is drained first, and
        // while `work:on` the self-drive (app/work-drive.js) hands over the next task.md
        // item, so the session keeps walking the checklist in its own conversation instead
        // of waiting for a keystroke. A typed message still wins, which is what makes live
        // steering work.
        ask: () => pendingReask ?? askForPrompt({ drive, cli, tui, exec }),
      });

    if (isExitInput(userInput)) {
      log('Exiting...');
      commit('exit');
      return 'exit';
    }
    if (!String(userInput ?? '').trim()) continue;

    // A slash command is answered here and never sent to the model.
    const consumed = await handleCommand(userInput, { commands, log, cli, tui, manager, sessions, mode, skinSubchat, contentView, closeRequested: requestClose });
    if (consumed) {
      // A command asked for the process to end (`/upgrade`). It chose this because the
      // running container cannot become the version it pinned the session to, so the save
      // happens here — through the same `commit('exit')` the `exit` sentinel uses — and the
      // loop leaves exactly once, with the moved id and the new pin already in place.
      if (closing) {
        commit('exit');
        return 'exit';
      }
      continue;
    }

    // True once this turn stopped for a reason that hands the session back to the user — a
    // landed turn or an abort — which is exactly when a `design` review is worth showing. A
    // failure that propagates is not that moment, so it leaves the flag where it is.
    let settled = false;
    abortManager?.startTask();
    try {
      // The conversation's shorthand title (`docs/interface/session-title`): derived from
      // the first user message, once, and started here rather than awaited — the turn runs
      // while the title is asked for. The window is read with the prompt this turn is about
      // to add, so a fresh session's very first message is the one that names it, and a
      // resumed conversation's own first message is found in the window it was loaded with.
      titleHost?.maybeTitle?.([...manager.chunks, { role: 'user', content: userInput }]);
      tui?.startSpinner();
      // No repaint after the turn: the manager announces every chunk it adds, so
      // the meter already holds the final number before the spinner stops.
      await manager.processInput(userInput);
      // The turn landed: whatever the provider recovered from on the way is no
      // longer worth showing (main.js drops the retry notice here).
      if (typeof onTurnLanded === 'function') onTurnLanded();
      settled = true;
      turnsTaken += 1;

      // The budget is spent, so this process is done and the loop leaves now. The turn is
      // saved exactly once, through the same `commit` every turn uses — `commit` holds the
      // whole window, so a second write for one turn would only supersede the first.
      // Returning the loop's own reason lets a caller tell "the budget ran out" from
      // "nothing was left to run".
      const spent = maxTurns > 0 && turnsTaken >= maxTurns;
      commit('turn');
      if (spent) return 'turns';

      // The work-mode loop guard (app/loop-guard.js): while `work:on` and `task.md` still
      // has unchecked items, a turn that stopped without saying it needs the user is not
      // the end of the work — it is a turn that stopped early. The model is re-asked once
      // (bounded, like the approach rule) before the session returns to the keyboard.
      // The counter resets whenever the set of pending items changes, so real progress
      // earns a fresh budget instead of one shared across the whole run.
      const items = readChecklist();
      const signature = JSON.stringify(pendingItems(items).map((entry) => entry.text));
      if (signature !== loopSignature) {
        loopSignature = signature;
        loopReasks = 0;
      }
      if (needsReask({
        work: mode?.work === true,
        items,
        reply: lastReplyText(manager),
        reasks: loopReasks,
        max: loopReaskMax,
      })) {
        loopReasks += 1;
        reaskPrompt = formatReaskPrompt(items);
        log(`[Work] ${LOOP_REASK_NOTICE}`);
        continue;
      }
      // The bound is spent and the list is still open: the guard was enforced, but a
      // session must never stall on a model that will not answer, so it says so once and
      // hands the keyboard back.
      if (mode?.work === true && pendingItems(items).length > 0 && loopReasks >= loopReaskMax) {
        log(`[Work] ${LOOP_REASK_EXHAUSTED_NOTICE}`);
      }
    } catch (error) {
      if (isAbortError(error)) {
        log('\n[Info] Task was aborted.');
        // An abort is still thinking stopping and the session waiting for a person
        // again, so a `design` review belongs here too (`docs/interface/design-review`).
        settled = true;
        continue;
      }
      if (typeof onTurnError === 'function') onTurnError(error);
      throw error;
    } finally {
      tui?.stopSpinner();
      abortManager?.endTask();
      // The one moment the review is useful: reasoning has stopped and the keyboard is
      // back. Deterministic host code, presentation only — never a chunk, never in the
      // request sent to the provider (`app/design-review.js`).
      if (settled) designReview?.maybeShow?.();
    }
  }
}