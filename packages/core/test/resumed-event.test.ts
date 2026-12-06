import test from 'node:test';
import assert from 'node:assert/strict';

import { AgentRunner, InMemorySessionStore, type ModelProvider, type StratusEvent } from '../src/index.ts';

const answering: ModelProvider = {
  name: 'answering',
  async generate() {
    return { parts: [{ type: 'text', text: 'Done.' }] };
  },
};

const runningEvents = (events: StratusEvent[]) =>
  events.filter((event): event is Extract<StratusEvent, { type: 'session.updated' }> => event.type === 'session.updated' && event.status === 'running');

test('only a turn a restarted daemon picks back up announces its running as resumed', async () => {
  const store = new InMemorySessionStore();
  const runner = new AgentRunner({ provider: answering, store });
  const events: StratusEvent[] = [];
  runner.bus.subscribe((event) => {
    events.push(event);
  });

  // A new session, then a new turn on it: neither is resumed.
  await runner.run({ sessionId: 'fresh', agent: { id: 'ava', name: 'Ava', tools: ['*'] }, userMessage: 'Hi' });
  await runner.resume({ sessionId: 'fresh', userMessage: 'Again' });
  assert.equal(runningEvents(events).length, 2);
  assert.ok(runningEvents(events).every((event) => event.resumed === undefined));

  // What the store holds when the process died mid-turn.
  const now = new Date().toISOString();
  await store.create({
    id: 'crashed',
    agent: { id: 'ava', name: 'Ava', tools: ['*'] },
    status: 'running',
    messages: [{ id: 'crashed:user:1', role: 'user', content: 'Go', createdAt: now }],
  });
  events.length = 0;
  const continued = await runner.continueTurn('crashed');
  assert.equal(continued?.status, 'completed');
  assert.deepEqual(runningEvents(events).map((event) => event.resumed), [true]);
});
