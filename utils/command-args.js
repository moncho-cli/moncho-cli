/**
 * The argument-level rule of the `run_bash` palette (`docs/agent/command-sandbox`).
 *
 * The allow-list checks the **first token**, so it bounds which binary runs and says
 * nothing about what that binary is asked to do with its arguments. Several palette
 * members execute what they are handed — `node -e`, `python3 -c`, `find -exec`, `xargs`,
 * `env CMD` — which is the difference between "the model may run `node`" and "the model
 * may run anything at all, spelled `node -e`". Quoting does not close it: a quoted body is
 * stripped before the metacharacter scan (`tools/run_bash.js#validateCommand`), so
 * `node -e "…"` scans clean, and the interpreter *is* the shell.
 *
 * **This is not a boundary.** It closes the doors a model walks through first, and it is a
 * table rather than a proof. A palette binary that is itself an interpreter can still be
 * talked into running code — `git config core.pager '!…'`, `awk 'BEGIN{system("…")}'`, and
 * `sed`'s own `e` command all execute — and closing those means refusing the binaries
 * outright rather than their arguments. The fence is the container and the mount set
 * (`docs/agent/host-fence`); this rule sits inside it.
 *
 * Pure, like `utils/command-palette.js`: it takes argv and answers a reason or nothing, so
 * the rule can be proved without an environment, a sandbox or a spawn.
 */

/**
 * Flags that hand a binary code to run, by binary. A flag is matched exactly, as
 * `--flag=value`, or as an attached short value (`-e'code'`), which is the same thing to
 * every interpreter listed here.
 *
 * Only the *inline* forms are listed. `node -r ./x.js` and `--experimental-loader` are
 * deliberately absent: they name a **file path**, which the palette already permits
 * through `node script.js`, so refusing them would cost a legitimate preload without
 * closing anything.
 */
const LAUNCH_FLAGS = {
  node: ['-e', '--eval', '-p', '--print'],
  nodejs: ['-e', '--eval', '-p', '--print'],
  python: ['-c'],
  python3: ['-c'],
  perl: ['-e', '-E'],
  ruby: ['-e'],
  php: ['-r'],
  deno: ['eval', '-e'],
  bun: ['-e', '--eval'],
};

/**
 * Binaries whose whole purpose is to run a command given in their arguments. There is no
 * non-executing use to preserve, so the binary itself is refused.
 */
const LAUNCH_BINARIES = ['xargs'];

/** `find` primaries that run a command, or write a file behind the file tools' back. */
const FIND_LAUNCH_PRIMARIES = [
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
  '-delete',
  '-fprint',
  '-fprintf',
  '-fls',
];

/**
 * Does this token ask for the flag, in any of the three spellings a shell user writes?
 *
 * `--eval=x` and `-e'code'` are the same request as `-e x` — the tokeniser has already
 * stripped the quotes by the time this runs, so the attached form arrives as `-ecode`.
 */
function matchesFlag(token, flags) {
  return flags.some((flag) => token === flag
    || token.startsWith(`${flag}=`)
    || (flag.length === 2 && !flag.startsWith('--') && token.startsWith(flag) && token.length > 2));
}

/**
 * Why this argv hands a palette binary something to execute, or `null` when it does not.
 *
 * @param {string[]} argv the tokenised command line, binary first
 * @returns {string|null} the reason to refuse, phrased for the model, or null to allow
 */
export function argLaunchRefusal(argv) {
  const binary = argv[0];
  const rest = argv.slice(1);

  if (LAUNCH_BINARIES.includes(binary)) {
    return `'${binary}' runs a command given in its arguments, so it is not available through run_bash. Run the command you meant directly.`;
  }

  const flags = LAUNCH_FLAGS[binary];
  if (flags) {
    const hit = rest.find((token) => matchesFlag(token, flags));
    if (hit) {
      return `'${binary} ${hit}' would run code given in the arguments. run_bash runs a script file, not an inline program — put the code in a file and name it.`;
    }
  }

  if (binary === 'find') {
    const hit = rest.find((token) => FIND_LAUNCH_PRIMARIES.includes(token));
    if (hit) {
      return `'find ${hit}' runs a command or writes a file from the search. Use find to locate paths, then the file tools to act on them.`;
    }
  }

  if (binary === 'env') {
    for (const token of rest) {
      if (token.startsWith('-')) continue;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) continue;
      return `'env' runs the command named after its assignments. Only 'env' alone, or 'env NAME=value', is available through run_bash.`;
    }
  }

  return null;
}
