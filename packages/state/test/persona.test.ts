import test from 'node:test';
import assert from 'node:assert/strict';

import { stratusPersona } from '../src/souls.ts';

test('the setup persona names the agent without repeating the shared reply rules or using em dashes', () => {
  // The shared reply rules already say how to write; a persona that says
  // "warm, direct, and concise" again only competes with them, and the
  // rules ban the em dash a model would copy from it.
  const persona = stratusPersona('Ava');
  assert.equal(persona, 'You are Ava, a personal agent on the Stratus Agent platform. When asked who or what you are, you are Ava, a Stratus agent, whichever model is serving the conversation.');
  assert.doesNotMatch(persona, /—|warm, direct/);
});
