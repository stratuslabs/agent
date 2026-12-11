import test from 'node:test';
import assert from 'node:assert/strict';

import { EventBus, type JsonObject, type StratusEvent, type TaskEventType, type Tool } from '@stratusagent/core';

import { startActivityFeed } from '../src/activity.ts';

// The activity feed on a bare bus: which conversation hears a call's words,
// in what words, and how often. The gateway's wiring (its tool registry, its
// running turns, a real background task) is in background-tasks.test.ts.

type Activity = Extract<StratusEvent, { type: 'session.activity' }>;

const fakeTools: Record<string, Pick<Tool, 'activity'>> = {
  'memory.recall': { activity: 'checking notes' },
  'web.search': { activity: 'searching the web' },
  'fs.read': { activity: 'reading a file' },
  'fixture.wordy': { activity: 'reading every file in the whole home directory' },
  'fixture.broken': { activity: 'reading\nsomething' },
  'fixture.blank': { activity: '   ' },
};

const createFeed = (options: { turns?: Record<string, string>; sideRuns?: readonly string[] } = {}) => {
  const bus = new EventBus();
  const turns = new Map(Object.entries(options.turns ?? {}));
  startActivityFeed({
    bus,
    toolNamed: (name) => fakeTools[name],
    turnAgentOf: (sessionId) => turns.get(sessionId),
    isSideRun: (sessionId) => (options.sideRuns ?? []).includes(sessionId),
  });
  const heard: Activity[] = [];
  bus.subscribe((event) => {
    if (event.type === 'session.activity') {
      heard.push(event);
    }
  });
  let calls = 0;
  const call = (sessionId: string, toolName: string, input: JsonObject = {}): Promise<void> => {
    calls += 1;
    return bus.emit({ type: 'tool.called', sessionId, call: { id: `call-${calls}`, toolName, input } });
  };
  const task = (type: TaskEventType, link: { origin: string; agentId: string; taskId: string; worker: string; workerAgentId: string }): Promise<void> =>
    bus.emit({
      type,
      sessionId: link.origin,
      agentId: link.agentId,
      taskId: link.taskId,
      workerSessionId: link.worker,
      workerAgentId: link.workerAgentId,
    });
  return { bus, turns, heard, call, task };
};

const wordsOn = (heard: readonly Activity[], sessionId: string): string[] =>
  heard.filter((event) => event.sessionId === sessionId).map((event) => event.activity);

test('a call is told to the conversation whose turn made it, in the tool\'s own words', async () => {
  const feed = createFeed({ turns: { 'slack:C1:1.1': 'ava' } });
  await feed.call('slack:C1:1.1', 'memory.recall');
  assert.deepEqual(feed.heard, [
    { type: 'session.activity', sessionId: 'slack:C1:1.1', agentId: 'ava', activity: 'checking notes', toolName: 'memory.recall' },
  ]);
});

test('a tool without usable words reads "using <tool name>"', async () => {
  const feed = createFeed({ turns: { s: 'ava' } });
  for (const name of ['plugin.unworded', 'fixture.wordy', 'fixture.broken', 'fixture.blank']) {
    await feed.call('s', name);
  }
  assert.deepEqual(wordsOn(feed.heard, 's'), [
    'using plugin.unworded',
    'using fixture.wordy',
    'using fixture.broken',
    'using fixture.blank',
  ]);
});

test('nothing from a call\'s input reaches its words', async () => {
  const feed = createFeed({ turns: { s: 'ava' } });
  const marker = 'MARKER-7f3a';
  await feed.call('s', 'fs.read', { path: `/home/${marker}/secret.txt` });
  await feed.call('s', 'web.search', { query: marker });
  await feed.call('s', 'plugin.unworded', { [marker]: marker });
  assert.equal(feed.heard.length, 3);
  assert.ok(!JSON.stringify(feed.heard).includes(marker));
});

test('the same words twice in a row are one event, and a turn starting or ending starts them over', async () => {
  const feed = createFeed({ turns: { s: 'ava' } });
  await feed.call('s', 'fs.read');
  await feed.call('s', 'fs.read');
  await feed.call('s', 'fs.read');
  await feed.call('s', 'memory.recall');
  await feed.call('s', 'fs.read');
  assert.deepEqual(wordsOn(feed.heard, 's'), ['reading a file', 'checking notes', 'reading a file']);

  await feed.bus.emit({ type: 'session.completed', sessionId: 's' });
  await feed.call('s', 'fs.read');
  await feed.bus.emit({ type: 'session.updated', sessionId: 's', status: 'running' });
  await feed.call('s', 'fs.read');
  assert.deepEqual(wordsOn(feed.heard, 's'), ['reading a file', 'checking notes', 'reading a file', 'reading a file', 'reading a file']);
});

test('one conversation\'s words never quiet another\'s', async () => {
  const feed = createFeed({ turns: { a: 'ava', b: 'ava' } });
  await feed.call('a', 'fs.read');
  await feed.call('b', 'fs.read');
  assert.deepEqual(wordsOn(feed.heard, 'a'), ['reading a file']);
  assert.deepEqual(wordsOn(feed.heard, 'b'), ['reading a file']);
});

for (const end of ['task.completed', 'task.failed', 'task.cancelled', 'task.interrupted'] as const) {
  test(`a background task's calls reach the conversation that started it until ${end}, and no other`, async () => {
    const feed = createFeed({ turns: { origin: 'ava', worker: 'mia', other: 'ava' } });
    const link = { origin: 'origin', agentId: 'ava', taskId: 't_1', worker: 'worker', workerAgentId: 'mia' };
    await feed.task('task.started', link);
    await feed.call('worker', 'web.search');
    await feed.call('other', 'fs.read');
    assert.deepEqual(feed.heard.filter((event) => event.sessionId === 'origin'), [
      { type: 'session.activity', sessionId: 'origin', agentId: 'ava', activity: 'searching the web', toolName: 'web.search', taskId: 't_1', workerAgentId: 'mia' },
    ]);
    assert.deepEqual(wordsOn(feed.heard, 'worker'), ['searching the web']);
    assert.deepEqual(wordsOn(feed.heard, 'other'), ['reading a file']);

    await feed.task(end, link);
    await feed.call('worker', 'memory.recall');
    assert.deepEqual(wordsOn(feed.heard, 'origin'), ['searching the web']);
  });
}

test('a task its own agent runs names no worker agent', async () => {
  const feed = createFeed({ turns: { worker: 'ava' } });
  await feed.task('task.started', { origin: 'origin', agentId: 'ava', taskId: 't_1', worker: 'worker', workerAgentId: 'ava' });
  await feed.call('worker', 'fs.read');
  const told = feed.heard.find((event) => event.sessionId === 'origin');
  assert.equal(told?.taskId, 't_1');
  assert.equal('workerAgentId' in (told ?? {}), false);
});

test('a task\'s start and end start its conversation\'s words over', async () => {
  const feed = createFeed({ turns: { origin: 'ava', worker: 'mia' } });
  const link = { origin: 'origin', agentId: 'ava', taskId: 't_1', worker: 'worker', workerAgentId: 'mia' };
  await feed.call('origin', 'fs.read');
  await feed.task('task.started', link);
  await feed.call('worker', 'fs.read');
  await feed.task('task.completed', link);
  await feed.call('origin', 'fs.read');
  assert.deepEqual(wordsOn(feed.heard, 'origin'), ['reading a file', 'reading a file', 'reading a file']);
});

test('a task started by a task\'s worker is told up the chain, each conversation with the task it started', async () => {
  const feed = createFeed({ turns: { origin: 'ava', w1: 'mia', w2: 'zed' } });
  await feed.task('task.started', { origin: 'origin', agentId: 'ava', taskId: 't_1', worker: 'w1', workerAgentId: 'mia' });
  await feed.task('task.started', { origin: 'w1', agentId: 'mia', taskId: 't_2', worker: 'w2', workerAgentId: 'zed' });
  await feed.call('w2', 'web.search');
  assert.deepEqual(feed.heard.map(({ sessionId, taskId, workerAgentId }) => ({ sessionId, taskId, workerAgentId })), [
    { sessionId: 'w2', taskId: undefined, workerAgentId: undefined },
    { sessionId: 'w1', taskId: 't_2', workerAgentId: 'zed' },
    { sessionId: 'origin', taskId: 't_1', workerAgentId: 'zed' },
  ]);
});

test('a side run and a session with no turn running are told nothing', async () => {
  const feed = createFeed({ turns: { 'review:1': 'ava' }, sideRuns: ['review:1'] });
  await feed.call('review:1', 'fs.read');
  await feed.call('nobody', 'fs.read');
  assert.deepEqual(feed.heard, []);
});
