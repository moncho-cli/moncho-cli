import test from 'node:test';
import assert from 'node:assert/strict';

import { ContextWindow } from '../app/context-window.js';
import { createCommandRegistry, createDefaultCommands, runCommand } from '../app/commands.js';
import { undoCommand, findRewindTarget, isHostInstruction } from '../app/undo-command.js';
import { APPROACH_INSTRUCTION } from '../app/approach-gate.js';
import { EMPTY_REPLY_INSTRUCTION } from '../app/empty-reply.js';
import { LOOP_REASK_INSTRUCTION } from '../app/loop-guard.js';
import { formatWorkPrompt } from '../app/work-drive.js';
import { formatPulseWrapUpMessage } from '../utils/task-pulse.js';

/**
 * `/undo` — the rewind to the user's last message (`docs/interface/undo`).
 *
 * The command moves the *window* and hands the message back; the transcript, the meter
 * and the input box belong to the host. The cases here prove the two halves the command
 * owns: the recogniser that tells a host message from the person's own words, and the
 * finder that decides where a rewind lands — plus the window seam it drives, so the
 * three parallel arrays (chunks, marks, attributions) and the append-only journal are
 * shown to survive a rewind together.
 */

function chunk(text, role = 'user') {
  return { role, content: text };
}

/** A manager stand-in: the command only reaches the live window. */
function fakeManager(window) {
  return { contextWindow: window, get chunks() { return window.chunks; } };
}

/** A registry holding just /undo. */
function registry() {
  const commands = createCommandRegistry();
  commands.register(undoCommand());
  return commands;
}

// ---------------------------------------------------------------------------
// The recogniser
// ---------------------------------------------------------------------------

test('isHostInstruction() tells a host message from one the user wrote', () => {
  // Every shape the host really writes into the conversation as a `user` chunk.
  assert.equal(isHostInstruction(formatPulseWrapUpMessage({ count: 129, limit: 128 })), true);
  assert.equal(isHostInstruction(APPROACH_INSTRUCTION), true);
  assert.equal(isHostInstruction(EMPTY_REPLY_INSTRUCTION), true);
  assert.equal(isHostInstruction(LOOP_REASK_INSTRUCTION), true);
  assert.equal(isHostInstruction(`${LOOP_REASK_INSTRUCTION}\n\nStill pending:\n- [ ] x`), true);
  assert.equal(isHostInstruction(formatWorkPrompt({ text: 'do the thing' })), true);

  // A message the person wrote is not one, even when it mentions a host instruction.
  assert.equal(isHostInstruction('please fix the parser'), false);
  assert.equal(isHostInstruction('why did you send the approach instruction?'), false);
  assert.equal(isHostInstruction(''), false);
  assert.equal(isHostInstruction('   '), false);
  assert.equal(isHostInstruction(null), false);
});

// ---------------------------------------------------------------------------
// The finder
// ---------------------------------------------------------------------------

test('findRewindTarget() lands on the last message the user wrote, skipping host ones', () => {
  const chunks = [
    chunk('first thing', 'user'),
    chunk('an answer', 'assistant'),
    chunk('second thing', 'user'),
    chunk('another answer', 'assistant'),
    chunk(APPROACH_INSTRUCTION, 'user'),
    chunk(formatPulseWrapUpMessage({ count: 9, limit: 8 }), 'user'),
  ];

  const target = findRewindTarget(chunks);

  assert.equal(target.index, 2, 'the host messages after it are not the target');
  assert.equal(target.prompt, 'second thing');
  assert.equal(target.keep, 2, 'the message and everything after it are dropped together');
});

test('findRewindTarget() answers null when there is no user message to rewind to', () => {
  assert.equal(findRewindTarget([]), null);
  assert.equal(findRewindTarget([chunk('hello', 'assistant')]), null);
  assert.equal(findRewindTarget([chunk(APPROACH_INSTRUCTION, 'user')]), null, 'a host message is not a target');
  assert.equal(findRewindTarget([chunk('   ', 'user')]), null, 'a blank message is not one either');
  assert.equal(findRewindTarget(null), null);
});

// ---------------------------------------------------------------------------
// The window seam
// ---------------------------------------------------------------------------

test('ContextWindow.rewind() trims the window and its parallel arrays to a prefix', () => {
  const window = new ContextWindow({ maxTokens: 100000 });
  window.add(chunk('first', 'user'));
  window.add(chunk('answer', 'assistant'));
  window.add(chunk('second', 'user'));
  window.add(chunk('more', 'assistant'));

  const dropped = window.rewind(2);

  assert.equal(dropped.length, 2);
  assert.deepEqual(window.chunks.map((entry) => entry.content), ['first', 'answer']);
  assert.equal(window.stamps.length, 2, 'the marks follow the chunks they belong to');
  assert.equal(window.items.length, 2, 'and so do the attributions');
  assert.equal(window.journal.length, 2, 'the journal holds only what is really left');
});

test('ContextWindow.rewind() keeps a journal chunk a compaction already summarised away', () => {
  const window = new ContextWindow({ maxTokens: 60 });
  // Enough mass that the older share is worth summarising, then a turn to rewind.
  window.addMany([chunk('x'.repeat(600), 'user'), chunk('y'.repeat(600), 'assistant')]);
  window.add(chunk('the turn to undo', 'user'));
  window.add(chunk('its answer', 'assistant'));

  return window.compact({ callModel: async () => 'condensed history', force: true }).then(() => {
    const journalBefore = window.journal.length;
    assert.ok(window.chunks[0].compacted === true, 'the older share became one summary');

    // Rewind the last turn: the summary stands for history the rewind does not touch.
    window.rewind(window.chunks.length - 2);

    assert.equal(window.chunks[0].compacted, true, 'the summary is still the head of the window');
    assert.equal(window.journal.length, journalBefore - 2, 'only the two chunks that left are gone');
    assert.ok(
      window.journal.some((entry) => entry.content === 'x'.repeat(600)),
      'the chunk the summary replaced is still in the journal, because it was never in the window',
    );
  });
});

test('ContextWindow.rewind() clamps a target past the end and a negative one', () => {
  const window = new ContextWindow({ maxTokens: 100000 });
  window.addMany([chunk('a'), chunk('b')]);

  assert.deepEqual(window.rewind(99), [], 'a target past the end drops nothing');
  assert.equal(window.chunks.length, 2);
  assert.equal(window.rewind(-1).length, 2, 'a negative target drops everything');
  assert.equal(window.chunks.length, 0);
  assert.equal(window.journal.length, 0);
});

// ---------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------

test('/undo rewinds to the last user message and hands it back', async () => {
  const window = new ContextWindow({ maxTokens: 100000 });
  window.addMany([
    chunk('keep me', 'user'),
    chunk('an answer', 'assistant'),
    chunk('undo this turn', 'user'),
    chunk('work that followed', 'assistant'),
  ]);

  const result = await runCommand(registry(), 'undo', { manager: fakeManager(window) });

  assert.equal(result.ok, true);
  assert.equal(result.code, 'UNDONE');
  assert.equal(result.prompt, 'undo this turn', 'the message goes back to the box');
  assert.equal(result.dropped, 2);
  assert.equal(result.chunks, 2);
  assert.deepEqual(window.chunks.map((entry) => entry.content), ['keep me', 'an answer']);
  assert.match(result.message, /2 chunk\(s\)/);
  assert.match(result.message, /input box/);
});

test('/undo refuses an argument, a front end with no window and an empty conversation', async () => {
  const window = new ContextWindow({ maxTokens: 100000 });

  const withArg = await runCommand(registry(), 'undo', { arg: 'now', manager: fakeManager(window) });
  assert.equal(withArg.ok, false);
  assert.equal(withArg.code, 'UNKNOWN_ARG');

  const noWindow = await runCommand(registry(), 'undo', {});
  assert.equal(noWindow.ok, false);
  assert.equal(noWindow.code, 'NO_CONTEXT_WINDOW');

  const nothing = await runCommand(registry(), 'undo', { manager: fakeManager(window) });
  assert.equal(nothing.ok, false);
  assert.equal(nothing.code, 'NOTHING_TO_UNDO');
  assert.match(nothing.message, /no message of your own/);
});

test('/undo ships in the default registry, so the user can type it', async () => {
  const commands = createDefaultCommands();

  assert.equal(commands.get('undo').name, 'undo');
  const help = await runCommand(commands, 'help', {});
  assert.ok(help.lines.some((line) => line.startsWith('/undo — rewind to your last message')));
});

test('/undo does not run while a turn is in flight, because it changes the conversation', async () => {
  const { busyVerdict } = await import('../app/busy-command.js');
  const verdict = busyVerdict('/undo', { registry: createDefaultCommands() });

  assert.equal(verdict.kind, 'refuse', 'a rewind mutates the window the running turn is writing to');
  assert.match(verdict.message, /changes the conversation/);
});
