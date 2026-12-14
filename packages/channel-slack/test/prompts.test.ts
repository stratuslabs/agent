import test from 'node:test';
import assert from 'node:assert/strict';

import { approvalBlocks, credentialRequestBlocks, renderInvocation } from '../src/prompts.ts';

const EMOJI = '\u{1F600}';
const wellFormed = (text: string): boolean => (text as string & { isWellFormed(): boolean }).isWellFormed();

/** Every string in a block tree, as posted before JSON encoding. */
const stringsIn = (value: unknown): string[] =>
  typeof value === 'string'
    ? [value]
    : Array.isArray(value)
      ? value.flatMap(stringsIn)
      : value !== null && typeof value === 'object'
        ? Object.values(value).flatMap(stringsIn)
        : [];

test('an approval prompt cut across an emoji keeps it whole or leaves it out, in the notification and the blocks', () => {
  // The one-line summary is cut at 160: `{"command":"` is 12 units, so the
  // emoji takes units 159 and 160.
  const summary = renderInvocation({ command: `${'x'.repeat(147)}${EMOJI} and the rest` }).summary;
  assert.ok(wellFormed(summary), `summary holds half a character: ${JSON.stringify(summary.slice(-4))}`);
  assert.equal(summary, `{"command":"${'x'.repeat(147)}…`);

  // The call shown is cut at 1,400: `{\n  "command": "` is 16 units.
  const shown = renderInvocation({ command: `${'y'.repeat(1_383)}${EMOJI} and the rest` });
  assert.equal(shown.truncated, true);
  assert.ok(wellFormed(shown.detail!), `shown call holds half a character: ${JSON.stringify(shown.detail!.slice(-4))}`);
  assert.ok(shown.detail!.endsWith('y'));

  // The same cut on the escaped length, 2,900: `&` posts as five
  // characters, so the 16 units in front, 576 of them and three letters
  // come to 2,899, and the emoji's second half would be the 2,901st.
  const escaped = renderInvocation({ command: `${'&'.repeat(576)}aaa${EMOJI}${'z'.repeat(50)}` });
  assert.equal(escaped.truncated, true);
  assert.ok(wellFormed(escaped.detail!), `escaped call holds half a character: ${JSON.stringify(escaped.detail!.slice(-4))}`);
  assert.ok(escaped.detail!.endsWith('aaa'));

  // The review posture's note is cut at 300.
  const blocks = approvalBlocks('Ava', 'shell.run', 'high', 'req-1', { command: 'ls' }, undefined, true, undefined, `${'r'.repeat(299)}${EMOJI} more`);
  for (const text of stringsIn(blocks)) {
    assert.ok(wellFormed(text), `a block holds half a character: ${JSON.stringify(text.slice(-40))}`);
  }
  assert.match(JSON.stringify(blocks), new RegExp(`"Review: ${'r'.repeat(299)}"`));
});

test('a credential form cut across an emoji keeps it whole or leaves it out', () => {
  // The reason is cut at 300 and where it was asked from at 40.
  const blocks = credentialRequestBlocks(
    'Ava',
    'github.token',
    'agent',
    `${'w'.repeat(299)}${EMOJI} more`,
    'cred-1',
    false,
    undefined,
    `${'k'.repeat(39)}${EMOJI}more`,
  );
  for (const text of stringsIn(blocks)) {
    assert.ok(wellFormed(text), `a block holds half a character: ${JSON.stringify(text.slice(-40))}`);
  }
  const posted = JSON.stringify(blocks);
  assert.ok(posted.includes(`${'w'.repeat(299)}…`), 'the reason is cut before the emoji');
  assert.ok(posted.includes(`Asked from a ${'k'.repeat(39)}… conversation`), 'where it was asked from is cut before the emoji');
});
