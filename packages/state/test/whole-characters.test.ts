import test from 'node:test';
import assert from 'node:assert/strict';

import { personaSnippet, probeProviderModel } from '../src/index.ts';

test('an agent list cuts a long persona line between characters, never through an emoji', () => {
  // 77 characters are kept; the 77th is the first half of an emoji.
  const snippet = personaSnippet(`${'x'.repeat(76)}🙂 and a persona that runs on past one row`);
  assert.equal(snippet, `${'x'.repeat(76)}…`);
  assert.equal(personaSnippet(`${'x'.repeat(100)}`), `${'x'.repeat(77)}…`, 'plain text is cut where it always was');
});

test('a model check cuts a long provider error between characters, never through an emoji', async () => {
  // 199 characters of the provider's message are kept; the 199th is the
  // first half of an emoji.
  const message = `${'x'.repeat(198)}🙂 and the rest of a long refusal`;
  const fetchImpl = (async () => new Response(JSON.stringify({ error: { type: 'invalid_request_error', message } }), {
    status: 400,
    headers: { 'content-type': 'application/json' },
  })) as typeof fetch;
  const verdict = await probeProviderModel('anthropic', 'sk-ant-test', 'claude-test', 'http://127.0.0.1:9', fetchImpl);
  assert.equal(verdict.status, 'refused');
  assert.equal(verdict.detail, `HTTP 400: ${'x'.repeat(198)}…`);
});
