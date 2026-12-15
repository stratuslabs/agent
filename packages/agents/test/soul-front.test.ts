import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CANCEL_TASK_TOOL_NAME,
  DEFAULT_FRONT_TOOLS,
  DELEGATE_TOOL_NAME,
  FRONT_TASK_TOOLS,
  formatSoul,
  MESSAGE_TASK_TOOL_NAME,
  frontToolEntries,
  parseSoul,
  SCHEDULE_AT_TOOL_NAME,
  SCHEDULE_CANCEL_TOOL_NAME,
  SCHEDULE_EVERY_TOOL_NAME,
  SCHEDULE_EXTEND_TOOL_NAME,
  SCHEDULE_LIST_TOOL_NAME,
  SCHEDULE_ON_TOOL_NAME,
  TASKS_TOOL_NAME,
} from '../src/index.ts';

const soulWith = (frontmatter: string): string => `---\nname: Ava\nmodel: claude-opus-5-5\n${frontmatter}---\n\nHi.\n`;

test('a front: block in the soul turns the front on, and optionally names its tools', () => {
  const soul = parseSoul(soulWith('front:\n  tools:\n    - fs.read\n    - "memory.recall"\ntools: ["*"]\n'));
  assert.deepEqual(soul.front, { tools: ['fs.read', 'memory.recall'] });
  assert.equal(soul.ignoredFront, undefined);
  // The keys after the block are the soul's own again.
  assert.deepEqual(soul.agent.tools, ['*']);
  assert.equal(soul.model, 'claude-opus-5-5');

  const inline = parseSoul(soulWith('front:\n    tools: [fs.read, memory.recall]  \n\n# a comment\nlistens: judge\n'));
  assert.deepEqual(inline.front, { tools: ['fs.read', 'memory.recall'] });
  assert.equal(inline.agent.listens, 'judge');

  // The block alone is enough: the front on the default quick set.
  for (const frontmatter of ['front:\n', 'front:\nlistens: judge\n', 'front:  # on\n  # tools: [fs.read]\n']) {
    assert.deepEqual(parseSoul(soulWith(frontmatter)).front, {}, frontmatter);
  }
});

test('a front: block from an older build still loads, its model and provider kept apart and never the front\'s', () => {
  const soul = parseSoul(soulWith('front:\n  model: claude-haiku-5-5\n  provider: anthropic\n  tools: [fs.read]\n'));
  assert.deepEqual(soul.front, { tools: ['fs.read'] });
  assert.deepEqual(soul.ignoredFront, { model: 'claude-haiku-5-5', provider: 'anthropic' });
  assert.equal(soul.model, 'claude-opus-5-5');
  assert.deepEqual(parseSoul(soulWith('front:\n  provider: anthropic\n')).ignoredFront, { provider: 'anthropic' });
  assert.deepEqual(parseSoul(soulWith('front:\n  model: m\n')).front, {});
});

test('a soul with no front: block has no front, so every turn runs as it did before the key existed', () => {
  assert.equal(parseSoul(soulWith('tools: [fs.read]\n')).front, undefined);
  assert.equal('front' in parseSoul('Just prose.'), false);
});

test('front: round-trips through the soul writer, an empty block, an empty tools list and an older block\'s keys included', () => {
  for (const frontmatter of [
    'front:\n',
    'front:\n  tools:\n    - fs.read\n    - message.send\n',
    'front:\n  tools: []\n',
    'front:\n  model: claude-haiku-5-5\n',
    'front:\n  model: claude-haiku-5-5\n  provider: anthropic\n  tools:\n    - fs.read\n',
    'front:\n  effort: low\n',
    'front:\n  effort: medium\n  tools:\n    - fs.read\n',
  ]) {
    const soul = parseSoul(soulWith(frontmatter));
    const reread = parseSoul(formatSoul(soul));
    assert.deepEqual(reread.front, soul.front, frontmatter);
    assert.deepEqual(reread, soul, frontmatter);
  }
  // An empty list is kept, not dropped: it is the task tools alone, and an
  // omitted one adds the quick set.
  assert.deepEqual(parseSoul(formatSoul(parseSoul(soulWith('front:\n  tools: []\n')))).front?.tools, []);
  // An older block's model stays in the file a rewrite leaves, since a
  // build from before this one refuses a front: without it.
  assert.match(formatSoul(parseSoul(soulWith('front:\n  model: claude-haiku-5-5\n'))), /^front:\n {2}model: claude-haiku-5-5$/m);
});

test('front: effort: is the effort a front turn runs at, apart from the agent\'s own', () => {
  const soul = parseSoul(soulWith('effort: high\nfront:\n  effort: low\n'));
  assert.deepEqual(soul.front, { effort: 'low' });
  assert.equal(soul.effort, 'high');
  assert.deepEqual(parseSoul(soulWith('front:\n  effort: medium\n  tools: [fs.read]\n')).front, { effort: 'medium', tools: ['fs.read'] });
  // Unset, a front turn runs at the agent's effort, as before the key existed.
  assert.equal(parseSoul(soulWith('effort: high\nfront:\n')).front?.effort, undefined);
  // Strict like the soul's own effort: a misspelled level would leave the
  // front at the agent's effort, the thing the key exists to change.
  assert.throws(
    () => parseSoul(soulWith('front:\n  effort: fast\n')),
    /Soul frontmatter front: effort: "fast" is not an effort level; use one of low, medium, high, xhigh, max\./,
  );
});

test('a field edit that leaves front: alone keeps it in the rewritten soul', () => {
  const soul = parseSoul(soulWith('front:\n  tools: [fs.read]\n'));
  const edited = formatSoul({ ...soul, agent: { ...soul.agent, skills: ['code-review'] } });
  assert.deepEqual(parseSoul(edited).front, { tools: ['fs.read'] });
});

test('a front: block that would load as something other than what it says is refused', () => {
  assert.throws(() => parseSoul(soulWith('front: claude-haiku-5-5\n')), /front: must be a block of indented lines/);
  // Strict like the rest of the soul: a misspelled tools list would load
  // as the default quick set.
  assert.throws(() => parseSoul(soulWith('front:\n  tool: [fs.write]\n')), /Unknown soul front: frontmatter key: "tool"/);
  assert.throws(
    () => parseSoul(soulWith('front:\n  tools: [a]\nfront:\n  tools: [b]\n')),
    /more than one front: block/,
  );
});

test('the front always holds the task tools, and the quick set unless front.tools replaces it', () => {
  // Held equal to the tools' own names, which the soul module can't import.
  assert.deepEqual(FRONT_TASK_TOOLS, [DELEGATE_TOOL_NAME, TASKS_TOOL_NAME, CANCEL_TASK_TOOL_NAME, MESSAGE_TASK_TOOL_NAME]);
  assert.deepEqual(frontToolEntries({}), [...FRONT_TASK_TOOLS, ...DEFAULT_FRONT_TOOLS]);
  assert.deepEqual(frontToolEntries({ tools: ['fs.write'] }), [...FRONT_TASK_TOOLS, 'fs.write']);
  assert.deepEqual(frontToolEntries({ tools: [] }), [...FRONT_TASK_TOOLS]);
  // No writes, shell or web by default.
  assert.equal(DEFAULT_FRONT_TOOLS.some((tool) => /write|edit|shell|web|browser/.test(tool)), false);
});

test('the quick set can set a one-shot reminder, list schedules and cancel one, but not start a recurring one', () => {
  // A person who asks for a reminder at 2pm gets one from the turn they
  // asked in, instead of a memory nothing ever reads back at 2pm.
  for (const name of [SCHEDULE_AT_TOOL_NAME, SCHEDULE_LIST_TOOL_NAME, SCHEDULE_CANCEL_TOOL_NAME]) {
    assert.ok(DEFAULT_FRONT_TOOLS.includes(name), name);
  }
  // Recurring schedules and event triggers are standing commitments: a soul
  // that wants them on its front names them in front.tools.
  for (const name of [SCHEDULE_EVERY_TOOL_NAME, SCHEDULE_ON_TOOL_NAME, SCHEDULE_EXTEND_TOOL_NAME]) {
    assert.equal(DEFAULT_FRONT_TOOLS.includes(name), false, name);
  }
});
