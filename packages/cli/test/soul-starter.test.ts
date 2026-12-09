import './home-guard.ts';
import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_SOUL_STARTER } from '../src/commands/setup.ts';

test('a new soul starts with a persona that leaves reply style to the shared rules', () => {
  assert.doesNotMatch(DEFAULT_SOUL_STARTER, /Answer first|keep replies short|—/);
  assert.match(DEFAULT_SOUL_STARTER, /memory\.remember/);
  assert.match(DEFAULT_SOUL_STARTER, /memory\.recall/);
});
