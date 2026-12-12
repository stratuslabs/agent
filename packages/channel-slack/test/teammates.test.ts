import test from 'node:test';
import assert from 'node:assert/strict';

import { addressTeammates } from '../src/teammates.ts';

const team: Array<[string, string]> = [['blair', 'U-BLAIR'], ['Quinn', 'U-QUINN'], ['nova-2', 'U-NOVA']];
const address = (text: string): string => addressTeammates(text, team, 'ava');

test('@Name anywhere becomes a real mention of that teammate, in any case', () => {
  assert.equal(address('Done. @Blair can you check the board?'), 'Done. <@U-BLAIR> can you check the board?');
  assert.equal(address('@quinn and @QUINN'), '<@U-QUINN> and <@U-QUINN>');
  assert.equal(address('(@blair) and "@Nova-2", @blair\'s card.'), '(<@U-BLAIR>) and "<@U-NOVA>", <@U-BLAIR>\'s card.');
});

test('a message that starts with "Name," addresses that teammate', () => {
  assert.equal(address('Blair, the release PR is green.'), '<@U-BLAIR>, the release PR is green.');
  assert.equal(address('  quinn, can you restart HQ?'), '  <@U-QUINN>, can you restart HQ?');
});

test('a name later in the message, or at the start without a comma, stays as written', () => {
  for (const text of [
    'I asked Blair, and she said yes.',
    'Thanks.\n\nBlair, over to you.',
    'Blair said yes.',
    'Blair: over to you.',
    'Ask blair about it.',
  ]) {
    assert.equal(address(text), text);
  }
});

test('code, links, existing mentions, addresses and longer words stay as written', () => {
  for (const text of [
    'Run `@blair` there.',
    '```\nBlair, hi @blair\n```',
    'See [@blair](https://example.com/@blair) and <https://example.com|@blair>.',
    'Already tagged: <@U-BLAIR>, <@U-OTHER|blair>.',
    'Mail blair@example.com or https://example.com/?who=@blair.',
    '@blairs and @blair_bot and @quinny and @nova-2x',
    '| who |\n| --- |\n| @blair |',
  ]) {
    assert.equal(address(text), text);
  }
});

test('a link stays as written however its label is spelled, as long as the renderer reads it as a link', () => {
  for (const text of [
    'See [Review `items[0]` with @blair](https://example.com).',
    '[`a]` then @quinn](https://example.com/x) and [**@blair**](mailto:b@example.com)',
  ]) {
    assert.equal(address(text), text);
  }
});

test('brackets the renderer does not read as a link leave the name in them addressed', () => {
  assert.equal(address('[@blair](not a link) and [] (@quinn)'), '[<@U-BLAIR>](not a link) and [] (<@U-QUINN>)');
});

test('a table stays as written in every form the table renderer reads', () => {
  for (const text of [
    'Owner | Status\n--- | ---\n@blair | Ready',
    '@blair | Status\n:-- | --:\nx | y',
    '| Owner | Status |\n| --- | --- |\n| @quinn | Ready |\nBlair said yes.',
    '> Owner | Status\n> --- | ---\n> @blair | Ready',
  ]) {
    assert.equal(address(text), text);
  }
});

test('a line that only starts with a pipe is not a table, so a name in it is still addressed', () => {
  assert.equal(address('| @blair can you look?'), '| <@U-BLAIR> can you look?');
});

// CPU time this process has used, in ms. The timing guards below measure
// with it, not the clock: wall time also counts the time other processes hold
// the CPU, so a loaded machine failed them with no regression.
const cpuNow = (): number => {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1_000;
};

// Each of these made one of the protected-range patterns backtrack from every
// start position: seconds on a reply of a few tens of thousands of characters.
test('crafted brackets, link openers and dotted words are read in linear time', () => {
  for (const filler of ['['.repeat(60_000), '[]('.repeat(20_000), 'a.'.repeat(30_000)]) {
    const started = cpuNow();
    assert.equal(address(`${filler} @blair`), `${filler} <@U-BLAIR>`);
    const elapsed = cpuNow() - started;
    assert.ok(elapsed < 1_000, `${JSON.stringify(filler.slice(0, 6))}… took ${Math.round(elapsed)} ms`);
  }
});

test('a name that goes on into a domain is an address, whatever comes before the @', () => {
  for (const text of ['Mail alerts+@blair.ai or ops.-@Quinn.example.com.', 'Write to =@blair.co.uk']) {
    assert.equal(address(text), text);
  }
  assert.equal(address('Ask @blair. Then @quinn.\n@nova-2.'), 'Ask <@U-BLAIR>. Then <@U-QUINN>.\n<@U-NOVA>.');
  assert.equal(address('Thanks @blair...'), 'Thanks <@U-BLAIR>...');
});

test('code that starts the message leaves the opening name alone', () => {
  assert.equal(address('`Blair`, the variable, is unset.'), '`Blair`, the variable, is unset.');
});

test('the posting agent never tags itself, and only teammates are names', () => {
  assert.equal(addressTeammates('Ava, note to self: @ava and @Ava.', [['ava', 'U-AVA'], ['blair', 'U-BLAIR']], 'ava'), 'Ava, note to self: @ava and @Ava.');
  assert.equal(address('@dylan and @here, Dylan, hi'), '@dylan and @here, Dylan, hi');
});

test('the first teammate listed under a name wins it', () => {
  assert.equal(addressTeammates('@blair', [['blair', 'U-FIRST'], ['Blair', 'U-SECOND']], 'ava'), '<@U-FIRST>');
});

test('the longer of two names that share a start is the one meant', () => {
  assert.equal(addressTeammates('@nova-2 and @nova', [['nova', 'U-NOVA'], ['nova-2', 'U-NOVA2']], 'ava'), '<@U-NOVA2> and <@U-NOVA>');
});

test('with no teammates, nothing changes', () => {
  assert.equal(addressTeammates('Blair, @blair', [], 'ava'), 'Blair, @blair');
});
