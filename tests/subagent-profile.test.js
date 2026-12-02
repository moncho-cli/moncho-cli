import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  resolveProfile,
  profileMessage,
  isProfileName,
  profileStem,
  boundProfileText,
  listShippedProfiles,
  MAX_PROFILE_CHARS,
} from '../utils/subagent-profile.js';
import { createSubAgentService } from '../app/subagent-service.js';

/**
 * The `PROFILE.md` library (`utils/subagent-profile.js`, `docs/context/subagents`).
 *
 * A spawn names a profile and the child runs under it; anything missing or unreadable is
 * silence, never Moncho's prompt. What this file proves is the resolution order (project
 * overrides shipped), the two safety rules (the name is one sanitised segment, the text is
 * bounded) and the absence rule the runtime already depends on.
 */

/** A scratch project with its own `.moncho/profiles/`. */
function scratchProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-profiles-'));
  const dir = path.join(root, 'profiles');
  fs.mkdirSync(dir, { recursive: true });
  return {
    root,
    dir,
    write: (name, text) => fs.writeFileSync(path.join(dir, `${name}.md`), text, 'utf-8'),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

/** A scratch "shipped" directory, so the installed set is not what the test exercises. */
function scratchShipped() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'moncho-shipped-'));
  return {
    dir: root,
    write: (name, text) => fs.writeFileSync(path.join(root, `${name}.md`), text, 'utf-8'),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test('a name is one sane path segment, and traversal is refused', () => {
  assert.equal(isProfileName('investigator'), true);
  assert.equal(isProfileName('my-profile_2'), true);
  assert.equal(isProfileName('../secret'), false);
  assert.equal(isProfileName('a/b'), false);
  assert.equal(isProfileName('a\\b'), false);
  assert.equal(isProfileName(''), false);
  assert.equal(isProfileName('  '), false);
});

test('a name and its .md spelling are one profile', () => {
  assert.equal(profileStem('investigator'), 'investigator');
  assert.equal(profileStem('Investigator.MD'), 'investigator');
});

test('the project profile wins over the shipped one of the same name', () => {
  const project = scratchProject();
  const shipped = scratchShipped();
  try {
    shipped.write('investigator', 'SHIPPED investigator');
    project.write('investigator', 'PROJECT investigator');
    const text = resolveProfile('investigator', { projectDir: project.dir, shippedDir: shipped.dir });
    assert.equal(text, 'PROJECT investigator', 'the project overrides the shipped profile');
  } finally {
    project.cleanup();
    shipped.cleanup();
  }
});

test('a name that only the shipped set has resolves to the shipped profile', () => {
  const project = scratchProject();
  const shipped = scratchShipped();
  try {
    shipped.write('verifier', 'SHIPPED verifier');
    const text = resolveProfile('verifier', { projectDir: project.dir, shippedDir: shipped.dir });
    assert.equal(text, 'SHIPPED verifier');
  } finally {
    project.cleanup();
    shipped.cleanup();
  }
});

test('a missing, empty or unreadable profile is silence, never an error', () => {
  const project = scratchProject();
  const shipped = scratchShipped();
  try {
    project.write('empty', '   ');
    assert.equal(resolveProfile('nope', { projectDir: project.dir, shippedDir: shipped.dir }), '');
    assert.equal(resolveProfile('empty', { projectDir: project.dir, shippedDir: shipped.dir }), '');
    assert.equal(resolveProfile('../etc/passwd', { projectDir: project.dir, shippedDir: shipped.dir }), '');
    assert.equal(profileMessage('nope', { projectDir: project.dir, shippedDir: shipped.dir }), null);
  } finally {
    project.cleanup();
    shipped.cleanup();
  }
});

test('a project profile cannot be read from outside the workspace', () => {
  // The project directory goes through the same sandbox a tool path does, so a traversal
  // name resolves to nothing rather than to a file above the tree.
  assert.equal(resolveProfile('x/y'), '');
});

test('a runaway profile is cut and the cut is stated, not silent', () => {
  const long = 'A'.repeat(MAX_PROFILE_CHARS + 500);
  const bounded = boundProfileText(long);
  assert.equal(bounded.truncated, true);
  assert.ok(bounded.text.length > MAX_PROFILE_CHARS, 'the marker is appended after the cut');
  assert.match(bounded.text, /longer than the \d+ characters/);
  // A profile inside the bound is returned whole and never marked.
  assert.deepEqual(boundProfileText('short'), { text: 'short', truncated: false });
});

test('profileMessage hands back a system message, which is the shape the runtime adds', () => {
  const project = scratchProject();
  const shipped = scratchShipped();
  try {
    project.write('scout', 'You scout.');
    assert.deepEqual(
      profileMessage('scout', { projectDir: project.dir, shippedDir: shipped.dir }),
      { role: 'system', content: 'You scout.' },
    );
  } finally {
    project.cleanup();
    shipped.cleanup();
  }
});

test('the shipped set is discoverable and really on disk', () => {
  const names = listShippedProfiles();
  assert.ok(names.includes('investigator'), 'the investigator profile ships');
  assert.ok(names.includes('verifier'), 'the verifier profile ships');
  // And each one really resolves to text, so "ships" is not just a filename.
  assert.notEqual(resolveProfile('investigator'), '');
  assert.notEqual(resolveProfile('verifier'), '');
});

test('a named profile reaches the child as its own system prompt, and a bogus name is silence', async () => {
  let seen = null;
  const service = createSubAgentService({
    callModel: async (messages) => { seen = messages; return { message: { content: 'ok' } }; },
    getTools: () => [],
  });
  await service.run({ questions: ['q?'], profile: 'investigator' });
  const system = seen.filter((m) => m.role === 'system');
  assert.equal(system.length, 1, 'exactly one system message: the profile');
  assert.match(system[0].content, /investigation sub-agent/i);
  assert.ok(!/Moncho/.test(system[0].content), 'the child never answers as Moncho');

  let bogus = null;
  const service2 = createSubAgentService({
    callModel: async (messages) => { bogus = messages; return { message: { content: 'ok' } }; },
    getTools: () => [],
  });
  await service2.run({ questions: ['q?'], profile: 'no-such-profile-xyz' });
  assert.equal(bogus.filter((m) => m.role === 'system').length, 0, 'an unknown name adds no system prompt');
});
