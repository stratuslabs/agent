import test from 'node:test';
import assert from 'node:assert/strict';

import type { ProviderDelta, ProviderRequest } from '@stratusagent/core';
import { createOpenAICompatibleProvider } from '../src/index.ts';

// On the OpenAI-compatible adapter, a transient failure (a 429, a proxy's
// 503, a dropped connection) is retried before the call fails, as the
// Anthropic adapter's SDK already does. A call that fails is the cue for a
// configured fallback to take the conversation over for good, so one blip
// must not be enough.

const SENT = '2026-12-16T08:00:00.000Z';

const sayHello = (signal?: AbortSignal): ProviderRequest => ({
  session: {
    id: 'session-1',
    agent: { id: 'agent-1', name: 'Kernel' },
    status: 'running',
    messages: [{ id: 'session-1:user:1', role: 'user', content: 'Say hello', createdAt: SENT }],
    createdAt: SENT,
    updatedAt: SENT,
  },
  ...(signal ? { signal } : {}),
});

const completion = (text: string): Response =>
  new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), { status: 200, headers: { 'content-type': 'application/json' } });

const failure = (status: number, message: string, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify({ error: { message } }), { status, headers: { 'content-type': 'application/json', ...headers } });

/** A fetch that answers each call from `answers` in turn, and records when it was called. */
const scripted = (...answers: Array<Response | Error>) => {
  const at: number[] = [];
  const fetch = (async () => {
    at.push(performance.now());
    const answer = answers[Math.min(at.length, answers.length) - 1]!;
    if (answer instanceof Error) {
      throw answer;
    }
    return answer;
  }) as typeof globalThis.fetch;
  return { at, fetch };
};

const provider = (fetch: typeof globalThis.fetch, requestTimeoutMs?: number) =>
  createOpenAICompatibleProvider({ model: 'gpt-test', apiKey: 'sk-test', fetch, ...(requestTimeoutMs !== undefined ? { requestTimeoutMs } : {}) });

const textOf = (response: { parts?: ReadonlyArray<{ type: string; text?: string }> }): string =>
  (response.parts ?? []).filter((part) => part.type === 'text').map((part) => part.text).join('');

const quick = { 'retry-after-ms': '1' };

test('a 503 and then an answer is the answer', async () => {
  const { at, fetch } = scripted(failure(503, 'upstream unavailable', quick), completion('Hello.'));
  assert.equal(textOf(await provider(fetch).generate(sayHello())), 'Hello.');
  assert.equal(at.length, 2);
});

test('a 429, a 408 or a dropped connection is retried, and the third failure is the one reported', async () => {
  const dropped = Object.assign(new TypeError('fetch failed'), { cause: new Error('ECONNRESET') });
  const recovered = scripted(dropped, failure(429, 'Rate limit reached', quick), completion('Hello.'));
  assert.equal(textOf(await provider(recovered.fetch).generate(sayHello())), 'Hello.');
  assert.equal(recovered.at.length, 3);

  // Two retries, never a fourth call: the last failure is what the turn
  // (and the fallback's notice) reports, in the endpoint's own words.
  const down = scripted(failure(503, 'first', quick), failure(408, 'second', quick), failure(500, 'third', quick), completion('never'));
  await assert.rejects(provider(down.fetch).generate(sayHello()), /third/);
  assert.equal(down.at.length, 3);

  const unreachable = scripted(new TypeError('fetch failed'));
  await assert.rejects(provider(unreachable.fetch).generate(sayHello()), /fetch failed/);
  assert.equal(unreachable.at.length, 3);

  // Only fetch's own network failure: a host's fetch that refuses on
  // purpose is asked once.
  const refused = scripted(new Error('Refusing http://10.0.0.1/: a private address'));
  await assert.rejects(provider(refused.fetch).generate(sayHello()), /Refusing/);
  assert.equal(refused.at.length, 1);
});

test('without a retry-after, the wait is the SDKs\' backoff', async () => {
  const { at, fetch } = scripted(failure(503, 'busy'), completion('Hello.'));
  await provider(fetch).generate(sayHello());
  assert.equal(at.length, 2);
  // 0.5 s, less up to a quarter for jitter.
  assert.ok(at[1]! - at[0]! >= 370, `waited ${at[1]! - at[0]!} ms`);
});

test('a refusal is sent once: only a transient status is worth sending again', async () => {
  for (const status of [400, 401, 403, 404, 422]) {
    const { at, fetch } = scripted(failure(status, `refused ${status}`, quick), completion('never'));
    await assert.rejects(provider(fetch).generate(sayHello()), new RegExp(`refused ${status}`));
    assert.equal(at.length, 1, String(status));
  }

  // The endpoint's x-should-retry overrules the status, either way.
  const told = scripted(failure(503, 'do not retry', { 'x-should-retry': 'false' }), completion('never'));
  await assert.rejects(provider(told.fetch).generate(sayHello()), /do not retry/);
  assert.equal(told.at.length, 1);
  const invited = scripted(failure(400, 'try again', { 'x-should-retry': 'true', ...quick }), completion('Hello.'));
  assert.equal(textOf(await provider(invited.fetch).generate(sayHello())), 'Hello.');
});

test('a retry-after is waited out up to a minute, and a longer one fails now so a fallback can answer', async () => {
  // Its own wait, not the backoff's 375 ms or more.
  const short = scripted(failure(429, 'slow down', { 'retry-after': '0.1' }), completion('Hello.'));
  await provider(short.fetch).generate(sayHello());
  assert.equal(short.at.length, 2);
  const waited = short.at[1]! - short.at[0]!;
  assert.ok(waited >= 95 && waited < 300, `waited ${waited} ms`);

  for (const headers of [{ 'retry-after': '120' }, { 'retry-after-ms': '61000' }, { 'retry-after': new Date(Date.now() + 3_600_000).toUTCString() }]) {
    const long = scripted(failure(429, 'Rate limit reached', headers), completion('never'));
    const started = performance.now();
    await assert.rejects(provider(long.fetch).generate(sayHello()), /Rate limit reached/);
    assert.equal(long.at.length, 1, JSON.stringify(headers));
    assert.ok(performance.now() - started < 300);
  }
});

test('a cancelled turn stops waiting at once and sends nothing more', async () => {
  const controller = new AbortController();
  const { at, fetch } = scripted(failure(503, 'busy', { 'retry-after': '30' }), completion('never'));
  const started = performance.now();
  const pending = provider(fetch).generate(sayHello(controller.signal));
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(pending, (error: unknown) => error instanceof Error && error.name === 'AbortError');
  assert.equal(at.length, 1);
  assert.ok(performance.now() - started < 1_000);

  // And the request timeout bounds the waits as it bounds the request.
  const timed = scripted(failure(503, 'busy', { 'retry-after': '30' }), completion('never'));
  await assert.rejects(provider(timed.fetch, 100).generate(sayHello()), /timed out after 100ms/);
  assert.equal(timed.at.length, 1);
});

test('a wait tells a watchdog the provider is busy, not stalled', async () => {
  const { fetch } = scripted(failure(503, 'busy', quick), completion('Hello.'));
  const deltas: ProviderDelta[] = [];
  await provider(fetch).generate({
    ...sayHello(),
    onDelta: async (delta) => {
      deltas.push(delta);
    },
  });
  assert.deepEqual(deltas.filter((delta) => delta.type === 'progress'), [{ type: 'progress' }]);
});
