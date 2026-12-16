import test from 'node:test';
import assert from 'node:assert/strict';

import type { JsonObject, Session } from '@stratusagent/core';
import {
  canonicalDestination,
  createMessageReadTool,
  createMessageSendTool,
  createScheduleTools,
  MESSAGE_READ_MAX_LIMIT,
  MESSAGE_READ_BOOKMARK_BUDGET,
  MESSAGE_READ_IMAGE_BYTES,
  MESSAGE_READ_MAX_IMAGES,
  MESSAGE_READ_TEXT_BUDGET,
  describeCadence,
  describeSchedule,
  nextFireAfter,
  parseCronExpression,
  parseInterval,
  planScheduleExtension,
  SCHEDULE_AT_TOOL_NAME,
  SCHEDULE_CANCEL_TOOL_NAME,
  SCHEDULE_EVERY_TOOL_NAME,
  SCHEDULE_EXTEND_TOOL_NAME,
  SCHEDULE_ON_TOOL_NAME,
  SCHEDULE_LIST_TOOL_NAME,
  type ScheduleCreateInput,
  type ScheduleRecord,
  type SchedulerHandle,
} from '../src/index.ts';

const sessionFor = (agentId: string, sessionId = 'sess-1'): Session => {
  const now = new Date().toISOString();
  return {
    id: sessionId,
    agent: { id: agentId, name: agentId },
    status: 'running',
    messages: [],
    createdAt: now,
    updatedAt: now,
  };
};

// ---- cadence arithmetic ------------------------------------------------------

test('parseInterval reads one positive integer and one unit, nothing else', () => {
  assert.equal(parseInterval('90s'), 90_000);
  assert.equal(parseInterval('30m'), 1_800_000);
  assert.equal(parseInterval('2h'), 7_200_000);
  assert.equal(parseInterval('1d'), 86_400_000);
  for (const bad of ['', '10', 'm', '1.5h', '-5m', '0s', '10 m', '1w', '5ms']) {
    assert.equal(parseInterval(bad), undefined, `accepted: ${bad}`);
  }
});

test('cron parsing enforces five fields, ranges, and numeric values', () => {
  assert.throws(() => parseCronExpression('0 7 * *'), /five fields/);
  assert.throws(() => parseCronExpression('60 * * * *'), /out of range/);
  assert.throws(() => parseCronExpression('* 24 * * *'), /out of range/);
  assert.throws(() => parseCronExpression('* * * * mon'), /numbers only/);
  assert.throws(() => parseCronExpression('*/0 * * * *'), /step/);
  // Both 0 and 7 mean Sunday, so an expression using 7 matches a Sunday.
  const fields = parseCronExpression('0 7 * * 7');
  assert.ok(fields.daysOfWeek.has(0));
});

test('nextFireAfter advances an interval, searches a cron, and spends a one-shot', () => {
  const after = new Date(2026, 0, 15, 6, 30); // local, so the test is TZ-independent
  const everyNext = nextFireAfter({ kind: 'every', intervalMs: 60_000 }, after);
  assert.equal(everyNext?.getTime(), after.getTime() + 60_000);

  const cronNext = nextFireAfter({ kind: 'cron', expression: '0 7 * * *' }, after);
  assert.deepEqual(cronNext, new Date(2026, 0, 15, 7, 0));
  // From after 7am, the next 7am is tomorrow's.
  const cronFollowing = nextFireAfter({ kind: 'cron', expression: '0 7 * * *' }, cronNext!);
  assert.deepEqual(cronFollowing, new Date(2026, 0, 16, 7, 0));

  const future = new Date(Date.now() + 60_000).toISOString();
  assert.equal(nextFireAfter({ kind: 'at', at: future }, new Date())?.toISOString(), future);
  assert.equal(nextFireAfter({ kind: 'at', at: future }, new Date(Date.parse(future) + 1)), undefined);
});

test('a cron expression that matches no real date has no next fire', () => {
  assert.equal(nextFireAfter({ kind: 'cron', expression: '0 0 31 2 *' }, new Date()), undefined);
});

test('day-of-month and day-of-week are OR when both are restricted (vixie semantics)', () => {
  // Jan 15 2026 is a Thursday (dow 4). "1st of the month, and Mondays":
  // from the 15th, the next match is the first Monday, not Feb 1st.
  const after = new Date(2026, 0, 15, 12, 0);
  const next = nextFireAfter({ kind: 'cron', expression: '0 9 1 * 1' }, after);
  assert.deepEqual(next, new Date(2026, 0, 19, 9, 0));
});

/**
 * Runs `body` with the process's local zone set to `timeZone`. Node rereads
 * TZ when it is assigned, so local-time Dates follow it at once.
 */
const inTimeZone = (timeZone: string, body: () => void): void => {
  const saved = process.env.TZ;
  process.env.TZ = timeZone;
  try {
    body();
  } finally {
    if (saved === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = saved;
    }
  }
};

/** The next `count` firings of a cron after `fromIso`, as ISO strings. */
const cronFirings = (expression: string, fromIso: string, count: number): string[] => {
  const firings: string[] = [];
  let after = new Date(fromIso);
  for (let index = 0; index < count; index += 1) {
    const next = nextFireAfter({ kind: 'cron', expression }, after);
    assert.ok(next, `"${expression}" fires after ${after.toISOString()}`);
    firings.push(next.toISOString());
    after = next;
  }
  return firings;
};

// US Eastern in 2025: clocks fell back at 06:00Z on Nov 2 (02:00 EDT became
// 01:00 EST, so 01:00-01:59 happened twice) and sprang forward at 07:00Z on
// Mar 9 (02:00 EST became 03:00 EDT, so 02:00-02:59 never happened).
test('when clocks fall back, a cron with a wildcard minute or hour fires through the repeated hour too (vixie)', () => {
  inTimeZone('America/New_York', () => {
    assert.equal(new Date('2025-11-02T06:00:00Z').getHours(), 1, 'the zone applied');
    // Hourly: 01:00 EDT, 01:00 EST, 02:00 EST. Never two hours without a firing.
    assert.deepEqual(cronFirings('0 * * * *', '2025-11-02T04:30:00Z', 3), [
      '2025-11-02T05:00:00.000Z',
      '2025-11-02T06:00:00.000Z',
      '2025-11-02T07:00:00.000Z',
    ]);
    assert.deepEqual(cronFirings('14,44 * * * *', '2025-11-02T04:50:00Z', 5), [
      '2025-11-02T05:14:00.000Z',
      '2025-11-02T05:44:00.000Z',
      '2025-11-02T06:14:00.000Z',
      '2025-11-02T06:44:00.000Z',
      '2025-11-02T07:14:00.000Z',
    ]);
    // A wildcard minute in a fixed hour runs through both passes of that hour.
    assert.deepEqual(cronFirings('*/30 1 * * *', '2025-11-02T04:00:00Z', 5), [
      '2025-11-02T05:00:00.000Z',
      '2025-11-02T05:30:00.000Z',
      '2025-11-02T06:00:00.000Z',
      '2025-11-02T06:30:00.000Z',
      '2025-11-03T06:00:00.000Z',
    ]);
    // Asked from inside the second pass, the next firing is the next minute of it.
    assert.equal(
      nextFireAfter({ kind: 'cron', expression: '* * * * *' }, new Date('2025-11-02T06:00:30Z'))?.toISOString(),
      '2025-11-02T06:01:00.000Z',
    );
  });
});

test('when clocks fall back, a fixed-time cron fires once, on the first pass', () => {
  inTimeZone('America/New_York', () => {
    assert.deepEqual(cronFirings('30 1 * * *', '2025-11-01T12:00:00Z', 2), [
      '2025-11-02T05:30:00.000Z', // 01:30 EDT
      '2025-11-03T06:30:00.000Z', // 01:30 EST the next night
    ]);
    // From inside the repeated hour, 01:30 EST is not a second firing.
    assert.equal(
      nextFireAfter({ kind: 'cron', expression: '30 1 * * *' }, new Date('2025-11-02T06:10:00Z'))?.toISOString(),
      '2025-11-03T06:30:00.000Z',
    );
  });
});

test('when clocks spring forward, a cron skips the missing hour and a missing time runs at the next real one', () => {
  inTimeZone('America/New_York', () => {
    assert.deepEqual(cronFirings('0 * * * *', '2025-03-09T05:30:00Z', 3), [
      '2025-03-09T06:00:00.000Z', // 01:00 EST
      '2025-03-09T07:00:00.000Z', // 03:00 EDT, an hour later
      '2025-03-09T08:00:00.000Z',
    ]);
    assert.deepEqual(cronFirings('30 2 * * *', '2025-03-08T12:00:00Z', 2), [
      '2025-03-09T07:30:00.000Z', // no 02:30 that night: 03:30 EDT
      '2025-03-10T06:30:00.000Z',
    ]);
  });
});

test('describeCadence renders the operator-facing line', () => {
  assert.equal(describeCadence({ kind: 'every', intervalMs: 1_800_000 }), 'every 30m');
  assert.equal(describeCadence({ kind: 'cron', expression: '0 7 * * *' }), 'cron 0 7 * * *');
  assert.equal(describeCadence({ kind: 'at', at: '2026-09-01T07:00:00.000Z' }), 'once at 2026-09-01T07:00:00.000Z');
});

// ---- slowing a schedule ------------------------------------------------------

const recurring = (cadence: ScheduleRecord['cadence'], nextFireAt: string, overrides: Partial<ScheduleRecord> = {}): ScheduleRecord => ({
  id: 'sched-1',
  agentId: 'ava',
  cadence,
  prompt: 'check the repo',
  createdAt: '2026-01-15T00:00:00.000Z',
  nextFireAt,
  ...overrides,
});

test('slowing an interval schedule keeps its phase: the last slot plus the new interval', () => {
  const next = new Date(2026, 0, 15, 6, 40);
  const record = recurring({ kind: 'every', intervalMs: 1_800_000 }, next.toISOString());
  const planned = planScheduleExtension(record, { kind: 'every', intervalMs: 7_200_000 }, new Date(2026, 0, 15, 6, 15));
  // Last slot 6:10, so the first slot at the new pace is 8:10, never sooner than 6:40.
  assert.deepEqual(planned, new Date(2026, 0, 15, 8, 10));
});

test('an interval schedule only gets longer, and only as an interval', () => {
  const record = recurring({ kind: 'every', intervalMs: 7_200_000 }, new Date().toISOString());
  const now = new Date();
  assert.throws(() => planScheduleExtension(record, { kind: 'every', intervalMs: 1_800_000 }, now), /isn't slower than every 2h/);
  assert.throws(() => planScheduleExtension(record, { kind: 'every', intervalMs: 7_200_000 }, now), /isn't slower than every 2h/);
  assert.throws(() => planScheduleExtension(record, { kind: 'cron', expression: '0 7 * * *' }, now), /longer "every"/);
  // Past year 9999 a slot sorts as due on every tick, so that's refused, not stored.
  assert.throws(() => planScheduleExtension(record, { kind: 'every', intervalMs: parseInterval('3000000d')! }, now), /too long to schedule/);
});

test('a cron schedule takes only a cron that fires at some of the times it already does', () => {
  const now = new Date(2026, 0, 15, 21, 15); // a Thursday
  const halfHourly = recurring({ kind: 'cron', expression: '10,40 * * * *' }, new Date(2026, 0, 15, 21, 40).toISOString());
  assert.deepEqual(
    planScheduleExtension(halfHourly, { kind: 'cron', expression: '10 */2 * * *' }, now),
    new Date(2026, 0, 15, 22, 10),
  );
  // Fewer firings, but at minutes the current one never uses.
  assert.throws(() => planScheduleExtension(halfHourly, { kind: 'cron', expression: '0 */2 * * *' }, now), /fires at times/);
  // The same times spelled another way slow nothing.
  assert.throws(() => planScheduleExtension(halfHourly, { kind: 'cron', expression: '40,10 * * * *' }, now), /same times/);
  assert.throws(() => planScheduleExtension(halfHourly, { kind: 'every', intervalMs: 7_200_000 }, now), /a cron that fires/);

  const daily = recurring({ kind: 'cron', expression: '0 9 * * *' }, new Date(2026, 0, 16, 9, 0).toISOString());
  assert.deepEqual(planScheduleExtension(daily, { kind: 'cron', expression: '0 9 * * 1' }, now), new Date(2026, 0, 19, 9, 0));
  assert.deepEqual(planScheduleExtension(daily, { kind: 'cron', expression: '0 9 * 3 *' }, now), new Date(2026, 2, 1, 9, 0));
  // Matches no real date: that is a cancel, and says so.
  assert.throws(() => planScheduleExtension(daily, { kind: 'cron', expression: '0 9 31 2 *' }, now), /never fires/);

  // Day fields: Mondays only is not inside "the 1st of each month", and with
  // both day fields set a day matches on either (vixie), so "the 1st, and
  // Mondays" is not inside "Mondays" while "Mondays" is inside it.
  const firsts = recurring({ kind: 'cron', expression: '0 9 1 * *' }, new Date(2026, 1, 1, 9, 0).toISOString());
  assert.throws(() => planScheduleExtension(firsts, { kind: 'cron', expression: '0 9 * * 1' }, now), /fires at times/);
  const mondays = recurring({ kind: 'cron', expression: '0 9 * * 1' }, new Date(2026, 0, 19, 9, 0).toISOString());
  assert.throws(() => planScheduleExtension(mondays, { kind: 'cron', expression: '0 9 1 * 1' }, now), /fires at times/);
  const firstsAndMondays = recurring({ kind: 'cron', expression: '0 9 1 * 1' }, new Date(2026, 0, 19, 9, 0).toISOString());
  assert.deepEqual(planScheduleExtension(firstsAndMondays, { kind: 'cron', expression: '0 9 * * 1' }, now), new Date(2026, 0, 19, 9, 0));
});

test('slowing a fixed-time cron to a wildcard one is refused, since the wildcard one also fires in a repeated hour', () => {
  const now = new Date(2026, 0, 15, 21, 15);
  // The same minutes and hours, but `*/30` fires through both passes of a
  // repeated 01:00 hour where `0,30` fires once.
  const fixed = recurring({ kind: 'cron', expression: '0,30 1 * * *' }, new Date(2026, 0, 16, 1, 0).toISOString());
  assert.throws(() => planScheduleExtension(fixed, { kind: 'cron', expression: '*/30 1 * * *' }, now), /fires at times/);
  // The other way drops those second-pass firings, so it is slower.
  const wildcard = recurring({ kind: 'cron', expression: '*/30 1 * * *' }, new Date(2026, 0, 16, 1, 0).toISOString());
  assert.deepEqual(planScheduleExtension(wildcard, { kind: 'cron', expression: '0,30 1 * * *' }, now), new Date(2026, 0, 16, 1, 0));
});

test('a one-shot and an event trigger cannot be slowed', () => {
  const now = new Date();
  const once = recurring({ kind: 'at', at: new Date(Date.now() + 60_000).toISOString() }, new Date(Date.now() + 60_000).toISOString());
  assert.throws(() => planScheduleExtension(once, { kind: 'every', intervalMs: 7_200_000 }, now), /only a recurring schedule/);
  const trigger: ScheduleRecord = {
    id: 'trig-1',
    agentId: 'ava',
    cadence: { kind: 'event', source: 'github', filter: { exact: { type: 'push' } } },
    prompt: 'look',
    createdAt: new Date().toISOString(),
  };
  assert.throws(() => planScheduleExtension(trigger, { kind: 'every', intervalMs: 7_200_000 }, now), /only a recurring schedule/);
});

test('a slowed schedule lists the cadence it was approved at beside the one it runs at', () => {
  const record = recurring({ kind: 'every', intervalMs: 7_200_000 }, new Date().toISOString(), {
    approvedCadence: { kind: 'every', intervalMs: 1_800_000 },
  });
  const described = describeSchedule(record);
  assert.equal(described.cadence, 'every 2h');
  assert.equal(described.approvedCadence, 'every 30m');
  const { approvedCadence: _approved, ...asSet } = record;
  assert.equal(describeSchedule(asSet).approvedCadence, undefined);
});

test('canonicalDestination normalizes the channel kind, never the native id', () => {
  assert.equal(canonicalDestination({ channel: 'Slack', to: 'C0123' }), 'slack:C0123');
  assert.notEqual(canonicalDestination({ channel: 'slack', to: 'c0123' }), 'slack:C0123');
});

// ---- schedule tools ----------------------------------------------------------

interface HandleCalls {
  created: ScheduleCreateInput[];
  cancelled: Array<{ agentId: string; scheduleId: string }>;
  extended: Array<{ agentId: string; scheduleId: string; cadence: ScheduleRecord['cadence'] }>;
}

const fakeHandle = (records: ScheduleRecord[] = []): SchedulerHandle & HandleCalls => {
  const handle: SchedulerHandle & HandleCalls = {
    created: [],
    cancelled: [],
    extended: [],
    async create(input) {
      handle.created.push(input);
      return {
        id: 'sched-1',
        agentId: input.agentId,
        cadence: input.cadence,
        prompt: input.prompt,
        ...(input.destination ? { destination: input.destination } : {}),
        createdAt: new Date().toISOString(),
        nextFireAt: new Date(Date.now() + 60_000).toISOString(),
      };
    },
    async list(agentId) {
      return records.filter((record) => record.agentId === agentId);
    },
    async cancel(agentId, scheduleId) {
      handle.cancelled.push({ agentId, scheduleId });
      return records.some((record) => record.id === scheduleId && record.agentId === agentId);
    },
    async extend(agentId, scheduleId, cadence) {
      handle.extended.push({ agentId, scheduleId, cadence });
      const found = records.find((record) => record.id === scheduleId && record.agentId === agentId);
      return found ? { ...found, cadence, approvedCadence: found.approvedCadence ?? found.cadence } : undefined;
    },
  };
  return handle;
};

const toolNamed = (tools: ReturnType<typeof createScheduleTools>, name: string) => {
  const tool = tools.find((candidate) => candidate.name === name);
  assert.ok(tool, `no tool ${name}`);
  return tool;
};

test('the schedule toolset splits risk: creation is gated, list, cancel and extend are safe', () => {
  const tools = createScheduleTools(fakeHandle());
  const byName = new Map(tools.map((tool) => [tool.name, tool.risk]));
  assert.equal(byName.get('schedule.every'), 'gated');
  assert.equal(byName.get('schedule.at'), 'gated');
  assert.equal(byName.get('schedule.on'), 'gated');
  assert.equal(byName.get('schedule.list'), 'safe');
  assert.equal(byName.get('schedule.cancel'), 'safe');
  // Slowing only ever removes firings a person already approved, like cancel.
  assert.equal(byName.get('schedule.extend'), 'safe');
  // Only the listing changes nothing, so only it may run alongside other calls.
  assert.deepEqual(tools.filter((tool) => tool.readOnly === true).map((tool) => tool.name), ['schedule.list']);
});

test('schedule.every takes exactly one of an interval or a cron expression', async () => {
  const handle = fakeHandle();
  const every = toolNamed(createScheduleTools(handle), SCHEDULE_EVERY_TOOL_NAME);
  const session = sessionFor('ava');

  await assert.rejects(() => every.execute({ prompt: 'check' }, session), /exactly one/);
  await assert.rejects(() => every.execute({ every: '30m', cron: '0 7 * * *', prompt: 'check' }, session), /exactly one/);
  await assert.rejects(() => every.execute({ every: 'soonish', prompt: 'check' }, session), /Not an interval/);
  await assert.rejects(() => every.execute({ cron: 'every morning', prompt: 'check' }, session), /five fields/);
  await assert.rejects(() => every.execute({ every: '30m', prompt: '  ' }, session), /non-empty "prompt"/);

  await every.execute({ every: '30m', prompt: 'check the repo' }, session);
  assert.deepEqual(handle.created[0]?.cadence, { kind: 'every', intervalMs: 1_800_000 });
  assert.equal(handle.created[0]?.agentId, 'ava');
  assert.equal(handle.created[0]?.createdBy, 'sess-1');
  assert.equal(handle.created[0]?.destination, undefined);

  await every.execute(
    { cron: '0 7 * * *', prompt: 'morning report', destination: { channel: 'Slack', to: ' C0123 ' } },
    session,
  );
  assert.deepEqual(handle.created[1]?.cadence, { kind: 'cron', expression: '0 7 * * *' });
  assert.deepEqual(handle.created[1]?.destination, { channel: 'slack', to: 'C0123' });
});

test('schedule.on sets an event trigger: a source, a parsed filter, and optional quiet hours and hourly cap', async () => {
  const handle = fakeHandle();
  const on = toolNamed(createScheduleTools(handle), SCHEDULE_ON_TOOL_NAME);
  const session = sessionFor('atlas');
  const filter = { all: [
    { exact: { actor: 'chatgpt-codex-connector[bot]', author: 'atlasatstratuslabs[bot]' } },
    { prefix: { type: 'com.github.pull_request_review.submitted', 'data.review.body': '<!-- codex-review-receipt:v1 -->' } },
  ] };
  await on.execute({
    source: ' github ',
    filter,
    prompt: 'Codex reviewed your PR. Handle it.',
    quietHours: { from: '22:00', to: '07:00', timeZone: 'America/New_York' },
    maxPerHour: 6,
    destination: { channel: 'slack', to: 'C0EXAMPLE01' },
  }, session);
  assert.deepEqual(handle.created[0]?.cadence, {
    kind: 'event',
    source: 'github',
    filter,
    quietHours: { from: '22:00', to: '07:00', timeZone: 'America/New_York' },
    maxPerHour: 6,
  });
  assert.equal(handle.created[0]?.prompt, 'Codex reviewed your PR. Handle it.');
  assert.deepEqual(handle.created[0]?.destination, { channel: 'slack', to: 'C0EXAMPLE01' });

  await on.execute({ source: 'board', filter: { exact: { type: 'card.moved' } }, prompt: 'A card moved.' }, session);
  assert.deepEqual(handle.created[1]?.cadence, { kind: 'event', source: 'board', filter: { exact: { type: 'card.moved' } } });
});

test('schedule.on refuses what it could never match on, before anyone is asked to approve it', async () => {
  const handle = fakeHandle();
  const on = toolNamed(createScheduleTools(handle), SCHEDULE_ON_TOOL_NAME);
  const session = sessionFor('atlas');
  const base = { source: 'github', filter: { exact: { type: 't' } }, prompt: 'p' };
  await assert.rejects(() => on.execute({ ...base, source: '' }, session), /"source"/);
  await assert.rejects(() => on.execute({ ...base, filter: { regex: { type: '.*' } } }, session), /"regex" is not a supported filter dialect/);
  await assert.rejects(() => on.execute({ source: 'github', prompt: 'p' }, session), /filter/);
  await assert.rejects(() => on.execute({ ...base, prompt: ' ' }, session), /non-empty "prompt"/);
  await assert.rejects(() => on.execute({ ...base, quietHours: { from: '22:00', to: '07:00' } }, session), /timeZone/);
  for (const maxPerHour of [0, 121, 1.5, '6']) {
    await assert.rejects(() => on.execute({ ...base, maxPerHour }, session), /maxPerHour/, `accepted ${String(maxPerHour)}`);
  }
  assert.equal(handle.created.length, 0);
});

test('an event trigger lists with its source and filter, and no next firing', () => {
  const described = describeSchedule({
    id: 'sched-ev',
    agentId: 'atlas',
    cadence: { kind: 'event', source: 'github', filter: { exact: { type: 't' } }, maxPerHour: 6 },
    prompt: 'p',
    createdAt: '2026-10-28T00:00:00.000Z',
  });
  assert.equal(described.cadence, 'on github events');
  assert.deepEqual(described.event, { source: 'github', filter: { exact: { type: 't' } }, maxPerHour: 6 });
  assert.equal(described.nextFireAt, undefined);
  const plain = describeSchedule({
    id: 'sched-1', agentId: 'atlas', cadence: { kind: 'every', intervalMs: 60_000 }, prompt: 'p', createdAt: '2026-10-28T00:00:00.000Z',
  });
  assert.equal(plain.event, undefined);
});

test('a malformed destination is refused, never silently dropped', async () => {
  const handle = fakeHandle();
  const every = toolNamed(createScheduleTools(handle), SCHEDULE_EVERY_TOOL_NAME);
  await assert.rejects(
    () => every.execute({ every: '30m', prompt: 'check', destination: { channel: 'slack' } }, sessionFor('ava')),
    /"destination" must be/,
  );
  assert.equal(handle.created.length, 0);
});

// ---- reporting back into the thread a schedule was set from -----------------

const threadSession = (room: JsonObject, channel = 'slack'): Session => ({
  ...sessionFor('ava', 'slack:ava:T1:C0123ABCD:1791400000.000100'),
  metadata: { channel, conversation: room },
});
const IN_THREAD = { kind: 'public', id: 'C0123ABCD', thread: true, threadRoot: '1791400000.000100' };

test('a schedule set from a thread reports into that thread by default', async () => {
  const handle = fakeHandle();
  const every = toolNamed(createScheduleTools(handle), SCHEDULE_EVERY_TOOL_NAME);
  const result = await every.execute(
    { every: '30m', prompt: 'watch PR 72', destination: { channel: 'slack', to: 'C0123ABCD' } },
    threadSession(IN_THREAD),
  ) as JsonObject;
  assert.deepEqual(handle.created[0]?.destination, { channel: 'slack', to: 'C0123ABCD', thread: '1791400000.000100' });
  // The model and the operator see where reports go.
  assert.equal((result.schedule as JsonObject).thread, '1791400000.000100');
  assert.equal((result.schedule as JsonObject).destination, 'slack:C0123ABCD');
});

test('the origin thread is not applied to another conversation, a top-level origin, or a broadcast', async () => {
  const handle = fakeHandle();
  const every = toolNamed(createScheduleTools(handle), SCHEDULE_EVERY_TOOL_NAME);
  const input = (to: string, extra: JsonObject = {}) => ({ every: '30m', prompt: 'p', destination: { channel: 'slack', to }, ...extra });

  await every.execute(input('C9999ZZZZ'), threadSession(IN_THREAD));
  await every.execute(input('C0123ABCD', { topLevel: true }), threadSession(IN_THREAD));
  await every.execute(input('C0123ABCD'), threadSession({ kind: 'public', id: 'C0123ABCD' }));
  // A direct message records no room id, so nothing is captured there.
  await every.execute(input('D0123ABCD'), threadSession({ kind: 'direct' }));
  // Another channel kind with the same native id is another conversation.
  await every.execute(input('C0123ABCD'), threadSession(IN_THREAD, 'teams'));
  // No room at all (the CLI, the control API).
  await every.execute(input('C0123ABCD'), sessionFor('ava'));
  for (const created of handle.created) {
    assert.equal(created.destination?.thread, undefined, JSON.stringify(created.destination));
  }
});

test('an explicit destination thread is kept, and contradicting topLevel is refused', async () => {
  const handle = fakeHandle();
  const every = toolNamed(createScheduleTools(handle), SCHEDULE_EVERY_TOOL_NAME);
  await every.execute(
    { every: '30m', prompt: 'p', destination: { channel: 'slack', to: 'C0123ABCD', thread: ' 1791500000.000200 ' } },
    threadSession(IN_THREAD),
  );
  assert.equal(handle.created[0]?.destination?.thread, '1791500000.000200');
  await assert.rejects(
    () => every.execute({ every: '30m', prompt: 'p', topLevel: true, destination: { channel: 'slack', to: 'C1', thread: '1.2' } }, sessionFor('ava')),
    /either a destination "thread" or "topLevel"/,
  );
  await assert.rejects(
    () => every.execute({ every: '30m', prompt: 'p', topLevel: 'yes', destination: { channel: 'slack', to: 'C1' } }, sessionFor('ava')),
    /"topLevel" must be true or false/,
  );
  assert.equal(handle.created.length, 1);
});

test('message.send goes to the host default thread only when the call names none and is not topLevel', async () => {
  const sends: Array<Parameters<Parameters<typeof createMessageSendTool>[0]>[0]> = [];
  const asked: string[] = [];
  const tool = createMessageSendTool(async (input) => {
    sends.push(input);
    return { id: '1791600000.000300' };
  }, {
    defaultThread: (_session, destination) => {
      asked.push(canonicalDestination(destination));
      return destination.to === 'C9' ? '1791400000.000100' : undefined;
    },
  });
  const report = await tool.execute({ destination: { channel: 'slack', to: 'C9' }, text: 'report' }, sessionFor('ava')) as JsonObject;
  assert.equal(sends[0]?.thread, '1791400000.000100');
  assert.equal(report.thread, '1791400000.000100');

  await tool.execute({ destination: { channel: 'slack', to: 'C9' }, text: 'x', thread: '1.2' }, sessionFor('ava'));
  assert.equal(sends[1]?.thread, '1.2');
  const top = await tool.execute({ destination: { channel: 'slack', to: 'C9' }, text: 'x', topLevel: true }, sessionFor('ava')) as JsonObject;
  assert.equal(sends[2]?.thread, undefined);
  assert.equal(top.thread, '1791600000.000300');
  await tool.execute({ destination: { channel: 'slack', to: 'C8' }, text: 'x' }, sessionFor('ava'));
  assert.equal(sends[3]?.thread, undefined);
  await assert.rejects(
    () => tool.execute({ destination: { channel: 'slack', to: 'C9' }, text: 'x', thread: '1.2', topLevel: true }, sessionFor('ava')),
    /either "thread" or "topLevel": true/,
  );
  // Asked only when the call left the thread to the host.
  assert.deepEqual(asked, ['slack:C9', 'slack:C8']);
});

test('schedule.at refuses the past and malformed timestamps', async () => {
  const handle = fakeHandle();
  const at = toolNamed(createScheduleTools(handle), 'schedule.at');
  const session = sessionFor('ava');
  await assert.rejects(() => at.execute({ at: 'tomorrow', prompt: 'x' }, session), /Not a timestamp/);
  await assert.rejects(() => at.execute({ at: '2020-01-01T00:00:00Z', prompt: 'x' }, session), /in the past/);
  await at.execute({ at: new Date(Date.now() + 60_000).toISOString(), prompt: 'remind me' }, session);
  assert.equal(handle.created[0]?.cadence.kind, 'at');
});

test('schedule.at refuses a date its month does not have instead of rolling it into the next month', async () => {
  const handle = fakeHandle();
  const at = toolNamed(createScheduleTools(handle), 'schedule.at');
  const session = sessionFor('ava');
  // Date reads each of these as a real time days later (2031-03-01, 07-01,
  // 03-02), so each would fire on a day nobody named.
  await assert.rejects(
    () => at.execute({ at: '2031-02-29T07:00:00', prompt: 'x' }, session),
    /^Error: There is no 2031-02-29: February 2031 has 28 days\.$/,
  );
  await assert.rejects(() => at.execute({ at: '2031-06-31T07:00', prompt: 'x' }, session), /June 2031 has 30 days/);
  await assert.rejects(() => at.execute({ at: '2031-02-30T07:00:00Z', prompt: 'x' }, session), /There is no 2031-02-30/);
  await assert.rejects(() => at.execute({ at: '2031-02-30T07:00:00+05:00', prompt: 'x' }, session), /There is no 2031-02-30/);
  await assert.rejects(() => at.execute({ at: '2031/02/30 07:00', prompt: 'x' }, session), /There is no 2031\/02\/30/);
  await assert.rejects(() => at.execute({ at: '2100-02-29T07:00:00', prompt: 'x' }, session), /February 2100 has 28 days/);
  assert.equal(handle.created.length, 0);

  // Real dates still schedule, at the time Date gives them.
  for (const text of ['2032-02-29T07:00:00', '2400-02-29T07:00:00', '2031-01-31T07:00:00', '2031-04-30T24:00:00', '2031-12-31T23:59:00Z']) {
    await at.execute({ at: text, prompt: 'x' }, session);
    assert.equal((handle.created.at(-1)?.cadence as { at: string }).at, new Date(text).toISOString(), text);
  }
  assert.equal(handle.created.length, 5);
});

test('the schedule tools name the host time zone their local times are read in', async () => {
  // "Local time" alone names no zone a model can see: it is told the time
  // in UTC, so the same "2pm" would fire five hours apart on a Mac in New
  // York and on a host running UTC.
  const built = (timeZone: string) => {
    let tools: ReturnType<typeof createScheduleTools> = [];
    inTimeZone(timeZone, () => {
      tools = createScheduleTools(fakeHandle());
    });
    const property = (name: string, key: string): string =>
      ((toolNamed(tools, name).parameters as { properties: Record<string, { description: string }> }).properties[key]?.description ?? '');
    return { tools, at: property(SCHEDULE_AT_TOOL_NAME, 'at'), cron: property(SCHEDULE_EVERY_TOOL_NAME, 'cron') };
  };
  const newYork = built('America/New_York');
  assert.ok(newYork.at.includes("this host's local time (America/New_York) unless it ends in Z or an offset"), newYork.at);
  assert.ok(newYork.cron.includes("this host's local time (America/New_York)"), newYork.cron);
  const tokyo = built('Asia/Tokyo');
  assert.ok(tokyo.at.includes("this host's local time (Asia/Tokyo)"), tokyo.at);
  assert.ok(tokyo.cron.includes("this host's local time (Asia/Tokyo)"), tokyo.cron);
  // The zone the tools were built in, even once the process's has moved on.
  await assert.rejects(
    () => toolNamed(tokyo.tools, SCHEDULE_AT_TOOL_NAME).execute({ at: '2031-03-01', prompt: 'x' }, sessionFor('ava')),
    (error: Error) => error.message.includes("for 9 AM on this host's clock (Asia/Tokyo), or end it with Z"),
  );
});

test('schedule.at takes an ISO-8601 time, not a bare date or a shape Date reads its own way', async () => {
  const handle = fakeHandle();
  const at = toolNamed(createScheduleTools(handle), 'schedule.at');
  const session = sessionFor('ava');
  // A date alone is midnight UTC to Date (the evening before, west of
  // Greenwich), or local midnight once it has slashes or one-digit parts:
  // either way a time nobody named.
  for (const text of ['2031-03-01', '2031/03/01', '2031-3-1', ' 2031-03-01 ']) {
    await assert.rejects(
      () => at.execute({ at: text, prompt: 'x' }, session),
      (error: Error) => error.message.startsWith(`${text.trim()} names a day but no time. Add one, like 2026-09-01T09:00:00`),
      text,
    );
  }
  // Shapes Date reads by its own rules: month and day in either order, a
  // bare year, words (which still roll a missing day into the next month).
  // And a date that is no day at all is not one missing its time.
  for (const text of ['01/02/2031', '01/02/2031 07:00', '2031', 'Feb 30 2031 7:00', 'March 3 2031 9:00', 'Mon, 03 Mar 2031 07:00:00 GMT', '2031-13-01']) {
    await assert.rejects(
      () => at.execute({ at: text, prompt: 'x' }, session),
      (error: Error) => error.message === `Not a timestamp: "${text}". Use ISO-8601, e.g. 2026-09-01T07:00:00.`,
      text,
    );
  }
  assert.equal(handle.created.length, 0);

  // Each ISO shape with a time still schedules, read as before.
  const accepted = [
    '2031-03-01T07:00',
    '2031-03-01 07:00',
    '2031/03/01 07:00',
    '2031-3-1 07:00',
    '2031-03-01T07:00:00.5',
    '2031-03-01T07:00:00+0500',
    '2031-03-01T07:00:00-05:00',
    '2031-03-01t07:00z',
  ];
  for (const text of accepted) {
    await at.execute({ at: text, prompt: 'x' }, session);
    assert.equal((handle.created.at(-1)?.cadence as { at: string }).at, new Date(text).toISOString(), text);
  }
  assert.equal(handle.created.length, accepted.length);
});

test('schedule.list and schedule.cancel act as the calling agent, never another', async () => {
  const records: ScheduleRecord[] = [
    {
      id: 'sched-ava',
      agentId: 'ava',
      cadence: { kind: 'every', intervalMs: 60_000 },
      prompt: 'mine',
      createdAt: new Date().toISOString(),
      nextFireAt: new Date().toISOString(),
    },
    {
      id: 'sched-bea',
      agentId: 'bea',
      cadence: { kind: 'every', intervalMs: 60_000 },
      prompt: 'not mine',
      createdAt: new Date().toISOString(),
      nextFireAt: new Date().toISOString(),
    },
  ];
  const handle = fakeHandle(records);
  const tools = createScheduleTools(handle);

  const listed = await toolNamed(tools, SCHEDULE_LIST_TOOL_NAME).execute({}, sessionFor('ava')) as {
    schedules: JsonObject[];
  };
  assert.deepEqual(listed.schedules.map((entry) => entry.id), ['sched-ava']);

  const cancel = toolNamed(tools, SCHEDULE_CANCEL_TOOL_NAME);
  await assert.rejects(() => cancel.execute({ id: 'sched-bea' }, sessionFor('ava')), /No schedule of yours/);
  const cancelled = await cancel.execute({ id: 'sched-ava' }, sessionFor('ava')) as JsonObject;
  assert.equal(cancelled.cancelled, true);
  assert.deepEqual(handle.cancelled.at(-1), { agentId: 'ava', scheduleId: 'sched-ava' });
});

test('schedule.extend is safe, slows only the calling agent\'s schedule, and takes exactly one of every or cron', async () => {
  const records: ScheduleRecord[] = [
    {
      id: 'sched-ava',
      agentId: 'ava',
      cadence: { kind: 'every', intervalMs: 1_800_000 },
      prompt: 'mine',
      createdAt: new Date().toISOString(),
      nextFireAt: new Date().toISOString(),
    },
  ];
  const handle = fakeHandle(records);
  const extend = toolNamed(createScheduleTools(handle), SCHEDULE_EXTEND_TOOL_NAME);
  assert.equal(extend.risk, 'safe');
  assert.notEqual(extend.readOnly, true);
  const session = sessionFor('ava');

  await assert.rejects(() => extend.execute({ every: '2h' }, session), /non-empty "id"/);
  await assert.rejects(() => extend.execute({ id: 'sched-ava' }, session), /exactly one/);
  await assert.rejects(() => extend.execute({ id: 'sched-ava', every: '2h', cron: '0 7 * * *' }, session), /exactly one/);
  await assert.rejects(() => extend.execute({ id: 'sched-ava', every: 'later' }, session), /Not an interval/);
  await assert.rejects(() => extend.execute({ id: 'sched-ava', cron: 'hourly' }, session), /five fields/);
  assert.equal(handle.extended.length, 0);

  await assert.rejects(() => extend.execute({ id: 'sched-bea', every: '2h' }, session), /No schedule of yours has id sched-bea/);
  await assert.rejects(() => extend.execute({ id: 'sched-ava', every: '2h' }, sessionFor('bea')), /No schedule of yours/);

  const result = await extend.execute({ id: ' sched-ava ', every: '2h' }, session) as { extended: boolean; schedule: JsonObject };
  assert.equal(result.extended, true);
  assert.equal(result.schedule.cadence, 'every 2h');
  assert.equal(result.schedule.approvedCadence, 'every 30m');
  // Not the prompt: another session may have written it, at a lower label.
  assert.equal(result.schedule.prompt, undefined);
  assert.deepEqual(handle.extended.at(-1), { agentId: 'ava', scheduleId: 'sched-ava', cadence: { kind: 'every', intervalMs: 7_200_000 } });

  await extend.execute({ id: 'sched-ava', cron: '10 */2 * * *' }, session);
  assert.deepEqual(handle.extended.at(-1)?.cadence, { kind: 'cron', expression: '10 */2 * * *' });
});

// ---- message.send ------------------------------------------------------------

test('message.send is gated and names its destination for the policy', async () => {
  const sends: Array<{ agentId: string; destination: { channel: string; to: string }; text: string }> = [];
  const tool = createMessageSendTool(async (input) => {
    sends.push(input);
  });

  assert.equal(tool.risk, 'gated');
  assert.equal(tool.destinationFor?.({ destination: { channel: 'Slack', to: 'C9' }, text: 'x' }), 'slack:C9');
  // A malformed destination is judged by risk alone, not mis-canonicalized.
  assert.equal(tool.destinationFor?.({ destination: { channel: 'slack' }, text: 'x' }), undefined);

  await assert.rejects(() => tool.execute({ destination: { channel: 'slack' }, text: 'x' }, sessionFor('ava')), /requires "destination"/);
  await assert.rejects(() => tool.execute({ destination: { channel: 'slack', to: 'C9' }, text: '  ' }, sessionFor('ava')), /non-empty "text"/);

  const result = await tool.execute(
    { destination: { channel: 'slack', to: 'C9' }, text: 'all green' },
    sessionFor('ava'),
  ) as JsonObject;
  assert.deepEqual(sends, [{ agentId: 'ava', destination: { channel: 'slack', to: 'C9' }, text: 'all green', speaker: { sessionId: 'sess-1', trust: 'unknown' } }]);
  assert.equal(result.destination, 'slack:C9');
  // A messenger that reports no id leaves none in the result, and no thread.
  assert.equal(result.id, undefined);
  assert.equal(result.thread, undefined);
});

test('message.send replies in a thread when given one, and returns the posted id', async () => {
  const sends: Array<Parameters<Parameters<typeof createMessageSendTool>[0]>[0]> = [];
  const tool = createMessageSendTool(async (input) => {
    sends.push(input);
    return { id: '1791400000.000100' };
  });

  const top = await tool.execute({ destination: { channel: 'slack', to: 'C9' }, text: 'report' }, sessionFor('ava')) as JsonObject;
  assert.equal(top.id, '1791400000.000100');
  // A top-level post is the root of its own thread.
  assert.equal(top.thread, '1791400000.000100');

  // The thread a send returned is the thread a later send names.
  const reply = await tool.execute(
    { destination: { channel: 'slack', to: 'C9' }, text: 'details', thread: ' 1791400000.000100 ' },
    sessionFor('ava'),
  ) as JsonObject;
  assert.equal(sends[1]?.thread, '1791400000.000100');
  // A reply hands back the root, not its own id, so a third send stays in
  // the same thread.
  assert.equal(reply.thread, '1791400000.000100');

  // The thread does not change what is judged: the same conversation is
  // the same destination, so a schedule's pre-authorization still matches.
  assert.equal(tool.destinationFor?.({ destination: { channel: 'slack', to: 'C9' }, text: 'x', thread: '1.2' }), 'slack:C9');

  await assert.rejects(
    () => tool.execute({ destination: { channel: 'slack', to: 'C9' }, text: 'x', thread: '  ' }, sessionFor('ava')),
    /message\.send: "thread" must be a non-empty string/,
  );
  await assert.rejects(
    () => tool.execute({ destination: { channel: 'slack', to: 'C9' }, text: 'x', thread: 12 }, sessionFor('ava')),
    /message\.send: "thread" must be a non-empty string/,
  );
  assert.equal(sends.length, 2);
});

test('message.read is gated and external, reads as the calling agent, and bounds the limit', async () => {
  const reads: Array<Parameters<Parameters<typeof createMessageReadTool>[0]>[0]> = [];
  const tool = createMessageReadTool(async (input) => {
    reads.push(input);
    return { messages: [{ id: '1.000001', author: 'U1', text: 'hi' }], more: false };
  });

  assert.equal(tool.risk, 'gated');
  assert.equal(tool.outputTrust, 'external');

  await assert.rejects(() => tool.execute({ source: { channel: 'slack' } }, sessionFor('ava')), /requires "source"/);
  await assert.rejects(() => tool.execute({ source: { channel: 'slack', to: 'C9' }, thread: '' }, sessionFor('ava')), /"thread" must be/);
  assert.equal(reads.length, 0, 'a malformed call reads nothing');

  const result = await tool.execute(
    { source: { channel: 'Slack', to: 'C9' }, thread: '1.000001', limit: 10_000 },
    sessionFor('ava'),
  ) as JsonObject;
  // The session reading is named, since a DM is readable only from its own.
  assert.deepEqual(reads, [{ agentId: 'ava', sessionId: 'sess-1', source: { channel: 'slack', to: 'C9' }, thread: '1.000001', limit: MESSAGE_READ_MAX_LIMIT }]);
  assert.equal(result.source, 'slack:C9');
  assert.equal(result.count, 1);

  await tool.execute({ source: { channel: 'slack', to: 'C9' } }, sessionFor('ava'));
  assert.equal(reads[1]?.limit, 50);
});

test('message.read is judged by its source, so always-allow cannot become a standing grant to every conversation', () => {
  const tool = createMessageReadTool(async () => ({ messages: [], more: false }));
  assert.equal(tool.destinationFor?.({ source: { channel: 'slack', to: 'C0123456789' } }), 'slack:C0123456789');
  assert.equal(tool.destinationFor?.({}), undefined);
});

test('message.read stops at its text budget and says there is more, cutting only a message too big to fit alone', async () => {
  // The budget counts the whole message as returned, so leave room for
  // its id and author beside the text.
  const half = 'x'.repeat(MESSAGE_READ_TEXT_BUDGET / 2 - JSON.stringify({ id: '3.000001', author: 'U1', text: '' }).length);
  const tool = createMessageReadTool(async () => ({
    messages: [
      { id: '3.000001', author: 'U1', text: half },
      { id: '2.000001', author: 'U1', text: half },
      { id: '1.000001', author: 'U1', text: 'one too many' },
    ],
    more: false,
  }));
  const result = await tool.execute({ source: { channel: 'slack', to: 'C9' } }, sessionFor('ava')) as JsonObject;
  assert.equal(result.count, 2);
  assert.equal(result.more, true);

  const huge = createMessageReadTool(async () => ({
    messages: [{ id: '1.000001', author: 'U1', text: 'y'.repeat(MESSAGE_READ_TEXT_BUDGET * 2) }, { id: '0.000001', author: 'U1', text: 'next' }],
    more: false,
  }));
  const cut = await huge.execute({ source: { channel: 'slack', to: 'C9' } }, sessionFor('ava')) as JsonObject;
  const messages = cut.messages as Array<{ text: string }>;
  assert.equal(messages.length, 1);
  assert.ok(messages[0]!.text.length < MESSAGE_READ_TEXT_BUDGET + 100);
  assert.match(messages[0]!.text, /the rest of this message is not shown\]$/);
  assert.equal(cut.more, true);
});

test('message.read counts names and file lists against its budget, not only the text', async () => {
  // Short posts with long attachment lists outgrew a text-only budget.
  const files = Array.from({ length: 200 }, (_, index) => `attachment-${index}-${'f'.repeat(80)}.pdf`);
  const tool = createMessageReadTool(async () => ({
    messages: Array.from({ length: 10 }, (_, index) => ({ id: `${index}.000001`, author: 'U1', authorName: 'Blair', text: 'see attached', files })),
    more: false,
  }));
  const result = await tool.execute({ source: { channel: 'slack', to: 'C9' } }, sessionFor('ava')) as JsonObject;
  assert.ok(JSON.stringify(result.messages).length <= MESSAGE_READ_TEXT_BUDGET + 100);
  assert.ok((result.count as number) < 10);
  assert.equal(result.more, true);

  // One message whose list alone is past the budget says how many files
  // it had rather than listing them.
  const many = Array.from({ length: 2000 }, (_, index) => `attachment-${index}-${'f'.repeat(80)}.pdf`);
  const single = createMessageReadTool(async () => ({ messages: [{ id: '1.000001', author: 'U1', text: 'all of them', files: many }], more: false }));
  const cut = await single.execute({ source: { channel: 'slack', to: 'C9' } }, sessionFor('ava')) as JsonObject;
  const first = (cut.messages as Array<{ text: string; files?: string[] }>)[0]!;
  assert.deepEqual(first.files, ['2000 files, not listed']);
  assert.ok(JSON.stringify(cut.messages).length <= MESSAGE_READ_TEXT_BUDGET);
  assert.equal(cut.more, true);
});

test('message.read passes a channel\'s bookmarks through ahead of the messages, and says when they could not be listed', async () => {
  const bookmarks = Array.from({ length: 100 }, (_, index) => ({ title: `Runbook ${index}`, link: `https://example.test/docs/runbook-${index}` }));
  const tool = createMessageReadTool(async () => ({
    messages: [{ id: '1.000001', author: 'U1', text: 'hi' }],
    more: false,
    bookmarks,
  }));
  const result = await tool.execute({ source: { channel: 'slack', to: 'C9' } }, sessionFor('ava')) as JsonObject;
  // Slack allows 100 per channel, and a typical 100 all fit.
  assert.deepEqual(result.bookmarks, bookmarks);
  assert.equal(result.bookmarksOmitted, undefined);
  assert.equal(result.count, 1);
  assert.deepEqual(Object.keys(result), ['source', 'count', 'more', 'bookmarks', 'messages']);

  const unavailable = createMessageReadTool(async () => ({
    messages: [{ id: '1.000001', author: 'U1', text: 'hi' }],
    more: false,
    bookmarksUnavailable: 'This Slack app can\'t read bookmarks because it lacks the bookmarks:read scope.',
  }));
  const said = await unavailable.execute({ source: { channel: 'slack', to: 'C9' } }, sessionFor('ava')) as JsonObject;
  assert.equal(said.bookmarksUnavailable, 'This Slack app can\'t read bookmarks because it lacks the bookmarks:read scope.');
  assert.equal(said.count, 1);

  // A channel with none, or an adapter that has no bookmarks, reads as before.
  const plain = createMessageReadTool(async () => ({ messages: [{ id: '1.000001', author: 'U1', text: 'hi' }], more: false }));
  const before = await plain.execute({ source: { channel: 'slack', to: 'C9' } }, sessionFor('ava')) as JsonObject;
  assert.deepEqual(Object.keys(before), ['source', 'count', 'more', 'messages']);
  assert.match(tool.description ?? '', /bookmarks/);
});

test('message.read gives bookmarks their own share of the budget, says how many were left out, and the messages get the rest', async () => {
  const long = Array.from({ length: 100 }, (_, index) => ({ title: `Link ${index}`, link: `https://example.test/${index}/${'l'.repeat(2000)}` }));
  const half = 'x'.repeat(MESSAGE_READ_TEXT_BUDGET / 2 - JSON.stringify({ id: '3.000001', author: 'U1', text: '' }).length);
  const tool = createMessageReadTool(async () => ({
    messages: [
      { id: '3.000001', author: 'U1', text: half },
      { id: '2.000001', author: 'U1', text: half },
    ],
    more: false,
    bookmarks: long,
  }));
  const result = await tool.execute({ source: { channel: 'slack', to: 'C9' } }, sessionFor('ava')) as JsonObject;
  const kept = result.bookmarks as Array<{ title: string; link: string }>;
  // In Slack's order, as many as fit in their share.
  assert.deepEqual(kept, long.slice(0, kept.length));
  assert.ok(kept.length > 0);
  assert.ok(JSON.stringify(kept).length <= MESSAGE_READ_BOOKMARK_BUDGET);
  assert.ok(JSON.stringify([...kept, long[kept.length]]).length > MESSAGE_READ_BOOKMARK_BUDGET);
  assert.equal(result.bookmarksOmitted, 100 - kept.length);
  // The whole read stays inside the one budget, so the second long message
  // no longer fits, and more says so.
  assert.equal(result.count, 1);
  assert.equal(result.more, true);
  assert.ok(JSON.stringify(kept).length + JSON.stringify(result.messages).length <= MESSAGE_READ_TEXT_BUDGET);

  // An adapter that already left some out says how many, and the tool adds
  // its own to that count rather than replacing it.
  const trimmed = createMessageReadTool(async () => ({
    messages: [],
    more: false,
    bookmarks: [{ title: 'Spec', link: 'https://example.test/spec' }],
    bookmarksOmitted: 3,
  }));
  const counted = await trimmed.execute({ source: { channel: 'slack', to: 'C9' } }, sessionFor('ava')) as JsonObject;
  assert.equal(counted.bookmarksOmitted, 3);
  const both = createMessageReadTool(async () => ({ messages: [], more: false, bookmarks: long, bookmarksOmitted: 3 }));
  const added = await both.execute({ source: { channel: 'slack', to: 'C9' } }, sessionFor('ava')) as JsonObject;
  assert.equal(added.bookmarksOmitted, 3 + 100 - (added.bookmarks as unknown[]).length);
});

test('message.read cuts a message the bookmarks crowded out only by what they took, not to half', async () => {
  // It would fit the budget on its own; the bookmarks ahead of it took a
  // little, so it loses about that much and no more.
  const text = 'z'.repeat(MESSAGE_READ_TEXT_BUDGET - 50 - JSON.stringify({ id: '1.000001', author: 'U1', text: '' }).length);
  const bookmark = { title: 'Spec', link: `https://example.test/${'s'.repeat(80)}` };
  const tool = createMessageReadTool(async () => ({
    messages: [{ id: '1.000001', author: 'U1', text }, { id: '0.000001', author: 'U1', text: 'older' }],
    more: false,
    bookmarks: [bookmark],
  }));
  const result = await tool.execute({ source: { channel: 'slack', to: 'C9' } }, sessionFor('ava')) as JsonObject;
  const messages = result.messages as Array<{ id: string; text: string }>;
  assert.equal(messages.length, 1);
  assert.match(messages[0]!.text, /the rest of this message is not shown\]$/);
  assert.ok(messages[0]!.text.length > text.length - 300, `kept ${messages[0]!.text.length} of ${text.length}`);
  assert.ok(JSON.stringify(result.bookmarks).length + JSON.stringify(messages[0]).length <= MESSAGE_READ_TEXT_BUDGET);
  assert.equal(result.more, true);

  // Text that escapes to twice its length is measured as sent.
  const quotes = '"'.repeat(19_900);
  const escaped = createMessageReadTool(async () => ({ messages: [{ id: '1.000001', author: 'U1', text: quotes }], more: false, bookmarks: [bookmark] }));
  const fitted = await escaped.execute({ source: { channel: 'slack', to: 'C9' } }, sessionFor('ava')) as JsonObject;
  const only = (fitted.messages as Array<{ text: string }>)[0]!;
  assert.ok(JSON.stringify(fitted.bookmarks).length + JSON.stringify(only).length <= MESSAGE_READ_TEXT_BUDGET);
  assert.ok(only.text.length > 19_000, `kept ${only.text.length}`);

  // Short enough that cutting to half keeps it whole, which wouldn't fit.
  const longer = '"'.repeat(19_950);
  const tight = createMessageReadTool(async () => ({ messages: [{ id: '1.000001', author: 'U1', text: longer }], more: false, bookmarks: [bookmark] }));
  const squeezed = await tight.execute({ source: { channel: 'slack', to: 'C9' } }, sessionFor('ava')) as JsonObject;
  const kept = (squeezed.messages as Array<{ text: string }>)[0]!;
  assert.ok(JSON.stringify(squeezed.bookmarks).length + JSON.stringify(kept).length <= MESSAGE_READ_TEXT_BUDGET, `sent ${JSON.stringify(squeezed.bookmarks).length + JSON.stringify(kept).length}`);
  assert.ok(kept.text.length > 19_000, `kept ${kept.text.length}`);

  // Escapes in the part that's cut off don't cost the part that's kept.
  const mixed = 'm'.repeat(30_000) + '"'.repeat(4_950);
  const tail = createMessageReadTool(async () => ({ messages: [{ id: '1.000001', author: 'U1', text: mixed }], more: false, bookmarks: [bookmark] }));
  const trimmed = await tail.execute({ source: { channel: 'slack', to: 'C9' } }, sessionFor('ava')) as JsonObject;
  const sent = JSON.stringify(trimmed.bookmarks).length + JSON.stringify((trimmed.messages as JsonObject[])[0]).length;
  assert.ok(sent <= MESSAGE_READ_TEXT_BUDGET && sent > MESSAGE_READ_TEXT_BUDGET - 3, `sent ${sent}`);
});

// ---- images on the messages read --------------------------------------------

type ReadImage = { mediaType: 'image/png'; data: string; name?: string };
/**
 * A 1×1 PNG of `bytes` bytes, header and trailer intact, so core's own
 * image check (which message.read runs before it measures) passes it.
 */
const imageOf = (name: string | undefined, bytes = 64): ReadImage => {
  const png = Buffer.alloc(bytes, 1);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  png.writeUInt32BE(13, 8);
  png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(1, 16);
  png.writeUInt32BE(1, 20);
  png.set([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82], bytes - 12);
  return { mediaType: 'image/png', data: png.toString('base64'), ...(name !== undefined ? { name } : {}) };
};
const collecting = () => {
  const attached: ReadImage[] = [];
  return { attached, context: { attachImage: (image: ReadImage) => { attached.push(image); } } };
};

test('message.read asks for images only when the host can show them, and hands them over in message order', async () => {
  const reads: Array<Parameters<Parameters<typeof createMessageReadTool>[0]>[0]> = [];
  const a = imageOf('a.png');
  const b = imageOf('b.png');
  const c = imageOf(undefined);
  const tool = createMessageReadTool(async (input) => {
    reads.push(input);
    return {
      messages: [
        { id: '2.000001', author: 'U1', text: 'newest', files: ['a.png', 'spec.pdf', 'big.png'], images: [a], imageNotes: ['big.png is shown as Slack\'s 1024×700 preview.'] },
        { id: '1.000001', author: 'U1', text: 'older', files: ['b.png', 'c'], images: [b, c] },
        { id: '0.000001', author: 'U1', text: 'no files' },
      ],
      more: false,
    };
  });

  // A host that cannot show an image is never handed one: the read asks
  // for names only, as it always did.
  const plain = await tool.execute({ source: { channel: 'slack', to: 'C9' } }, sessionFor('ava')) as JsonObject;
  assert.equal(reads[0]?.images, undefined);
  // Even from an adapter that returns them unasked, nothing is shown.
  assert.doesNotMatch(JSON.stringify(plain), /shownImages|"images"/);
  assert.doesNotMatch(JSON.stringify(plain), new RegExp(a.data));

  const { attached, context } = collecting();
  const result = await tool.execute({ source: { channel: 'slack', to: 'C9' } }, sessionFor('ava'), context as never) as JsonObject;
  assert.deepEqual(reads[1]?.images, { count: MESSAGE_READ_MAX_IMAGES, bytes: MESSAGE_READ_IMAGE_BYTES });
  assert.deepEqual(attached, [a, b, c], 'in the order the messages and their files are listed');
  const messages = result.messages as Array<{ shownImages?: string[]; imageNotes?: string[]; images?: unknown }>;
  assert.deepEqual(messages[0]?.shownImages, ['a.png']);
  assert.deepEqual(messages[0]?.imageNotes, ['big.png is shown as Slack\'s 1024×700 preview.']);
  assert.deepEqual(messages[1]?.shownImages, ['b.png', 'image 2']);
  assert.equal(messages[2]?.shownImages, undefined);
  // The pixels travel beside the result, never inside its text.
  assert.ok(messages.every((message) => message.images === undefined));
  assert.doesNotMatch(JSON.stringify(result), new RegExp(a.data));
  assert.match(tool.description ?? '', /shownImages/);
});

test('message.read cuts a long image name between characters, never through an emoji', async () => {
  // Names are cut at 200 units, and this emoji's first half is the 200th.
  const name = `${'n'.repeat(199)}\u{1F600}${'m'.repeat(20)}.png`;
  const image = imageOf(name);
  const tool = createMessageReadTool(async () => ({
    messages: [{ id: '1.000001', author: 'U1', text: 'look', files: [name], images: [image] }],
    more: false,
  }));
  const { context } = collecting();
  const result = await tool.execute({ source: { channel: 'slack', to: 'C9' } }, sessionFor('ava'), context as never) as JsonObject;
  const shown = (result.messages as Array<{ shownImages?: string[] }>)[0]?.shownImages ?? [];
  assert.deepEqual(shown, [`${'n'.repeat(199)}…`]);
});

test('message.read holds an adapter that ignores the cap to the read\'s own, and says what it left out', async () => {
  const many = Array.from({ length: MESSAGE_READ_MAX_IMAGES + 2 }, (_, index) => imageOf(`shot-${index}.png`));
  const tool = createMessageReadTool(async () => ({
    messages: many.map((image, index) => ({ id: `${10 - index}.000001`, author: 'U1', text: 'look', files: [image.name!], images: [image] })),
    more: false,
  }));
  const { attached, context } = collecting();
  const result = await tool.execute({ source: { channel: 'slack', to: 'C9' } }, sessionFor('ava'), context as never) as JsonObject;
  assert.deepEqual(attached, many.slice(0, MESSAGE_READ_MAX_IMAGES));
  const messages = result.messages as Array<{ shownImages?: string[]; imageNotes?: string[] }>;
  assert.equal(messages[MESSAGE_READ_MAX_IMAGES]?.shownImages, undefined);
  assert.match(messages[MESSAGE_READ_MAX_IMAGES]?.imageNotes?.[0] ?? '', /^shot-5\.png is not shown: past this read's cap of 5 images\.$/);

  // And by bytes: three images that each fit, but not all together.
  const heavy = ['one.png', 'two.png', 'three.png'].map((name) => imageOf(name, 4 * 1024 * 1024));
  const weighed = createMessageReadTool(async () => ({
    messages: [{ id: '1.000001', author: 'U1', text: 'all three', files: ['one.png', 'two.png', 'three.png'], images: heavy }],
    more: false,
  }));
  const second = collecting();
  const read = await weighed.execute({ source: { channel: 'slack', to: 'C9' } }, sessionFor('ava'), second.context as never) as JsonObject;
  assert.deepEqual(second.attached.map((image) => image.name), ['one.png', 'two.png']);
  const only = (read.messages as Array<{ shownImages?: string[]; imageNotes?: string[] }>)[0]!;
  assert.deepEqual(only.shownImages, ['one.png', 'two.png']);
  assert.match(only.imageNotes?.[0] ?? '', /^three\.png is not shown: past this read's cap of 10 MB of images\.$/);
});

test('message.read says why an image the host refused is not shown, and still shows the rest', async () => {
  // Past core's own check, which this image passes: a host with rules of its own.
  const bad = imageOf('bad.png');
  const good = imageOf('good.png');
  const tool = createMessageReadTool(async () => ({
    messages: [{ id: '1.000001', author: 'U1', text: 'two', files: ['bad.png', 'good.png'], images: [bad, good] }],
    more: false,
  }));
  const attached: ReadImage[] = [];
  const context = {
    attachImage: (image: ReadImage) => {
      if (image === bad) {
        throw new Error('The bytes are not a complete image/png image.');
      }
      attached.push(image);
    },
  };
  const result = await tool.execute({ source: { channel: 'slack', to: 'C9' } }, sessionFor('ava'), context as never) as JsonObject;
  assert.deepEqual(attached, [good]);
  const message = (result.messages as Array<{ shownImages?: string[]; imageNotes?: string[] }>)[0]!;
  assert.deepEqual(message.shownImages, ['good.png']);
  assert.deepEqual(message.imageNotes, ['bad.png is not shown: The bytes are not a complete image/png image.']);

  // With no room left in the budget, the refused image still leaves
  // shownImages, and only the note that would not fit is left unsaid.
  const full = createMessageReadTool(async () => ({
    messages: [{ id: '1.000001', author: 'U1', text: 'u'.repeat(MESSAGE_READ_TEXT_BUDGET - 120), files: ['bad.png'], images: [bad] }],
    more: false,
  }));
  const tight = await full.execute({ source: { channel: 'slack', to: 'C9' } }, sessionFor('ava'), context as never) as JsonObject;
  assert.ok(JSON.stringify(tight.messages).length <= MESSAGE_READ_TEXT_BUDGET, `sent ${JSON.stringify(tight.messages).length}`);
  const squeezed = (tight.messages as Array<{ shownImages?: string[]; imageNotes?: string[] }>)[0]!;
  assert.equal(squeezed.shownImages, undefined);
  assert.equal(squeezed.imageNotes, undefined);
});

test('message.read measures its text budget without image bytes, and shows no image of a message it left out', async () => {
  const half = 'x'.repeat(MESSAGE_READ_TEXT_BUDGET / 2 - 60);
  // A megabyte of image on a short message is not text: it fits.
  const large = imageOf('large.png', 1024 * 1024);
  const crowded = imageOf('crowded.png');
  const tool = createMessageReadTool(async () => ({
    messages: [
      { id: '3.000001', author: 'U1', text: 'tiny', files: ['large.png'], images: [large] },
      { id: '2.000001', author: 'U1', text: half },
      { id: '1.000001', author: 'U1', text: half, files: ['crowded.png'], images: [crowded] },
    ],
    more: false,
  }));
  const { attached, context } = collecting();
  const result = await tool.execute({ source: { channel: 'slack', to: 'C9' } }, sessionFor('ava'), context as never) as JsonObject;
  assert.equal(result.count, 2);
  assert.equal(result.more, true);
  assert.deepEqual(attached, [large], 'the message past the budget is paged to, and its image with it');
});

test('message.read keeps its text budget with the image notes in it, however many images an adapter returns', async () => {
  // An adapter that ignores the cap: the notes saying why each image past
  // it is not shown are text, and count like any other.
  const many = Array.from({ length: 60 }, (_, index) => imageOf(`p${index}.png`));
  const text = 'w'.repeat(MESSAGE_READ_TEXT_BUDGET - 2_500);
  const tool = createMessageReadTool(async () => ({
    messages: [
      { id: '2.000001', author: 'U1', text, files: many.map((image) => image.name!), images: many },
      { id: '1.000001', author: 'U1', text: 'next', files: ['last.png'], images: [imageOf('last.png')] },
    ],
    more: false,
  }));
  const { attached, context } = collecting();
  const result = await tool.execute({ source: { channel: 'slack', to: 'C9' } }, sessionFor('ava'), context as never) as JsonObject;
  assert.ok(JSON.stringify(result.messages).length <= MESSAGE_READ_TEXT_BUDGET, `sent ${JSON.stringify(result.messages).length}`);
  const sent = result.messages as Array<{ id: string; shownImages?: string[]; imageNotes?: string[] }>;
  // Every image shown is one the result names, and nothing it names was not shown.
  assert.deepEqual(attached.map((image) => image.name), sent.flatMap((message) => message.shownImages ?? []));
  assert.ok(attached.length <= MESSAGE_READ_MAX_IMAGES);

  // A message too big for the budget on its own, cut, with a thousand of them.
  const flood = Array.from({ length: 1_000 }, (_, index) => imageOf(`f${index}.png`));
  const huge = createMessageReadTool(async () => ({
    messages: [{ id: '1.000001', author: 'U1', text: 'y'.repeat(MESSAGE_READ_TEXT_BUDGET * 2), files: flood.map((image) => image.name!), images: flood, imageNotes: flood.map((image) => `${image.name} was looked at`) }],
    more: false,
  }));
  const second = collecting();
  const cut = await huge.execute({ source: { channel: 'slack', to: 'C9' } }, sessionFor('ava'), second.context as never) as JsonObject;
  assert.ok(JSON.stringify(cut.messages).length <= MESSAGE_READ_TEXT_BUDGET, `sent ${JSON.stringify(cut.messages).length}`);
  const only = (cut.messages as Array<{ shownImages?: string[] }>)[0]!;
  assert.equal(only.shownImages?.length, MESSAGE_READ_MAX_IMAGES);
  assert.deepEqual(second.attached.map((image) => image.name), only.shownImages);

  // A name is the adapter's to choose, so the read bounds it too.
  const named = imageOf('n'.repeat(50_000));
  const long = createMessageReadTool(async () => ({
    messages: [{ id: '1.000001', author: 'U1', text: 'x'.repeat(MESSAGE_READ_TEXT_BUDGET), files: ['a long name'], images: [named] }],
    more: false,
  }));
  const third = collecting();
  const bounded = await long.execute({ source: { channel: 'slack', to: 'C9' } }, sessionFor('ava'), third.context as never) as JsonObject;
  assert.ok(JSON.stringify(bounded.messages).length <= MESSAGE_READ_TEXT_BUDGET, `sent ${JSON.stringify(bounded.messages).length}`);
  const shownName = (bounded.messages as Array<{ shownImages?: string[] }>)[0]?.shownImages?.[0] ?? '';
  assert.ok(shownName.length <= 201 && shownName.startsWith('nnnn'), `name of ${shownName.length}`);
  assert.equal(third.attached.length, 1);
});

test('message.read decides which images it shows before it measures, so a refused image is said within the budget', async () => {
  const refused: ReadImage[] = Array.from({ length: 4 }, (_, index) => ({ mediaType: 'image/png', data: Buffer.from('not a png at all').toString('base64'), name: `r${index}.png` }));
  const text = 'v'.repeat(MESSAGE_READ_TEXT_BUDGET - 700);
  const tool = createMessageReadTool(async () => ({
    messages: [
      { id: '2.000001', author: 'U1', text, files: refused.map((image) => image.name!), images: refused },
      { id: '1.000001', author: 'U1', text: 'next' },
    ],
    more: false,
  }));
  // Bytes that are no PNG: the runner's own image check refuses them, and
  // the read knows that before it sizes the message.
  const attached: ReadImage[] = [];
  const result = await tool.execute(
    { source: { channel: 'slack', to: 'C9' } },
    sessionFor('ava'),
    { attachImage: (image: ReadImage) => { attached.push(image); } } as never,
  ) as JsonObject;
  assert.ok(JSON.stringify(result.messages).length <= MESSAGE_READ_TEXT_BUDGET, `sent ${JSON.stringify(result.messages).length}`);
  assert.deepEqual(attached, []);
  const first = (result.messages as Array<{ id: string; imageNotes?: string[] }>)[0];
  assert.match(first?.imageNotes?.[0] ?? '', /^r0\.png is not shown: The bytes are not a complete image\/png image\.$/);
});

test('message.send names its session as the speaker, at the label its words carry', async () => {
  const sends: Array<Parameters<Parameters<typeof createMessageSendTool>[0]>[0]> = [];
  const tool = createMessageSendTool(async (input) => {
    sends.push(input);
  });
  const operatorOnly = { ...sessionFor('ava', 'schedule:abc:1'), metadata: { sessionTrust: 'user' } };
  await tool.execute({ destination: { channel: 'slack', to: 'C9' }, text: 'report', thread: '1.2' }, operatorOnly);
  // A session that has only seen its operator still speaks as the agent.
  assert.deepEqual(sends[0]?.speaker, { sessionId: 'schedule:abc:1', trust: 'agent' });
  const tainted = { ...sessionFor('ava', 'schedule:abc:2'), metadata: { sessionTrust: 'external' } };
  await tool.execute({ destination: { channel: 'slack', to: 'C9' }, text: 'report', thread: '1.2' }, tainted);
  assert.deepEqual(sends[1]?.speaker, { sessionId: 'schedule:abc:2', trust: 'external' });
});

test('a failed send inside a firing names where its schedule reports, so the agent can retry there', async () => {
  const REPORT_THREAD = '1791400000.000100';
  const tool = createMessageSendTool(async (input) => {
    throw new Error(`slack: ${input.destination.to} has no thread ${input.thread ?? '-'}, so nothing was posted.`);
  }, {
    // The host binds both the same way: a live firing, its own schedule.
    defaultThread: (session, destination) => (session.id.startsWith('schedule:') && destination.to === 'C-AGENTS' ? REPORT_THREAD : undefined),
    reportsTo: (session) => (session.id.startsWith('schedule:')
      ? { channel: 'slack', to: 'C-AGENTS', thread: REPORT_THREAD }
      : undefined),
  });
  const firing = sessionFor('quinn', 'schedule:abc:1');

  // Quinn's run: the right thread, the wrong channel.
  const error = await tool.execute(
    { destination: { channel: 'slack', to: 'C-OTHER' }, text: 'report', thread: REPORT_THREAD },
    firing,
  ).then(() => undefined, (caught: unknown) => caught as Error);
  assert.ok(error instanceof Error, 'the failed send still fails');
  assert.match(error.message, /^slack: C-OTHER has no thread 1791400000\.000100, so nothing was posted\./, 'the channel\'s own words come first');
  assert.match(error.message, /This scheduled run reports to slack:C-AGENTS, in thread 1791400000\.000100\./);

  // The right channel, a made-up thread: the hint still says which thread.
  await assert.rejects(
    () => tool.execute({ destination: { channel: 'slack', to: 'C-AGENTS' }, text: 'report', thread: '1.2' }, firing),
    /no thread 1\.2, so nothing was posted\. This scheduled run reports to slack:C-AGENTS, in thread 1791400000\.000100\./,
  );

  // Already sending exactly there (the report thread by default): the
  // place was right, so nothing is added.
  const there = await tool.execute({ destination: { channel: 'slack', to: 'C-AGENTS' }, text: 'report' }, firing)
    .then(() => undefined, (caught: unknown) => caught as Error);
  assert.equal(there?.message, 'slack: C-AGENTS has no thread 1791400000.000100, so nothing was posted.');

  // Not a firing: the error is the channel's, untouched.
  const ordinary = await tool.execute({ destination: { channel: 'slack', to: 'C-OTHER' }, text: 'x' }, sessionFor('quinn'))
    .then(() => undefined, (caught: unknown) => caught as Error);
  assert.equal(ordinary?.message, 'slack: C-OTHER has no thread -, so nothing was posted.');
});

test('a firing whose schedule reports top-level is pointed at the conversation alone', async () => {
  const tool = createMessageSendTool(async () => {
    throw new Error('slack: ava\'s app is not a member of C-EXEC — invite it there before it can post.');
  }, { reportsTo: () => ({ channel: 'slack', to: 'C-ENG' }) });
  await assert.rejects(
    () => tool.execute({ destination: { channel: 'slack', to: 'C-EXEC' }, text: 'x' }, sessionFor('ava', 'schedule:s:1')),
    (error: Error) => error.message.endsWith('before it can post. This scheduled run reports to slack:C-ENG.'),
  );
});

test('a schedule records who approved the call that set it, only when the runner says a person did', async () => {
  const handle = fakeHandle();
  const tools = createScheduleTools(handle);
  const session = sessionFor('ava');

  await toolNamed(tools, SCHEDULE_EVERY_TOOL_NAME).execute({ every: '30m', prompt: 'check the repo' }, session, { approvedBy: 'U-APPROVER' });
  await toolNamed(tools, SCHEDULE_AT_TOOL_NAME).execute(
    { at: new Date(Date.now() + 3_600_000).toISOString(), prompt: 'once' },
    session,
    { approvedBy: 'terminal' },
  );
  await toolNamed(tools, SCHEDULE_ON_TOOL_NAME).execute(
    { source: 'github', filter: { exact: { type: 'push' } }, prompt: 'look at pushes' },
    session,
    { approvedBy: 'U-APPROVER' },
  );
  // No word from the runner, and an input that tries to say it: neither records anyone.
  await toolNamed(tools, SCHEDULE_EVERY_TOOL_NAME).execute({ every: '30m', prompt: 'unapproved' }, session, {});
  await toolNamed(tools, SCHEDULE_EVERY_TOOL_NAME).execute({ every: '30m', prompt: 'forged', approvedBy: 'U-APPROVER' }, session);

  assert.deepEqual(handle.created.map((input) => input.approvedBy), ['U-APPROVER', 'terminal', 'U-APPROVER', undefined, undefined]);
  assert.ok(handle.created.slice(3).every((input) => !('approvedBy' in input)));
});
