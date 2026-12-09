import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

/**
 * The configurable comment budget.
 *
 * A comment says why, never what (CONTRIBUTING.md §Style), and the failure this guards
 * against is drift: a model reads its own long comments and writes longer ones. The ratio
 * is the one the *model* follows, so it has to reach the model — which means it is rendered
 * into the agent prompt. These cases prove:
 *
 *  - the value is **normalised** like every other knob (a broken value can never remove the
 *    ceiling), accepting a fraction, a percentage and a percentage with the sign;
 *  - the **measurement** is honest: a comment-only line counts as comment, a line with code
 *    counts as code even when it ends in a comment, and blank lines count as neither;
 *  - the rendering puts the configured ratio into the prompt, replaces **every** occurrence,
 *    and leaves a prompt with no placeholder byte-for-byte unchanged;
 *  - a placeholder that **survived** the rendering is reported;
 *  - the **shipped** prompt renders to the configured ratio — the prompt file and the
 *    configuration cannot drift apart — and the provider is sent the rendered text.
 *
 * The environment is set **before** the first import, because `config/constants.js` reads
 * it at module load and the module cache would keep the first value. The file is therefore
 * imported dynamically below.
 */

const requests = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();

// The configured ratio for this file: a percentage, so the "50 and 50% mean the same" rule
// is exercised, and a value that is not the default so "the configured one wins" is provable.
const CONFIGURED = '30%';
process.env.COMMENT_RATIO = CONFIGURED;
process.env.OPENAI_BASE_URL = `http://127.0.0.1:${port}/v1/chat/completions`;
process.env.OPENAI_MODEL = 'stub-model';

const {
  COMMENT_RATIO_PLACEHOLDER,
  COMMENT_PLACEHOLDERS,
  normalizeCommentRatio,
  measureComments,
  exceedsCommentRatio,
  commentRegressions,
  renderCommentRatio,
  unresolvedCommentPlaceholders,
} = await import('../utils/comment-budget.js');
const { COMMENT_RATIO, COMMENT_RATIO_DEFAULT } = await import('../config/constants.js');
const { callOllama } = await import('../api/ollama.js');

test.after(() => server.close());

test('the ratio is normalised, and a broken value falls back to the default', () => {
  // The three shapes an env file writes, all meaning the same.
  assert.equal(normalizeCommentRatio(0.5), 0.5);
  assert.equal(normalizeCommentRatio('0.5'), 0.5);
  assert.equal(normalizeCommentRatio('50'), 0.5);
  assert.equal(normalizeCommentRatio('50%'), 0.5);
  assert.equal(normalizeCommentRatio('  30%  '), 0.3);

  // Anything else falls back to the default: the ceiling can never be removed by a typo.
  for (const broken of ['', '   ', '0', '-1', 'many', 'NaN', '150%', null, undefined, {}]) {
    assert.equal(normalizeCommentRatio(broken), COMMENT_RATIO_DEFAULT, `${JSON.stringify(broken)} must fall back`);
  }

  // A fallback that is itself broken still lands on the default.
  assert.equal(normalizeCommentRatio('broken', 'also broken'), COMMENT_RATIO_DEFAULT);
  assert.equal(normalizeCommentRatio('broken', '40%'), 0.4);
});

test('a measurement counts comment lines and code lines, never a trailing comment as comment', () => {
  const source = [
    '// a why-comment',
    'const a = 1; // a trailing remark is still code',
    '',
    '/* a block',
    '   comment */',
    'const b = 2;',
  ].join('\n');

  const measured = measureComments(source);
  assert.equal(measured.commentLines, 3, 'two // lines and the two-line block count as three');
  assert.equal(measured.codeLines, 2, 'the two statements are the code');
  assert.equal(measured.ratio, 1.5);

  // Blank lines are neither, and an empty file is a ratio of zero rather than Infinity.
  assert.deepEqual(measureComments(''), { commentLines: 0, codeLines: 0, ratio: 0 });
  assert.deepEqual(measureComments('\n\n  \n'), { commentLines: 0, codeLines: 0, ratio: 0 });
});

test('a file over the configured ratio is flagged, one under it is not', () => {
  const heavy = '// one\n// two\n// three\nconst a = 1;\n';
  const light = '// one\nconst a = 1;\nconst b = 2;\nconst c = 3;\n';

  assert.equal(exceedsCommentRatio(measureComments(heavy), 0.5), true);
  assert.equal(exceedsCommentRatio(measureComments(light), 0.5), false);
  // The default is used when no ratio is passed.
  assert.equal(exceedsCommentRatio(measureComments(heavy)), true);
});

test('the ratchet fails only on a regression, not on pre-existing debt', () => {
  const baseline = { 'app/big.js': 3.0, 'app/ok.js': 0.2 };
  const measured = [
    { file: 'app/big.js', ratio: 3.0 },
    { file: 'app/worse.js', ratio: 2.5 },
    { file: 'app/new.js', ratio: 1.2 },
  ];

  const regressions = commentRegressions(measured, baseline);
  assert.deepEqual(regressions.map((entry) => entry.file), ['app/worse.js', 'app/new.js']);
  assert.equal(regressions[0].was, null, 'a file the baseline never saw is new');

  // A file at its baseline is not a regression, and a hair of rounding is absorbed.
  assert.deepEqual(commentRegressions([{ file: 'app/big.js', ratio: 3.001 }], baseline), []);
  assert.equal(commentRegressions([{ file: 'app/big.js', ratio: 3.2 }], baseline).length, 1);

  // No baseline means everything over is new, which is the first run's honest reading.
  assert.equal(commentRegressions(measured, {}).length, 3);
});

test('the prompt carries the configured ratio', () => {
  const rendered = renderCommentRatio('keep comment lines under {{COMMENT_RATIO}} of code lines', { ratio: 0.4 });
  assert.equal(rendered, 'keep comment lines under 40% of code lines');
});

test('a prompt with no placeholder is returned unchanged', () => {
  const prompt = 'a rule that needs no number at all';
  assert.equal(renderCommentRatio(prompt, { ratio: 0.25 }), prompt);
});

test('every occurrence of a placeholder is replaced', () => {
  const rendered = renderCommentRatio('{{COMMENT_RATIO}} and again {{COMMENT_RATIO}}', { ratio: 0.2 });
  assert.equal(rendered, '20% and again 20%');
});

test('a placeholder that survived the rendering is reported', () => {
  assert.deepEqual(unresolvedCommentPlaceholders('all rendered'), []);
  assert.deepEqual(unresolvedCommentPlaceholders(`still ${COMMENT_RATIO_PLACEHOLDER} here`), [COMMENT_RATIO_PLACEHOLDER]);
  assert.deepEqual(COMMENT_PLACEHOLDERS, [COMMENT_RATIO_PLACEHOLDER]);
});

test('the shipped prompt renders to the configured ratio, and the limit is 100%', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const prompt = fs.readFileSync(path.join(process.cwd(), 'config', 'prompt.md'), 'utf-8');

  // The shipped prompt carries the placeholder, and no literal number that could drift.
  assert.ok(prompt.includes(COMMENT_RATIO_PLACEHOLDER), 'the prompt must carry the placeholder');

  // Rendered with the configured value, it carries the configured percentage and no
  // placeholder survives.
  const rendered = renderCommentRatio(prompt, { ratio: COMMENT_RATIO });
  assert.ok(rendered.includes('30%'), 'the configured ratio must reach the prompt');
  assert.deepEqual(unresolvedCommentPlaceholders(rendered), []);

  // The default is 1.0, so an unconfigured install says 100%.
  assert.equal(COMMENT_RATIO_DEFAULT, 1);
  assert.ok(renderCommentRatio(prompt, { ratio: COMMENT_RATIO_DEFAULT }).includes('100%'));
});

test('the provider sends the rendered prompt, not the placeholder', async () => {
  requests.length = 0;
  await callOllama([{ role: 'user', content: 'hi' }], [], { isStreaming: false });

  assert.ok(requests.length >= 1, 'the stub provider must have been called');
  const system = requests[0].messages.find((message) => message.role === 'system');
  assert.ok(system, 'the request must carry a system prompt');
  assert.ok(system.content.includes('30%'), 'the configured ratio must be in the system prompt');
  assert.ok(!system.content.includes(COMMENT_RATIO_PLACEHOLDER), 'no placeholder may reach the provider');
});
