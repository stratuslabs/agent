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
