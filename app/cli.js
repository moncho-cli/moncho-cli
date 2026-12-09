import readline from 'readline';
import { stripTags } from './paint-tags.js';

/**
 * The lines the line CLI prints for a choice, as plain text.
 *
 * A label may arrive **painted** — a session picker row carries blessed tags
 * (`app/session-row.js`) — and this front end draws nothing: it prints through
 * `console.log`, where `{bold}` would be read as the word `bold` in braces. So every label
 * is stripped to its plain text here, at the one place the CLI turns a label into a line,
 * and a row reads the same on both front ends.
 *
 * Pure, so the rule is provable without a terminal.
 */
export function choiceLines(labels = [], { title = 'Select' } = {}) {
  const items = [...labels];
  return [
    `\n${stripTags(title)}:`,
    ...items.map((label, index) => `  ${index + 1}) ${stripTags(label)}`),
  ];
}

export function createCLI() {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  // The pending resolver is kept so exit() can settle an armed question: the host
  // loop treats the 'exit' sentinel exactly like the user typing it.
  let pending = null;
  const ask = (prompt) => new Promise((resolve) => {
    pending = resolve;
    rl.question(prompt, (answer) => {
      pending = null;
      resolve(answer);
    });
  });

  /** Settle an armed question with the 'exit' sentinel. False when none is armed. */
  const exit = () => {
    if (!pending) return false;
    const resolve = pending;
    pending = null;
    resolve('exit');
    return true;
  };

  return {
    rl,
    question: ask,
    exit,
    /**
     * Pick one of `labels` by number: the line-CLI counterpart of the TUI modal.
     *
     * Resolves with the index of the choice, or null when the answer is empty, out
     * of range, or `q` — the same contract the command registry expects, so a
     * command does not care which front end asked.
     */
    async choose(labels = [], { title = 'Select' } = {}) {
      const items = [...labels];
      if (items.length === 0) return null;
      for (const line of choiceLines(items, { title })) console.log(line);
      const answer = String(await ask('Number (empty or q to cancel): ')).trim();
      const lowered = answer.toLowerCase();
      if (!answer || lowered === 'q' || lowered === 'exit') return null;
      const index = Number.parseInt(answer, 10) - 1;
      if (!Number.isInteger(index) || index < 0 || index >= items.length) return null;
      return index;
    },
    /**
     * Ask a yes/no question.
     *
     * Resolves `true` only for an explicit yes: an empty answer, `n`, `q` or anything
     * else is a no. A destructive confirmation that defaults to yes is not a
     * confirmation, so the safe answer is the one an empty line gets.
     *
     * @param {string} question the prompt
     * @returns {Promise<boolean>}
     */
    async confirm(question) {
      const answer = String(await ask(`${question} [y/N] `)).trim().toLowerCase();
      return answer === 'y' || answer === 'yes';
    },
    close() {
      rl.close();
    }
  };
}
