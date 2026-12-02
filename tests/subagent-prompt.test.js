import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

/**
 * The sub-agent preference as the *model* is told it (`docs/context/subagents`).
 *
 * A sub-agent is worth having only if the model reaches for it on its own judgement: the
 * tool is advertised and enforced in code (`tools/investigate.js`,
 * `tests/investigate-tool.test.js`), but *when to prefer it* is a decision nothing can
 * enforce — it is the model's, and the only place it is taught is the prompt that travels
 * with every call.
 *
 * `config/prompt.md` is not a document of this repository but the system prompt of every
 * install, so it cannot be linked as code. This suite is how the contract is held instead,
 * the way `tests/edit-prompt-contract.test.js` holds §3.4 and `tests/call-pulse.test.js`
 * holds §9: it reads the section and fails if it stops naming the tool the model can really
 * reach, the judgement it is asked to make, or if it starts describing the machinery the
 * model cannot see or operate.
 */

const PROMPT_PATH = new URL('../config/prompt.md', import.meta.url);

/** The section of the prompt that carries the rule, or '' when it is gone. */
function readRule(prompt) {
  const start = prompt.indexOf('#### 4.2');
  if (start === -1) return '';
  return prompt.slice(start, prompt.indexOf('### 5.', start));
}

test('the shipped prompt makes a sub-agent the preferred way to answer a search', () => {
  const prompt = fs.readFileSync(PROMPT_PATH, 'utf-8');
  const section = readRule(prompt);

  assert.ok(section.length > 0, 'the prompt still carries the sub-agent rule');
  assert.match(section, /`investigate`/, 'it names the tool the model can actually reach');
  assert.match(section, /preferred/i, 'it states the preference, not a mere option');
  assert.match(section, /yourself|your own judgement|you decide/i, 'the choice is the model\'s own');
});

test('the rule is stated as something the model can act on', () => {
  const section = readRule(fs.readFileSync(PROMPT_PATH, 'utf-8'));

  // The arguments the tool really takes: a misspelled one is a rule around a call the
  // model cannot make.
  assert.match(section, /`question`/, 'it names the single-question argument');
  assert.match(section, /`questions`/, 'and the fan-out argument');
  assert.match(section, /`profile`/, 'and the role argument');
  assert.match(section, /fan-out/i, 'it says when the fan-out is the right shape');
  // The one property that decides what may be delegated: a child only reads.
  assert.match(section, /cannot write|only reads|read-only/i, 'it says a child never writes');
  assert.match(section, /edit/i, 'and points the change back at the conversation');
});

test('the rule carries the behaviour, not the machinery', () => {
  // The model cannot read `SUBAGENT_MAX_INFLIGHT`, cannot see the pinned block's
  // bookkeeping and cannot operate the pool, so naming any of it is text spent for
  // nothing — the same line §9's pulse rule draws.
  const section = readRule(fs.readFileSync(PROMPT_PATH, 'utf-8'));

  for (const machinery of [/SUBAGENT_MAX_INFLIGHT/, /SUBAGENT_MAX_MODEL_CALLS/, /createSubAgentPool/, /ContextWindow/, /prompt cache/i]) {
    assert.doesNotMatch(section, machinery, `the section must not describe ${machinery}`);
  }
});

test('the preference is bounded, so it does not invite a sub-agent for everything', () => {
  const section = readRule(fs.readFileSync(PROMPT_PATH, 'utf-8'));
  // A preference that read as "always spawn one" would cost more than it saves: the rule
  // has to leave a one-call answer cheaper, and it must keep exact reads for edits.
  assert.match(section, /one call|settle in one call|directly/i, 'a one-call answer stays direct');
  assert.match(section, /bytes you are about to act on|to \*{0,2}edit\*{0,2}|read-before-edit|§3\.4/i, 'reading to edit stays exact');
});
