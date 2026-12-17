import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { JsonObject } from '@stratusagent/core';
import type { ScheduleRecord } from '@stratusagent/agents';
import { createSchedulerRuntime, SqliteScheduleStore, type PreviousRun, type SchedulerRuntimeOptions } from '../src/index.ts';

/*
 * A firing that starts well after its slot (the daemon was stopped or the
 * host asleep, or an earlier run held it back) is told when it was due and
 * how late it is. Without that its message is the saved prompt alone, and a
 * reminder set for 2pm that runs at 5pm reads to the agent as on time.
 */

interface Fired {
  sessionId: string;
  userMessage: string;
  metadata: JsonObject;
}

const NOW = new Date('2026-12-17T17:00:30.000Z');

const fireOnce = async (record: ScheduleRecord, overrides: Partial<SchedulerRuntimeOptions> = {}): Promise<Fired> => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'stratus-late-'));
  const store = new SqliteScheduleStore(path.join(home, 'sessions.db'));
  let resolve!: (fired: Fired) => void;
  const fired = new Promise<Fired>((done) => {
    resolve = done;
  });
  const runtime = createSchedulerRuntime({
    store,
    dispatch: async (input) => {
      resolve(input as Fired);
    },
    validateDestination: async () => {},
    sessionStatus: async () => undefined,
    hasAgent: () => true,
    limits: { minIntervalMs: 1, tickMs: 10, maxConcurrentPerAgent: 1 },
    now: () => NOW,
    log: () => {},
    warn: () => {},
    ...overrides,
  });
  store.insert(record);
  await runtime.start();
  const first = await fired;
  runtime.stop();
  await runtime.drain();
  store.close();
  return first;
};

const base = (overrides: Partial<ScheduleRecord>): ScheduleRecord => ({
  id: 'late-1',
  agentId: 'ava',
  cadence: { kind: 'at', at: '2026-12-17T14:00:00.000Z' },
  prompt: 'Remind Sam to call the bank.',
  createdAt: '2026-12-17T09:00:00.000Z',
  nextFireAt: '2026-12-17T14:00:00.000Z',
  ...overrides,
});

test('a one-shot that runs hours after its time is told when it was due and how late it is', async () => {
  const fired = await fireOnce(base({}));
  assert.equal(
    fired.userMessage,
    'Remind Sam to call the bank.\n\n'
      + 'This run was due at Thursday 2026-12-17 14:00 UTC and started 3 hours late. '
      + 'If the time matters to what it does or says, account for that.',
  );
});

test('a recurring catch-up names its lateness in minutes', async () => {
  const fired = await fireOnce(base({
    cadence: { kind: 'every', intervalMs: 3_600_000 },
    prompt: 'Post the hourly digest.',
    nextFireAt: '2026-12-17T16:55:00.000Z',
  }));
  assert.equal(
    fired.userMessage,
    'Post the hourly digest.\n\n'
      + 'This run was due at Thursday 2026-12-17 16:55 UTC and started 5 minutes late. '
      + 'If the time matters to what it does or says, account for that.',
  );
});

test('hours and minutes together, and days past two of them', async () => {
  const mixed = await fireOnce(base({ nextFireAt: '2026-12-17T15:59:00.000Z', cadence: { kind: 'at', at: '2026-12-17T15:59:00.000Z' } }));
  assert.match(mixed.userMessage, /started 1 hour 1 minute late\./);
  const day = await fireOnce(base({ nextFireAt: '2026-12-16T11:00:00.000Z', cadence: { kind: 'at', at: '2026-12-16T11:00:00.000Z' } }));
  assert.match(day.userMessage, /started 30 hours late\./);
  const days = await fireOnce(base({ nextFireAt: '2026-12-14T16:00:00.000Z', cadence: { kind: 'at', at: '2026-12-14T16:00:00.000Z' } }));
  assert.match(days.userMessage, /was due at Monday 2026-12-14 16:00 UTC and started 3 days late\./);
});

test('a firing less than a minute after its slot is on time and carries the prompt alone', async () => {
  const fired = await fireOnce(base({
    cadence: { kind: 'every', intervalMs: 3_600_000 },
    prompt: 'Post the hourly digest.',
    nextFireAt: '2026-12-17T16:59:31.000Z',
  }));
  assert.equal(fired.userMessage, 'Post the hourly digest.');
});

test('a firing a minute after its slot is late, to the second', async () => {
  const fired = await fireOnce(base({
    cadence: { kind: 'every', intervalMs: 3_600_000 },
    prompt: 'Post the hourly digest.',
    nextFireAt: '2026-12-17T16:59:30.000Z',
  }));
  assert.match(fired.userMessage, /^Post the hourly digest\.\n\nThis run was due at Thursday 2026-12-17 16:59 UTC and started 1 minute late\./);
});

test('a late firing that resumes a stopped run says it is late before it carries on', async () => {
  const previous = 'schedule:late-1:2026-12-17T15:30:00.000Z';
  const stopped: PreviousRun = {
    status: 'completed',
    stoppedEarly: { reason: 'turn-limit', continuations: 0, at: '2026-12-17T15:50:00.000Z' },
    reply: 'Half the digest is posted.',
    trust: 'agent',
  };
  const fired = await fireOnce(
    base({
      cadence: { kind: 'every', intervalMs: 3_600_000 },
      prompt: 'Post the hourly digest.',
      // Its following slot, 17:30, is still ahead: the one catch-up runs.
      nextFireAt: '2026-12-17T16:30:00.000Z',
      lastSessionId: previous,
      trust: 'agent',
    }),
    {
      sessionStatus: async (sessionId) => (sessionId === previous ? 'completed' : undefined),
      previousRun: async (sessionId) => (sessionId === previous ? stopped : undefined),
    },
  );
  const [prompt, late, resume] = fired.userMessage.split('\n\n');
  assert.equal(prompt, 'Post the hourly digest.');
  assert.match(late ?? '', /^This run was due at Thursday 2026-12-17 16:30 UTC and started 30 minutes late\./);
  assert.match(resume ?? '', /^Your last run of this schedule, at 2026-12-17T15:50:00\.000Z, stopped early/);
  assert.match(fired.userMessage, /Half the digest is posted\./);
});
