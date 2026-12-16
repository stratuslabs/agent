import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { StratusEvent } from '@stratusagent/core';
import type { ScheduleDestination, ScheduleRecord } from '@stratusagent/agents';
import { createPermissionPolicy } from '@stratusagent/permissions';
import { fleetDbPath } from '@stratusagent/state';
import {
  createGateway,
  createSchedulerRuntime,
  SqliteScheduleStore,
  type ApprovalTransport,
  type GatewayChannelAdapter,
  type SchedulerRuntimeOptions,
} from '../src/index.ts';
import { until } from './until.ts';

// A firing that fails (a provider's usage limit, a lost sign-in) says so
// where its schedule reports, once per outage, and says so again when a run
// gets through. A stop or a shutdown is nobody's outage.

const newDb = async (): Promise<string> =>
  path.join(await mkdtemp(path.join(os.tmpdir(), 'stratus-outage-')), 'fleet.db');

const ENG: ScheduleDestination = { channel: 'slack', to: 'C-ENG' };

const record = (overrides: Partial<ScheduleRecord> & { id: string }): ScheduleRecord => ({
  agentId: 'ava',
  cadence: { kind: 'every', intervalMs: 20 },
  prompt: 'work the queue',
  createdAt: new Date().toISOString(),
  nextFireAt: new Date(Date.now() - 5).toISOString(),
  destination: ENG,
  ...overrides,
});

interface Notice {
  agentId: string;
  to: string;
  thread?: string;
  text: string;
}

const LIMIT = new Error('Claude Code run failed: You\'ve hit your weekly limit\n    at run (provider.ts:1:1)');
const FAILING = 'ava\'s scheduled runs here are failing: Claude Code run failed: You\'ve hit your weekly limit. They keep trying on schedule. I\'ll say here when one gets through.';
const RUNNING = 'ava\'s scheduled runs here are running again.';

/** A scheduler on `store` whose notices land in `notices`, ticking fast. */
const runtimeWith = (
  store: SqliteScheduleStore,
  notices: Notice[],
  overrides: Partial<SchedulerRuntimeOptions> = {},
) =>
  createSchedulerRuntime({
    store,
    dispatch: async () => {
      throw LIMIT;
    },
    validateDestination: async () => {},
    sessionStatus: async () => undefined,
    hasAgent: () => true,
    notify: async (agentId, destination, text) => {
      notices.push({ agentId, to: destination.to, ...(destination.thread !== undefined ? { thread: destination.thread } : {}), text });
    },
    limits: { minIntervalMs: 1, tickMs: 5, maxConcurrentPerAgent: 1 },
    log: () => {},
    warn: () => {},
    ...overrides,
  });

/** Counts each schedule's firings, by the schedule id in the session id. */
const counter = () => {
  const fired = new Map<string, number>();
  return {
    fired,
    count(sessionId: string): number {
      const id = sessionId.split(':')[1]!;
      const n = (fired.get(id) ?? 0) + 1;
      fired.set(id, n);
      return n;
    },
    of: (id: string): number => fired.get(id) ?? 0,
  };
};

test('failing firings post one notice per agent and report location, however many fail and however often', async () => {
  const store = new SqliteScheduleStore(await newDb());
  const notices: Notice[] = [];
  const firings = counter();
  const runtime = runtimeWith(store, notices, {
    dispatch: async (input) => {
      firings.count(input.sessionId);
      throw LIMIT;
    },
    limits: { minIntervalMs: 1, tickMs: 5, maxConcurrentPerAgent: 3 },
  });
  // Two of ava's loops in one channel, bea's in the same channel, ava's in
  // a thread there, and one of ava's that reports nowhere.
  store.insert(record({ id: 'lane-a' }));
  store.insert(record({ id: 'lane-b' }));
  store.insert(record({ id: 'bea-loop', agentId: 'bea' }));
  store.insert(record({ id: 'threaded', destination: { ...ENG, thread: '1797.0001' } }));
  const { destination: _none, ...silent } = record({ id: 'silent' });
  store.insert(silent);
  await runtime.start();
  try {
    await until('every schedule to fail three times', () =>
      ['lane-a', 'lane-b', 'bea-loop', 'threaded', 'silent'].every((id) => firings.of(id) >= 3));
  } finally {
    runtime.stop();
    await runtime.drain();
    store.close();
  }
  const sorted = [...notices].sort((a, b) => `${a.agentId}${a.thread ?? ''}`.localeCompare(`${b.agentId}${b.thread ?? ''}`));
  assert.deepEqual(sorted, [
    { agentId: 'ava', to: 'C-ENG', text: FAILING },
    { agentId: 'ava', to: 'C-ENG', thread: '1797.0001', text: FAILING },
    { agentId: 'bea', to: 'C-ENG', text: FAILING.replace(/^ava's/, 'bea\'s') },
  ]);
});

test('the first run to get through after a failing streak says so once, and runs that never failed say nothing', async () => {
  const store = new SqliteScheduleStore(await newDb());
  const notices: Notice[] = [];
  let calls = 0;
  const runtime = runtimeWith(store, notices, {
    dispatch: async () => {
      calls += 1;
      if (calls <= 2) {
        throw LIMIT;
      }
    },
  });
  store.insert(record({ id: 'loop' }));
  await runtime.start();
  try {
    await until('two failures and three runs that got through', () => calls >= 5);
  } finally {
    runtime.stop();
    await runtime.drain();
    store.close();
  }
  assert.deepEqual(notices.map((notice) => notice.text), [FAILING, RUNNING]);
});

test('a restart in the middle of a failing streak does not post the notice again, and still says when runs are back', async () => {
  const db = await newDb();
  const notices: Notice[] = [];
  const first = new SqliteScheduleStore(db);
  let calls = 0;
  const before = runtimeWith(first, notices, {
    dispatch: async () => {
      calls += 1;
      throw LIMIT;
    },
  });
  first.insert(record({ id: 'loop' }));
  await before.start();
  try {
    await until('two failures before the restart', () => calls >= 2);
  } finally {
    before.stop();
    await before.drain();
    first.close();
  }
  assert.deepEqual(notices.map((notice) => notice.text), [FAILING]);

  const second = new SqliteScheduleStore(db);
  let after = 0;
  const restarted = runtimeWith(second, notices, {
    dispatch: async () => {
      after += 1;
      if (after <= 2) {
        throw LIMIT;
      }
    },
  });
  await restarted.start();
  try {
    await until('two more failures, then runs that got through', () => after >= 4);
  } finally {
    restarted.stop();
    await restarted.drain();
    second.close();
  }
  assert.deepEqual(notices.map((notice) => notice.text), [FAILING, RUNNING]);
});

test('a stop someone asked for, or a firing the shutdown cut short, posts nothing and starts no outage', async () => {
  const store = new SqliteScheduleStore(await newDb());
  const notices: Notice[] = [];
  const stopped = new Error('Stopped from the dashboard.');
  stopped.name = 'RunAbortedError';
  let calls = 0;
  const runtime = runtimeWith(store, notices, {
    dispatch: async () => {
      calls += 1;
      throw stopped;
    },
    isStop: (error) => error === stopped,
  });
  store.insert(record({ id: 'loop' }));
  await runtime.start();
  try {
    await until('three stopped runs', () => calls >= 3);
  } finally {
    runtime.stop();
    await runtime.drain();
  }
  assert.equal(notices.length, 0, JSON.stringify(notices));

  // The daemon on its way down: the scheduler stops first, then the
  // gateway refuses or cuts short what was running.
  const running = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const shutdown = runtimeWith(store, notices, {
    dispatch: async () => {
      running.resolve();
      await release.promise;
      const error = new Error('stratusd is stopping; this turn was cut short and continues when it is started again.');
      error.name = 'GatewayStoppingError';
      throw error;
    },
  });
  await shutdown.start();
  await running.promise;
  shutdown.stop();
  release.resolve();
  await shutdown.drain();
  assert.equal(notices.length, 0, JSON.stringify(notices));

  // Neither started an outage: the next real failure is announced.
  const later = runtimeWith(store, notices);
  await later.start();
  try {
    await until('the notice', () => notices.length > 0);
  } finally {
    later.stop();
    await later.drain();
    store.close();
  }
  assert.deepEqual(notices.map((notice) => notice.text), [FAILING]);
});

test('a one-time run that fails says so itself, since it will not try again', async () => {
  const store = new SqliteScheduleStore(await newDb());
  const notices: Notice[] = [];
  let calls = 0;
  const runtime = runtimeWith(store, notices, {
    dispatch: async () => {
      calls += 1;
      throw new Error('Claude Code run failed: not signed in.');
    },
  });
  const at = new Date(Date.now() - 5).toISOString();
  store.insert(record({ id: 'two-pm', cadence: { kind: 'at', at }, nextFireAt: at }));
  store.insert(record({ id: 'three-pm', cadence: { kind: 'at', at }, nextFireAt: at }));
  await runtime.start();
  try {
    await until('both reminders to fail and be told', () => calls >= 2 && notices.length >= 2);
  } finally {
    runtime.stop();
    await runtime.drain();
  }
  const once = 'ava\'s scheduled run here failed: Claude Code run failed: not signed in. It was set to run once, so it won\'t try again.';
  assert.deepEqual(notices.map((notice) => notice.text), [once, once]);

  // And it started no outage: a loop failing next is still announced.
  store.insert(record({ id: 'loop' }));
  const next = runtimeWith(store, notices);
  await next.start();
  try {
    await until('the loop\'s notice', () => notices.length >= 3);
  } finally {
    next.stop();
    await next.drain();
    store.close();
  }
  assert.equal(notices[2]?.text, FAILING);
});

test('the failure notice quotes the error\'s first line, cut between characters, never through an emoji', async () => {
  const store = new SqliteScheduleStore(await newDb());
  const notices: Notice[] = [];
  const runtime = runtimeWith(store, notices, {
    dispatch: async () => {
      throw new Error(`${'x'.repeat(298)}🙂 and the rest of a long error\nsecond line`);
    },
  });
  store.insert(record({ id: 'loop' }));
  await runtime.start();
  try {
    await until('the notice', () => notices.length > 0);
  } finally {
    runtime.stop();
    await runtime.drain();
    store.close();
  }
  assert.equal(notices.length, 1);
  assert.ok(notices[0]!.text.isWellFormed(), 'the notice carried half an emoji');
  assert.ok(notices[0]!.text.startsWith(`ava's scheduled runs here are failing: ${'x'.repeat(298)}… They keep trying`), notices[0]!.text);
  assert.ok(!notices[0]!.text.includes('second line'));
});

test('cancelling the last schedule that reports there forgets its outage; cancelling one of two keeps it', async () => {
  const store = new SqliteScheduleStore(await newDb());
  const notices: Notice[] = [];
  const firings = counter();
  const failing = (): ReturnType<typeof runtimeWith> => runtimeWith(store, notices, {
    dispatch: async (input) => {
      firings.count(input.sessionId);
      throw LIMIT;
    },
  });
  const run = async (until_: () => boolean): Promise<void> => {
    const runtime = failing();
    await runtime.start();
    try {
      await until('the firings', until_);
    } finally {
      runtime.stop();
      await runtime.drain();
    }
  };

  store.insert(record({ id: 'one' }));
  store.insert(record({ id: 'two', cadence: { kind: 'every', intervalMs: 3_600_000 }, nextFireAt: new Date(Date.now() + 3_600_000).toISOString() }));
  await run(() => firings.of('one') >= 2);
  assert.equal(notices.length, 1);
  // `two` still reports there, so the outage stands.
  assert.equal(store.delete('one'), true);
  store.insert(record({ id: 'three' }));
  await run(() => firings.of('three') >= 2);
  assert.equal(notices.length, 1, 'the outage is still the one announced');

  // Nothing of ava's reports there any more: forgotten, and a schedule set
  // there later is announced afresh.
  assert.equal(store.delete('three'), true);
  assert.equal(store.delete('two'), true);
  store.insert(record({ id: 'four' }));
  await run(() => firings.of('four') >= 2);
  store.close();
  assert.deepEqual(notices.map((notice) => notice.text), [FAILING, FAILING]);
});

test('a notice that could not be posted is tried again on the next failure, and once posted is not repeated', async () => {
  const store = new SqliteScheduleStore(await newDb());
  const notices: Notice[] = [];
  const warnings: string[] = [];
  let tries = 0;
  let calls = 0;
  const runtime = runtimeWith(store, notices, {
    dispatch: async () => {
      calls += 1;
      throw LIMIT;
    },
    notify: async (agentId, destination, text) => {
      tries += 1;
      if (tries === 1) {
        throw new Error('slack: ava\'s app is not a member of C-ENG — invite it there before it can post.');
      }
      notices.push({ agentId, to: destination.to, text });
    },
    warn: (line) => warnings.push(line),
  });
  store.insert(record({ id: 'loop' }));
  await runtime.start();
  try {
    await until('the second try to land and two more failures after it', () => notices.length === 1 && calls >= 4);
  } finally {
    runtime.stop();
    await runtime.drain();
    store.close();
  }
  assert.equal(tries, 2);
  assert.deepEqual(notices.map((notice) => notice.text), [FAILING]);
  assert.ok(
    warnings.some((line) => line.startsWith('schedule loop: the notice that its runs are failing could not be posted') && line.includes('not a member of C-ENG')),
    warnings.join(' | '),
  );
});

test('a running-again notice that could not be posted is tried again by the next run that gets through', async () => {
  const store = new SqliteScheduleStore(await newDb());
  const notices: Notice[] = [];
  const warnings: string[] = [];
  let calls = 0;
  let refused = 0;
  const runtime = runtimeWith(store, notices, {
    dispatch: async () => {
      calls += 1;
      if (calls === 1) {
        throw LIMIT;
      }
    },
    notify: async (agentId, destination, text) => {
      if (text === RUNNING && refused === 0) {
        refused += 1;
        throw new Error('slack: the API is having trouble; try again later.');
      }
      notices.push({ agentId, to: destination.to, text });
    },
    warn: (line) => warnings.push(line),
  });
  store.insert(record({ id: 'loop' }));
  await runtime.start();
  try {
    await until('a failure, a refused running-again, its retry, and more runs after it', () => notices.length === 2 && calls >= 5);
  } finally {
    runtime.stop();
    await runtime.drain();
    store.close();
  }
  assert.equal(refused, 1);
  assert.deepEqual(notices.map((notice) => notice.text), [FAILING, RUNNING]);
  assert.ok(
    warnings.some((line) => line.startsWith('schedule loop: the notice that its runs are getting through again could not be posted') && line.includes('try again later')),
    warnings.join(' | '),
  );
});

test('a run that gets through while the failing notice is still being posted waits for it, so running again comes last', async () => {
  const store = new SqliteScheduleStore(await newDb());
  const notices: Notice[] = [];
  const failingPosting = Promise.withResolvers<void>();
  const releaseFailing = Promise.withResolvers<void>();
  const goodDone = Promise.withResolvers<void>();
  const runtime = runtimeWith(store, notices, {
    dispatch: async (input) => {
      if (input.sessionId.startsWith('schedule:bad:')) {
        throw LIMIT;
      }
      // The good run completes while the failing notice is in flight.
      await failingPosting.promise;
      goodDone.resolve();
    },
    notify: async (agentId, destination, text) => {
      if (text === FAILING) {
        failingPosting.resolve();
        await releaseFailing.promise;
      }
      notices.push({ agentId, to: destination.to, text });
    },
    limits: { minIntervalMs: 1, tickMs: 5, maxConcurrentPerAgent: 2 },
  });
  const hourly = { kind: 'every', intervalMs: 3_600_000 } as const;
  store.insert(record({ id: 'bad', cadence: hourly }));
  store.insert(record({ id: 'good', cadence: hourly }));
  await runtime.start();
  try {
    await goodDone.promise;
    // Long enough for a recovery that didn't wait to have posted.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(notices.length, 0, 'nothing posted ahead of the failing notice');
    releaseFailing.resolve();
    await until('both notices', () => notices.length === 2);
  } finally {
    releaseFailing.resolve();
    runtime.stop();
    await runtime.drain();
  }
  assert.deepEqual(notices.map((notice) => notice.text), [FAILING, RUNNING]);
  // And the record agrees: the outage is over, so a new failure is news.
  assert.equal(store.beginOutage('ava', 'slack:C-ENG', new Date().toISOString()), true);
  store.close();
});

test('an outage is only ever recorded where one of the agent\'s schedules still reports', async () => {
  const store = new SqliteScheduleStore(await newDb());
  const since = new Date().toISOString();
  assert.equal(store.beginOutage('ava', 'slack:C-ENG', since), false, 'nothing of ava\'s reports there');
  store.insert(record({ id: 'loop' }));
  assert.equal(store.beginOutage('bea', 'slack:C-ENG', since), false, 'only ava\'s schedule reports there');
  assert.equal(store.beginOutage('ava', 'slack:C-ENG thread 1.2', since), false, 'not in that thread');
  assert.equal(store.beginOutage('ava', 'slack:C-ENG', since), true);
  assert.equal(store.beginOutage('ava', 'slack:C-ENG', since), false, 'already recorded');
  assert.equal(store.delete('loop'), true);
  assert.equal(store.endOutage('ava', 'slack:C-ENG'), false, 'the delete forgot it');
  store.close();
});

test('a schedule cancelled while its running-again line is being posted leaves no outage behind, even when the post fails', async () => {
  const store = new SqliteScheduleStore(await newDb());
  const notices: Notice[] = [];
  const posting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const runtime = runtimeWith(store, notices, {
    dispatch: async () => {
      calls += 1;
      if (calls === 1) {
        throw LIMIT;
      }
    },
    notify: async (agentId, destination, text) => {
      if (text === RUNNING) {
        posting.resolve();
        await release.promise;
        throw new Error('slack: the API is having trouble; try again later.');
      }
      notices.push({ agentId, to: destination.to, text });
    },
  });
  store.insert(record({ id: 'loop' }));
  await runtime.start();
  try {
    await posting.promise;
    assert.equal(runtime.cancel('loop'), true);
    release.resolve();
  } finally {
    release.resolve();
    runtime.stop();
    await runtime.drain();
  }
  assert.deepEqual(notices.map((notice) => notice.text), [FAILING]);

  // A schedule set there later is announced afresh.
  store.insert(record({ id: 'later' }));
  const next = runtimeWith(store, notices);
  await next.start();
  try {
    await until('the new schedule\'s notice', () => notices.length === 2);
  } finally {
    next.stop();
    await next.drain();
    store.close();
  }
  assert.deepEqual(notices.map((notice) => notice.text), [FAILING, FAILING]);
});

test('a cancel never fails over outages: an unreadable row of the agent\'s, or the row itself, still lets it delete', async () => {
  const db = await newDb();
  const store = new SqliteScheduleStore(db);
  store.insert(record({ id: 'loop' }));
  store.insert(record({ id: 'other' }));
  store.insert(record({ id: 'broken' }));
  assert.equal(store.beginOutage('ava', 'slack:C-ENG', new Date().toISOString()), true);
  // Damage two rows behind the store's back.
  const { DatabaseSync } = await import('node:sqlite');
  const raw = new DatabaseSync(db);
  raw.prepare("UPDATE schedules SET body = '{not json' WHERE id IN ('broken', 'other')").run();
  raw.close();
  assert.equal(store.delete('loop'), true, 'another row being unreadable does not block the cancel');
  assert.equal(store.delete('broken'), true, 'an unreadable row can itself be cancelled');
  assert.equal(store.get('loop'), undefined);
  store.close();
});

// ---- through the gateway ------------------------------------------------------

const SOUL = ['---', 'name: Ava', 'provider: openai', 'model: model-a', 'tools:', '  - message.send', '---', '', 'You are Ava.', ''].join('\n');

const gatewayWith = async (fetchFake: typeof fetch) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'stratus-outage-gw-'));
  const dir = path.join(home, '.stratus', 'agents');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'ava.md'), SOUL);
  const rows = new SqliteScheduleStore(fleetDbPath({ homeDir: home }));
  rows.insert(record({ id: 'loop', cadence: { kind: 'every', intervalMs: 3_600_000 } }));
  rows.close();
  const posts: Array<{ to: string; text: string }> = [];
  const slack: GatewayChannelAdapter = {
    name: 'slack',
    async start() {},
    async stop() {},
    async resolveOutbound({ to }) {
      return {
        post: async (text: string) => {
          posts.push({ to, text });
          return { channel: to, ts: '1' };
        },
      };
    },
  };
  const warnings: string[] = [];
  const gateway = createGateway({
    env: { homeDir: home, cwd: home, processEnv: { OPENAI_API_KEY: 'sk-test' }, fetch: fetchFake },
    idleTimeoutMs: 0,
    schedules: { tickMs: 25 },
    channels: [slack],
    approvals: (transport: ApprovalTransport) => createPermissionPolicy({ mode: 'headless', destinations: transport.destinations }),
    warn: (line: string) => warnings.push(line),
  });
  return { gateway, posts, warnings };
};

test('through the gateway: a firing the provider refuses is announced in its destination', async () => {
  const fetchFake = (async () => new Response(
    JSON.stringify({ error: { message: 'You exceeded your current quota.', type: 'insufficient_quota' } }),
    { status: 401, headers: { 'content-type': 'application/json' } },
  )) as typeof fetch;
  const { gateway, posts, warnings } = await gatewayWith(fetchFake);
  await gateway.start();
  try {
    await until('the notice', () => posts.length > 0);
  } finally {
    await gateway.stop();
  }
  assert.equal(posts.length, 1, JSON.stringify(posts));
  assert.equal(posts[0]?.to, 'C-ENG');
  assert.match(posts[0]!.text, /^ava's scheduled runs here are failing: .+ They keep trying on schedule\. I'll say here when one gets through\.$/);
  assert.ok(warnings.some((line) => line.startsWith('schedule loop firing failed: ')), warnings.join(' | '));
});

test('through the gateway: a firing stopped from the dashboard or the control API posts nothing', async () => {
  const fetched = Promise.withResolvers<void>();
  const fetchFake = (async (_url: unknown, init?: RequestInit) => {
    fetched.resolve();
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  }) as typeof fetch;
  const { gateway, posts, warnings } = await gatewayWith(fetchFake);
  const failed = Promise.withResolvers<string>();
  gateway.bus.subscribe((event: StratusEvent) => {
    if (event.type === 'session.failed' && event.sessionId.startsWith('schedule:loop:')) {
      failed.resolve(event.sessionId);
    }
  });
  await gateway.start();
  try {
    await fetched.promise;
    const sessionId = (gateway.schedules().find((row) => row.id === 'loop')?.lastSessionId)!;
    assert.equal(gateway.abortTurns(sessionId, 'Stopped from the dashboard.'), 1);
    assert.equal(await failed.promise, sessionId);
    await until('the firing\'s failure line', () => warnings.some((line) => line.startsWith('schedule loop firing failed: Stopped from the dashboard.')));
    // Anything the failure would post goes out right after that line.
    await new Promise((resolve) => setTimeout(resolve, 100));
  } finally {
    await gateway.stop();
  }
  assert.deepEqual(posts, []);
});
