import test from 'node:test';
import assert from 'node:assert/strict';

import { transcriptEntry, wholeCharactersUpTo, type Message } from '../src/index.ts';

const EMOJI = '\u{1F600}';
const wellFormed = (text: string): boolean => (text as string & { isWellFormed(): boolean }).isWellFormed();

test('wholeCharactersUpTo keeps at most the given length and never half a character', () => {
  assert.equal(wholeCharactersUpTo('abcdef', 3), 'abc');
  assert.equal(wholeCharactersUpTo('abc', 3), 'abc');
  assert.equal(wholeCharactersUpTo('abc', 10), 'abc');
  assert.equal(wholeCharactersUpTo('abc', 0), '');
  // The emoji is two UTF-16 units at 2 and 3: a cut at 3 would keep its
  // first half, so it stops before the emoji instead.
  assert.equal(wholeCharactersUpTo(`ab${EMOJI}cd`, 3), 'ab');
  assert.equal(wholeCharactersUpTo(`ab${EMOJI}cd`, 4), `ab${EMOJI}`);
  assert.equal(wholeCharactersUpTo(`ab${EMOJI}cd`, 2), 'ab');
  assert.equal(wholeCharactersUpTo(EMOJI, 1), '');
  // Accented and CJK characters are one unit each, and stay whole as they are.
  assert.equal(wholeCharactersUpTo('héllo', 2), 'hé');
  assert.equal(wholeCharactersUpTo('日本語', 2), '日本');
});

test('a message cut for a summary or memory request never ends in half an emoji', () => {
  const now = new Date().toISOString();
  // Each limit lands on the second unit of the emoji: the message at 4,000,
  // a tool's result at 2,000 and a tool call's input at 500 characters.
  const user: Message = { id: 'u', role: 'user', content: `${'a'.repeat(3_999)}${EMOJI}${'b'.repeat(50)}`, createdAt: now };
  const assistant: Message = {
    id: 'a',
    role: 'assistant',
    content: `${'a'.repeat(3_999)}${EMOJI}${'b'.repeat(50)}`,
    createdAt: now,
    // JSON.stringify of the input adds `{"q":"` (6 units) in front.
    toolCalls: [{ id: 'c', toolName: 'web.search', input: { q: `${'q'.repeat(493)}${EMOJI}${'r'.repeat(50)}` } }],
  };
  const tool: Message = {
    id: 't',
    role: 'tool',
    content: '',
    createdAt: now,
    // A string result is shown quoted, so the quote takes the first unit.
    toolResult: { callId: 'c', toolName: 'web.search', ok: true, output: `${'o'.repeat(1_998)}${EMOJI}${'p'.repeat(50)}` },
  };
  const system: Message = { id: 's', role: 'system', content: `${'s'.repeat(3_999)}${EMOJI}${'t'.repeat(50)}`, createdAt: now };
  for (const message of [user, assistant, tool, system]) {
    const entry = transcriptEntry(message);
    assert.ok(wellFormed(entry), `${message.role} entry holds half a character: ${JSON.stringify(entry.slice(-80))}`);
    assert.match(entry, /… \[\d+ more characters\]/, `${message.role} entry says it was cut`);
  }
  // What was dropped is counted: the emoji's two units plus what followed.
  assert.match(transcriptEntry(user), /a… \[52 more characters\]/);
});
