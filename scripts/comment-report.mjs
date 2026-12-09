#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { COMMENT_RATIO } from '../config/constants.js';
import { measureComments, exceedsCommentRatio, commentRegressions } from '../utils/comment-budget.js';

/**
 * Measure the source tree against the comment budget.
 *
 * The budget is a ceiling the model follows (`docs/agent/comment-budget`), and a rule with
 * no reading is a rule nobody can see drift in. This walks the code realm, measures each
 * module with the same pure function the prompt rule uses, and reports the files over the
 * configured ratio, worst first.
 *
 * The gate is a **ratchet**, not a cleanup mandate: the tree already carries files over the
 * ratio, so an absolute threshold would be red from the first run and gate nothing. A
 * baseline (`comment-baseline.json`) records the files that were over when the gate was
 * introduced, with their ratio. The gate fails only on a **regression** — a file over the
 * ratio that is new, or one that has grown worse than its baseline. So the debt stays
 * visible and the creep is refused.
 *
 * `--write-baseline` records the current over-list as the baseline. Packaging (`scripts/`,
 * `bin/`), docs and tests are not measured: the rule is about the source the model writes,
 * which is the code realm (`docs/index.yaml#realms.code`).
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CODE_ROOTS = ['app', 'api', 'config', 'tools', 'utils', 'main.js'];
const BASELINE_PATH = path.join(root, 'scripts', 'comment-baseline.json');
// Ratios are floats and a file may round the same way twice; a hair of slack keeps the gate
// from failing on a rounding artefact while still refusing a real increase.
const TOLERANCE = 0.005;

function collect(dir) {
  const absolute = path.join(root, dir);
  if (!fs.existsSync(absolute)) return [];
  if (fs.statSync(absolute).isFile()) return absolute.endsWith('.js') ? [absolute] : [];
  return fs.readdirSync(absolute, { recursive: true })
    .map((name) => path.join(absolute, String(name)))
    .filter((file) => fs.statSync(file).isFile() && file.endsWith('.js'));
}

function readBaseline() {
  try {
    const parsed = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf-8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

const files = CODE_ROOTS.flatMap(collect);
const measured = files.map((file) => ({
  file: path.relative(root, file).split(path.sep).join('/'),
  ...measureComments(fs.readFileSync(file, 'utf-8')),
}));

const over = measured
  .filter((entry) => exceedsCommentRatio(entry, COMMENT_RATIO))
  .sort((a, b) => b.ratio - a.ratio);

const percent = (ratio) => `${Math.round(ratio * 100)}%`;

if (process.argv.includes('--write-baseline')) {
  const baseline = {};
  for (const entry of over) baseline[entry.file] = Number(entry.ratio.toFixed(4));
  fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`, 'utf-8');
  console.log(`wrote ${Object.keys(baseline).length} entries to ${path.relative(root, BASELINE_PATH)}`);
  process.exit(0);
}

const baseline = readBaseline();
const regressions = commentRegressions(over, baseline, TOLERANCE);

console.log(`comment budget: ${percent(COMMENT_RATIO)} of code lines (COMMENT_RATIO)`);
console.log(`measured ${measured.length} modules; ${over.length} over the budget, ${regressions.length} past the baseline\n`);

for (const entry of over) {
  const mark = regressions.includes(entry) ? '!' : ' ';
  console.log(`${mark} ${percent(entry.ratio).padStart(5)}  ${entry.file}  (${entry.commentLines} comment / ${entry.codeLines} code)`);
}

if (regressions.length > 0) {
  console.log('\nregressions (a file newly over the budget, or one that grew worse):');
  for (const entry of regressions) {
    const was = baseline[entry.file];
    console.log(`  ${entry.file}: ${was === undefined ? 'new' : `was ${percent(was)}`} -> ${percent(entry.ratio)}`);
  }
}

process.exitCode = regressions.length > 0 ? 1 : 0;
