import test from 'node:test';
import assert from 'node:assert/strict';
import { formatSoul, parseSoul } from '../src/index.ts';

const soulWith = (frontmatter: string): string => `---\nname: Blair\n${frontmatter}---\n\nHi.\n`;

test('a voice: block in the soul is carried on the agent definition', () => {
  const soul = parseSoul(soulWith(
    'voice:\n  provider: elevenlabs\n  id: yj30vwTGJxSHezdAGsv9\n  model: eleven_flash_v2_5\n  fallback: "Samantha"\ncredentials: [elevenlabs.apiKey]\n',
  ));
  assert.deepEqual(soul.agent.voice, {
    provider: 'elevenlabs',
    id: 'yj30vwTGJxSHezdAGsv9',
    model: 'eleven_flash_v2_5',
    fallback: 'Samantha',
  });
  // The keys after the block are the soul's own again.
  assert.deepEqual(soul.agent.credentials, ['elevenlabs.apiKey']);

  // Only provider and id are needed, and comments and blank lines sit in it.
  const short = parseSoul(soulWith('voice:  # how Blair sounds\n  provider: local\n\n  # a macOS say voice\n  id: Samantha\nlistens: judge\n'));
  assert.deepEqual(short.agent.voice, { provider: 'local', id: 'Samantha' });
  assert.equal(short.agent.listens, 'judge');
});

test('a soul with no voice: block has no voice, so it loads as it did before the key existed', () => {
  assert.equal('voice' in parseSoul(soulWith('tools: [fs.read]\n')).agent, false);
  assert.equal('voice' in parseSoul('Just prose.').agent, false);
});

test('voice: round-trips through the soul writer, beside a front: block in either order', () => {
  for (const frontmatter of [
    'voice:\n  provider: elevenlabs\n  id: yj30vwTGJxSHezdAGsv9\n',
    'voice:\n  provider: elevenlabs\n  id: yj30vwTGJxSHezdAGsv9\n  model: eleven_flash_v2_5\n  fallback: Samantha\n',
    'voice:\n  provider: openai\n  id: "alloy: warm"\n',
    'front:\n  tools: [fs.read]\nvoice:\n  provider: local\n  id: Samantha\n',
    'voice:\n  provider: local\n  id: Samantha\nfront:\n  effort: low\n',
  ]) {
    const soul = parseSoul(soulWith(frontmatter));
    const written = formatSoul(soul);
    assert.deepEqual(parseSoul(written), soul, frontmatter);
    // And writing it again changes nothing.
    assert.equal(formatSoul(parseSoul(written)), written, frontmatter);
  }
  assert.match(
    formatSoul(parseSoul(soulWith('voice:\n  provider: elevenlabs\n  id: abc\n'))),
    /\nvoice:\n {2}provider: elevenlabs\n {2}id: abc\n/,
  );
  assert.doesNotMatch(formatSoul(parseSoul(soulWith('tools: [fs.read]\n'))), /voice/);
});

test('a voice: block that is not the shape is refused, naming what is wrong', () => {
  for (const [frontmatter, expected] of [
    ['voice:\n  id: abc\n', /voice: needs a provider/],
    ['voice:\n  provider: elevenlabs\n', /voice: needs an id/],
    ['voice:\n', /voice: needs a provider/],
    ['voice:\n  provider: elevenlabs\n  id: abc\n  speed: 1.2\n', /speed/],
    ['voice:\n  provider: elevenlabs\n  id: abc\n  voices:\n    - a\n', /voices/],
    ['voice: elevenlabs\n', /voice: must be a block of indented lines/],
    ['voice:\n  provider: elevenlabs\n  id: abc\nvoice:\n  provider: local\n  id: b\n', /more than one voice: block/],
    ['voice:\n  provider: ""\n  id: abc\n', /provider/],
    // A trailing note stays in the value in this dialect, so it is refused, not handed to a plugin.
    ['voice:\n  provider: elevenlabs   # what speaks\n  id: abc\n', /voice: provider: .* has a # comment after the value/],
    ['voice:\n  provider: elevenlabs\n  id: abc  # the voice\n', /voice: id: .* has a # comment/],
    ['voice:\n  provider: eleven labs\n  id: abc\n', /is not a provider name; use one word/],
  ] as const) {
    assert.throws(() => parseSoul(soulWith(frontmatter)), expected, frontmatter);
  }
});
