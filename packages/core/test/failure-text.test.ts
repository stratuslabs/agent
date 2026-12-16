import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AgentRunner,
  EventBus,
  HostRefusalError,
  InMemorySessionStore,
  presentableFailureText,
  type ModelProvider,
  type StratusEvent,
} from '../src/index.ts';

const AGENT = { id: 'failing', name: 'Failing' };

// What a gateway or tunnel in front of a model endpoint answers with when
// the endpoint is down: a whole page, most of it styles and markup.
const PROXY_PAGE = `<!DOCTYPE html>
<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->
<!--[if gt IE 8]><!--> <html class="no-js" lang="en-US"> <!--<![endif]-->
<head>
<title>llm.example.com |
  502: Bad gateway</title>
<style>
${Array.from({ length: 80 }, (_, i) => `.row-${i} { margin: ${i}px 0; }`).join('\n')}
</style>
</head>
<body><h1>Bad gateway <span>Error code 502</span></h1><p>The web server reported a bad gateway error.</p></body>
</html>
`;

class ProviderStatusError extends Error {
  readonly status = 502;
}

const failingWith = (error: unknown): ModelProvider => ({
  name: 'failing',
  async generate() {
    throw error;
  },
});

const failureSink = (bus: EventBus): Array<Extract<StratusEvent, { type: 'session.failed' }>> => {
  const failures: Array<Extract<StratusEvent, { type: 'session.failed' }>> = [];
  bus.subscribe((event) => {
    if (event.type === 'session.failed') {
      failures.push(event);
    }
  });
  return failures;
};

test('a proxy\'s HTML error page reaches the person as its title, in the thrown error, lastError and session.failed', async () => {
  const store = new InMemorySessionStore();
  const bus = new EventBus();
  const failures = failureSink(bus);
  const thrown = new ProviderStatusError(`502 ${PROXY_PAGE}`);
  const runner = new AgentRunner({ provider: failingWith(thrown), store, bus });

  const shown = '502 [an HTML page titled "llm.example.com | 502: Bad gateway"]';
  await assert.rejects(
    () => runner.run({ sessionId: 'html-1', agent: AGENT, userMessage: 'hello' }),
    (error: unknown) => {
      // The same error, so its class still says what failed.
      assert.equal(error, thrown);
      assert.equal((error as Error).message, shown);
      return true;
    },
  );
  assert.equal((await store.get('html-1'))?.lastError, shown);
  assert.deepEqual(failures.map((event) => event.error), [shown]);
});

test('an over-long failure is cut in the middle, keeping how it starts and how it ends', async () => {
  // A harness that dies puts all of its stderr in the error, and the fatal
  // line is usually the last one.
  const stderr = Array.from({ length: 400 }, (_, i) => `WARN retrying request ${i}`).join('\n');
  const message = `Codex Exec exited with code 1: ${stderr}\nERROR fatal: the model is not available`;
  const store = new InMemorySessionStore();
  const runner = new AgentRunner({ provider: failingWith(new Error(message)), store });

  await assert.rejects(
    () => runner.run({ sessionId: 'long-1', agent: AGENT, userMessage: 'hello' }),
    (error: Error) => {
      assert.ok(error.message.length <= 2_000, `${error.message.length} characters`);
      assert.ok(error.message.startsWith('Codex Exec exited with code 1: WARN retrying request 0'), error.message.slice(0, 80));
      assert.ok(error.message.endsWith('ERROR fatal: the model is not available'), error.message.slice(-80));
      assert.match(error.message, / … \[\d[\d,]* characters cut\] … /);
      return true;
    },
  );
  assert.ok(((await store.get('long-1'))?.lastError ?? '').length <= 2_000);
});

test('a short failure and a refusal read exactly as they were thrown', async () => {
  const bus = new EventBus();
  const failures = failureSink(bus);
  await assert.rejects(
    () => new AgentRunner({ provider: failingWith(new Error('429 rate limited <b>slow down</b>')), bus })
      .run({ sessionId: 'short-1', agent: AGENT, userMessage: 'hello' }),
    (error: Error) => error.message === '429 rate limited <b>slow down</b>',
  );
  await assert.rejects(
    () => new AgentRunner({ provider: failingWith(new HostRefusalError('The daily budget is spent.')), bus })
      .run({ sessionId: 'short-2', agent: AGENT, userMessage: 'hello' }),
    (error: Error) => error instanceof HostRefusalError && error.message === 'The daily budget is spent.',
  );
  assert.deepEqual(failures.map((event) => [event.error, event.refused]), [
    ['429 rate limited <b>slow down</b>', undefined],
    ['The daily budget is spent.', true],
  ]);
});

test('secrets are masked before the cut, so a cut cannot leave half of one showing', async () => {
  const secret = 'sk-live-0123456789abcdef0123456789abcdef';
  // Placed across where the cut falls, so cutting first would leave its
  // start in the text, where masking could no longer find it.
  const filler = 'x'.repeat(1_540);
  const message = `${filler} ${secret} ${'y'.repeat(3_000)}`;
  const store = new InMemorySessionStore();
  const runner = new AgentRunner({
    provider: failingWith(new Error(message)),
    store,
    failureSecrets: async () => [secret],
  });

  await assert.rejects(
    () => runner.run({ sessionId: 'mask-cut-1', agent: AGENT, userMessage: 'hello' }),
    (error: Error) => {
      assert.ok(!error.message.includes('sk-live-0123'), error.message.slice(1_470, 1_540));
      return true;
    },
  );
});

test('presentableFailureText names a page without a title, keeps the words around it, and decodes the title', () => {
  assert.equal(
    presentableFailureText('Provider request failed: <html><body>down</body></html> (after 3 tries)'),
    'Provider request failed: [an HTML page] (after 3 tries)',
  );
  assert.equal(
    presentableFailureText('<!doctype html><html><head><title>A &amp; B &#8211; &quot;down&quot;</title></head></html>'),
    '[an HTML page titled "A & B – "down""]',
  );
  // Its line breaks are not the failure's: what follows goes on after a space.
  assert.equal(
    presentableFailureText('502 <html><title>Bad gateway</title></html>\n (path: /v1/messages)'),
    '502 [an HTML page titled "Bad gateway"] (path: /v1/messages)',
  );
  // A page cut off before it closes is still a page.
  assert.equal(presentableFailureText('504 <!DOCTYPE html><html><head><title>Gateway Timeout</title><style>'), '504 [an HTML page titled "Gateway Timeout"]');
  // Markup that is not a page is left alone: a parser quoting the page it
  // could not read, and a tag that only starts like one.
  for (const quoted of [`Unexpected token '<', "<html><hea"... is not valid JSON`, `Unexpected token '<', "<!DOCTYPE "... is not valid JSON`]) {
    assert.equal(presentableFailureText(quoted), quoted);
  }
  assert.equal(presentableFailureText('bad tag <html-like> in config'), 'bad tag <html-like> in config');
});

test('presentableFailureText cuts on whole characters', () => {
  const text = `${'a'.repeat(1_499)}😀${'b'.repeat(3_000)}😀${'c'.repeat(399)}`;
  const cut = presentableFailureText(text);
  assert.ok(cut.length <= 2_000);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(cut), 'no half of an emoji');
});
