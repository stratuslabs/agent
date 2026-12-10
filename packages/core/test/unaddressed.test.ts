import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AgentRunner,
  EventBus,
  InMemorySessionStore,
  RunAbortedError,
  UNADDRESSED_TURN_NOTE,
  latestTurnReply,
  markPromptDelivered,
  promptTextOf,
  sentAtMark,
  type ModelProvider,
  type ProviderRequest,
  type ProviderResponse,
  type StratusEvent,
} from '../src/index.ts';

const AGENT = { id: 'ava', name: 'Ava' };

/**
 * Renders the turn the way a provider would — every user message through
 * `promptTextOf`, the newest marked — and answers with whatever the test
 * decided, so an empty reply can be a decision.
 */
const decidingProvider = (reply: (prompt: string) => string): ModelProvider & { prompts: string[] } => {
  const provider = {
    name: 'deciding',
    prompts: [] as string[],
    async generate(request: ProviderRequest): Promise<ProviderResponse> {
      const users = request.session.messages.filter((message) => message.role === 'user');
      const newest = users.at(-1);
      const prompt = users.map((message) => promptTextOf(message, { latest: message === newest })).join('\n');
      provider.prompts.push(prompt);
      const text = reply(prompt);
      return { parts: text.length > 0 ? [{ type: 'text', text }] : [] };
    },
  };
  return provider;
};

test('a turn dispatched unaddressed stores its message overheard, is told so, and may end in silence', async () => {
  const provider = decidingProvider((prompt) => (prompt.includes('Ava,') ? 'here' : ''));
  const bus = new EventBus();
  const events: StratusEvent[] = [];
  bus.subscribe((event) => {
    events.push(event);
  });
  const runner = new AgentRunner({ provider, bus, store: new InMemorySessionStore() });

  // A first turn nobody asked for: the opening message is overheard from
  // the first write, and the prompt ends on the note.
  const opened = await runner.run({ sessionId: 's', agent: AGENT, userMessage: 'Dylan: Bea, thoughts?', addressed: false });
  assert.equal(opened.messages[0]?.overheard, true);
  assert.equal(provider.prompts[0], `${sentAtMark(opened.messages[0]?.createdAt)}\n(overheard, not addressed to you)\n> Dylan: Bea, thoughts?\n\n${UNADDRESSED_TURN_NOTE}`);
  // It said nothing, and that is a completed turn with no reply — not a
  // failure, and not an answer either. The silence leaves an empty
  // assistant message: the boundary of a turn that happened, so a harness
  // sent everything since the agent last spoke is not sent this message
  // again next time.
  assert.equal(opened.status, 'completed');
  assert.equal(latestTurnReply(opened), undefined);
  assert.deepEqual(opened.messages.map((message) => [message.role, message.content]), [
    ['user', 'Dylan: Bea, thoughts?'],
    ['assistant', ''],
  ]);
  assert.equal(events.some((event) => event.type === 'session.failed'), false);

  // A later unaddressed turn on the same session: marked the same way,
  // the note after it and not after the earlier overheard message.
  const again = await runner.resume({ sessionId: 's', userMessage: 'Bea: ship it', addressed: false });
  assert.equal(again.messages.findLast((message) => message.role === 'user')?.overheard, true);
  assert.equal(
    provider.prompts[1],
    [
      `${sentAtMark(again.messages[0]?.createdAt)}\n(overheard, not addressed to you)\n> Dylan: Bea, thoughts?`,
      `${sentAtMark(again.messages.findLast((message) => message.role === 'user')?.createdAt)}\n(overheard, not addressed to you)\n> Bea: ship it\n\n${UNADDRESSED_TURN_NOTE}`,
    ].join('\n'),
  );
  assert.equal(latestTurnReply(again), undefined);

  // Addressed — the default, and `true` spelled out — is what every turn
  // was before: bare, no mark, no note, and the history it follows is
  // still framed as what it was.
  const asked = await runner.resume({ sessionId: 's', userMessage: 'Dylan: Ava, and you?', addressed: true });
  assert.equal(asked.messages.findLast((message) => message.role === 'user')?.overheard, undefined);
  assert.ok(provider.prompts[2]?.endsWith('Dylan: Ava, and you?'));
  assert.equal(provider.prompts[2]?.includes(UNADDRESSED_TURN_NOTE), false);
  assert.equal(latestTurnReply(asked), 'here');
  const defaulted = await runner.resume({ sessionId: 's', userMessage: 'Dylan: Ava, once more' });
  assert.equal(defaulted.messages.findLast((message) => message.role === 'user')?.overheard, undefined);
});

test('a turn nobody asked for carries its images, stored with the overheard message, and may still end in silence', async () => {
  // The providers render an overheard message's images after its framed
  // text (OVERHEARD_IMAGES_NOTE), so the kernel no longer refuses them.
  const provider = decidingProvider(() => '');
  const seen: ProviderRequest[] = [];
  const watching: ModelProvider = {
    name: provider.name,
    async generate(request) {
      seen.push(request);
      return provider.generate(request);
    },
  };
  const runner = new AgentRunner({ provider: watching, bus: new EventBus(), store: new InMemorySessionStore() });
  const image = { mediaType: 'image/png' as const, data: 'aGk=', name: 'shot.png' };

  const opened = await runner.run({ sessionId: 's', agent: AGENT, userMessage: 'Dylan: look', addressed: false, images: [image] });
  assert.equal(opened.status, 'completed');
  assert.equal(latestTurnReply(opened), undefined);
  const first = opened.messages.find((message) => message.role === 'user');
  assert.equal(first?.overheard, true);
  assert.deepEqual(first?.images, [image]);
  assert.deepEqual(seen[0]?.session.messages.find((message) => message.role === 'user')?.images, [image]);

  const again = await runner.resume({ sessionId: 's', userMessage: 'Dylan: and this', addressed: false, images: [image] });
  assert.equal(again.status, 'completed');
  assert.equal(latestTurnReply(again), undefined);
  const latest = again.messages.findLast((message) => message.role === 'user');
  assert.equal(latest?.overheard, true);
  assert.deepEqual(latest?.images, [image]);
});

test('a turn nobody asked for whose prompt the harness took before failing leaves its boundary', async () => {
  let mode: 'delivered' | 'undelivered' | 'ok' = 'delivered';
  const provider: ModelProvider = {
    name: 'flaky',
    async generate(): Promise<ProviderResponse> {
      if (mode === 'delivered') {
        // The harness recorded its session and then died: it has the
        // prompt, and says so on the error.
        throw markPromptDelivered(new Error('stream disconnected'));
      }
      if (mode === 'undelivered') {
        throw new Error('could not start');
      }
      return { parts: [{ type: 'text', text: 'ok' }] };
    },
  };
  const store = new InMemorySessionStore();
  const runner = new AgentRunner({ provider, bus: new EventBus(), store });

  await assert.rejects(
    () => runner.run({ sessionId: 's', agent: AGENT, userMessage: 'Dylan: Bea?', addressed: false }),
    /stream disconnected/,
  );
  const failed = await store.get('s');
  // The message went; the boundary keeps it from going again, and the
  // turn is still the failure it was.
  assert.equal(failed?.status, 'failed');
  assert.deepEqual(failed?.messages.map((message) => [message.role, message.content]), [
    ['user', 'Dylan: Bea?'],
    ['assistant', ''],
  ]);
  assert.equal(latestTurnReply(failed ?? { messages: [] }), undefined);

  // A failure before the prompt was delivered leaves none: the message is
  // still unheard, and goes next time.
  mode = 'undelivered';
  await assert.rejects(
    () => runner.resume({ sessionId: 's', userMessage: 'Sam: and?', addressed: false }),
    /could not start/,
  );
  assert.deepEqual((await store.get('s'))?.messages.map((message) => message.role), ['user', 'assistant', 'user']);

  // An addressed turn that failed after delivery gets no boundary either:
  // its sender retries with a new message, which is then the only one sent.
  mode = 'delivered';
  await assert.rejects(
    () => runner.resume({ sessionId: 's', userMessage: 'Dylan: Ava, retry' }),
    /stream disconnected/,
  );
  assert.deepEqual((await store.get('s'))?.messages.map((message) => message.role), ['user', 'assistant', 'user', 'user']);
});

test('a cancelled turn nobody asked for keeps its delivered mark through the abort', async () => {
  const controller = new AbortController();
  const provider: ModelProvider = {
    name: 'cancelled',
    async generate(): Promise<ProviderResponse> {
      // The watchdog aborts a harness that has the prompt; the provider's
      // error carries the mark, and the runner replaces it with its own
      // abort error.
      controller.abort();
      throw markPromptDelivered(new Error('query aborted'));
    },
  };
  const store = new InMemorySessionStore();
  const runner = new AgentRunner({ provider, bus: new EventBus(), store });
  await assert.rejects(
    () => runner.run({ sessionId: 's', agent: AGENT, userMessage: 'Dylan: Bea?', addressed: false, signal: controller.signal }),
    (error: unknown) => error instanceof RunAbortedError,
  );
  assert.deepEqual((await store.get('s'))?.messages.map((message) => message.role), ['user', 'assistant']);
});
