import type { JsonObject, TrustLevel } from '@stratusagent/core';

import type { EventFilter, QuietHours } from './events.ts';

// The pure half of schedules: what a schedule *is* — its cadence, its prompt,
// its optional destination — and the arithmetic of when it fires next. The
// scheduler that arms timers, the store that makes rows durable, and the
// channel that delivers a send all live in the gateway; this stays free of
// them so the CLI can describe a schedule and the tests can check the
// arithmetic without standing a daemon up.

/**
 * Where a schedule reports, or a `message.send` speaks: a channel kind plus
 * a channel-native id — the same convention approver lists use, because
 * mapping through a Stratus identity adds a lookup that can only be wrong.
 */
export interface ScheduleDestination {
  /** Channel kind, e.g. 'slack' — which adapter must do the talking. */
  channel: string;
  /** Channel-native conversation id (Slack: `C…`/`G…`/`D…`). */
  to: string;
  /**
   * For a schedule: the root of the thread in `to` its reports go under,
   * so a schedule set from a conversation keeps reporting into it. Where,
   * never whether: the grant stays the channel (`canonicalDestination`
   * ignores it), and a row written before this existed reads as top-level.
   */
  thread?: string;
}

/**
 * The one string form of a destination, `<channel>:<native id>`, used
 * everywhere a destination is *compared*: `Tool.destinationFor`, the
 * permission policy's pre-authorization check, and the schedule row it is
 * checked against. One canonicalization, or two writers of `slack:C01` and
 * `SLACK:C01` would disagree about the same channel.
 */
export const canonicalDestination = (destination: ScheduleDestination): string =>
  `${destination.channel.trim().toLowerCase()}:${destination.to.trim()}`;

/**
 * When a schedule runs. Separate shapes rather than one string, because each
 * is advanced differently: an interval adds itself to the previous slot, a
 * cron expression is searched forward, a one-shot has no next at all, and an
 * event trigger has no slots: it fires when a delivery from its
 * operator-configured `source` passes its `filter`, so the due scan never
 * sees it.
 */
export type ScheduleCadence =
  | { kind: 'every'; intervalMs: number }
  | { kind: 'cron'; expression: string }
  | { kind: 'at'; at: string }
  | {
    kind: 'event';
    source: string;
    filter: EventFilter;
    quietHours?: QuietHours;
    /** Turns per hour at most; `DEFAULT_EVENT_MAX_PER_HOUR` when absent. */
    maxPerHour?: number;
  };

/**
 * One durable schedule, exactly as the human approved it, except that its
 * agent may have slowed it since (`approvedCadence`).
 */
export interface ScheduleRecord {
  id: string;
  agentId: string;
  cadence: ScheduleCadence;
  /**
   * The cadence a person approved, kept once the agent has slowed the
   * schedule (`schedule.extend`), so every listing can show both. Absent
   * on a schedule that runs as it was set. Set on the first slowdown and
   * never changed by a later one.
   */
  approvedCadence?: ScheduleCadence;
  /** The user message each firing dispatches — the payload of the feature. */
  prompt: string;
  /**
   * Where firings are pre-authorized to report. Absent for a silent
   * schedule, whose firings face the gate like any inbound turn.
   */
  destination?: ScheduleDestination;
  createdAt: string;
  /** The session whose turn created it, for the audit trail. */
  createdBy?: string;
  /**
   * The trust label of the session that set the schedule. The prompt is
   * that session's text, so each firing's "sender" is the agent's past
   * self at that label — a tainted session must not launder attacker text
   * into a fresh, trusted firing. Absent on a schedule set before
   * provenance was tracked, and a firing reads that as `unknown`.
   */
  trust?: TrustLevel;
  /**
   * Who approved the call that set this schedule, when a person said yes to
   * that exact call (`ExecutionContext.approvedBy`): the approver's
   * channel-native id, `terminal` for the local prompt, or `remote` for a
   * remote answer that named nobody. That person was shown this prompt, so
   * under the review posture it counts as the request even when `trust` is
   * `external`. Absent when the call ran on anything else (a standing
   * grant, an open posture, an operator rule, the reviewer) and on a
   * schedule set before this was recorded. Never changed afterwards: an
   * edit that changes the prompt must clear it unless a person approves
   * that edit.
   */
  approvedBy?: string;
  /**
   * The next slot, ISO-8601. Consumed — advanced — BEFORE the dispatch, so
   * a daemon that dies mid-firing can never run the same window twice.
   * Absent for a spent one-shot: it will not fire again and its row stays
   * only until the firing it pre-authorized has finished.
   */
  nextFireAt?: string;
  lastFiredAt?: string;
  /**
   * The session id of the most recent firing. What the restart sweep uses
   * to tell a spent one-shot whose turn is parked on a human (keep the row
   * — it is the approval's scope) from one whose turn is over (delete it).
   */
  lastSessionId?: string;
  /**
   * How many runs of this schedule in a row ended stopped early
   * (`Session.stoppedEarly`), counted when the next firing is claimed and
   * written with that claim. Absent is 0. At 2 or more the firing is told
   * it's a repeat.
   */
  stoppedEarlyStreak?: number;
  /**
   * The checkpoint the firing in `lastSessionId` resumed from, kept until
   * that firing's session exists: `firing` is that firing's session id and
   * `from` the stopped run whose summary it carried. If the daemon dies
   * between the claim and the session's creation, the next claim finds no
   * session at `lastSessionId` and resumes from `from` instead of starting
   * over. Only used while `firing` still equals `lastSessionId`.
   */
  resumeFrom?: { firing: string; from: string };
}

/** `every` strings: a positive integer and one unit — `90s`, `10m`, `2h`, `1d`. */
export const parseInterval = (text: string): number | undefined => {
  const match = /^(\d+)(s|m|h|d)$/.exec(text.trim());
  if (!match) {
    return undefined;
  }
  const amount = Number(match[1]);
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    return undefined;
  }
  const unit = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as 's' | 'm' | 'h' | 'd'];
  return amount * unit;
};

interface CronFields {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  /**
   * Whether the day fields were written as anything but `*`. Standard cron
   * semantics: when BOTH are restricted, a day matches if EITHER does —
   * `0 0 1 * 1` is "the 1st, and every Monday", not "the 1st when it is a
   * Monday".
   */
  domRestricted: boolean;
  dowRestricted: boolean;
  /**
   * Whether the minute or hour field starts with `*`, steps included. As in
   * vixie cron, such a cron runs by the clock through an hour that clocks
   * falling back repeat, so it fires in both passes; a fixed-time cron
   * (`30 1 * * *`) fires once, in the first.
   */
  wildcardTime: boolean;
}

const parseCronField = (
  field: string,
  min: number,
  max: number,
  label: string,
): Set<number> => {
  const values = new Set<number>();
  for (const part of field.split(',')) {
    const stepMatch = /^([^/]+)(?:\/(\d+))?$/.exec(part);
    if (!stepMatch || part.length === 0) {
      throw new Error(`Invalid cron ${label} field: ${field}`);
    }
    const [, rangeText, stepText] = stepMatch;
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isSafeInteger(step) || step < 1) {
      throw new Error(`Invalid cron ${label} step: ${part}`);
    }
    let low: number;
    let high: number;
    if (rangeText === '*') {
      low = min;
      high = max;
    } else {
      const rangeMatch = /^(\d+)(?:-(\d+))?$/.exec(rangeText!);
      if (!rangeMatch) {
        throw new Error(`Invalid cron ${label} field: ${field} (numbers only — names are not supported)`);
      }
      low = Number(rangeMatch[1]);
      high = rangeMatch[2] === undefined ? low : Number(rangeMatch[2]);
      // A bare value with a step (`5/15`) reads to the end of the range,
      // matching vixie cron.
      if (rangeMatch[2] === undefined && stepText !== undefined) {
        high = max;
      }
    }
    if (low < min || high > max || low > high) {
      throw new Error(`Cron ${label} value out of range ${min}-${max}: ${part}`);
    }
    for (let value = low; value <= high; value += step) {
      values.add(value);
    }
  }
  return values;
};

/**
 * Five fields — minute, hour, day-of-month, month, day-of-week — with `*`,
 * lists, ranges, and steps. Numbers only; day-of-week 0-7 with both 0 and 7
 * as Sunday. Evaluated in the daemon's local time, which is what "every
 * morning at 7" means to the person whose machine it is.
 */
export const parseCronExpression = (expression: string): CronFields => {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `A cron expression has five fields (minute hour day-of-month month day-of-week); got ${fields.length} in "${expression}".`,
    );
  }
  const [minute, hour, dom, month, dow] = fields as [string, string, string, string, string];
  const daysOfWeek = parseCronField(dow, 0, 7, 'day-of-week');
  if (daysOfWeek.has(7)) {
    daysOfWeek.delete(7);
    daysOfWeek.add(0);
  }
  return {
    minutes: parseCronField(minute, 0, 59, 'minute'),
    hours: parseCronField(hour, 0, 23, 'hour'),
    daysOfMonth: parseCronField(dom, 1, 31, 'day-of-month'),
    months: parseCronField(month, 1, 12, 'month'),
    daysOfWeek,
    domRestricted: dom !== '*',
    dowRestricted: dow !== '*',
    wildcardTime: minute.startsWith('*') || hour.startsWith('*'),
  };
};

/** How far a cron search looks before concluding the expression never fires. */
const CRON_SEARCH_DAYS = 366 * 4;

/** Whether a cron fires on a day: its month, day of month (1-31), and weekday (0 is Sunday). */
const cronDayMatches = (fields: CronFields, month: number, dayOfMonth: number, dayOfWeek: number): boolean => {
  if (!fields.months.has(month)) {
    return false;
  }
  const domMatch = fields.daysOfMonth.has(dayOfMonth);
  const dowMatch = fields.daysOfWeek.has(dayOfWeek);
  if (fields.domRestricted && fields.dowRestricted) {
    return domMatch || dowMatch;
  }
  return fields.domRestricted ? domMatch : fields.dowRestricted ? dowMatch : true;
};

/** The most a clock change can move local time and still count as one (vixie cron's limit). */
const CLOCK_CHANGE_MAX_MS = 3 * 3_600_000;

/**
 * The second pass of a local minute when clocks fall back and repeat it,
 * else undefined. `first` is the minute as `new Date(y, m, d, h, min)`
 * builds it, which for a repeated time is always the first pass.
 */
const secondPassOf = (first: Date): Date | undefined => {
  // The offset grows across a fall-back (EDT 240 to EST 300 minutes).
  const later = new Date(first.getTime() + CLOCK_CHANGE_MAX_MS);
  const shiftMs = (later.getTimezoneOffset() - first.getTimezoneOffset()) * 60_000;
  if (shiftMs <= 0) {
    return undefined;
  }
  const second = new Date(first.getTime() + shiftMs);
  return second.getDate() === first.getDate()
    && second.getHours() === first.getHours()
    && second.getMinutes() === first.getMinutes()
    ? second
    : undefined;
};

const nextCronFire = (fields: CronFields, after: Date): Date | undefined => {
  // Strictly after `after`, at minute granularity. Counted on the absolute
  // clock: local-time arithmetic inside a repeated hour lands on its first
  // pass, which can be before `after`.
  const start = new Date((Math.floor(after.getTime() / 60_000) + 1) * 60_000);

  const dayMatches = (date: Date): boolean =>
    cronDayMatches(fields, date.getMonth() + 1, date.getDate(), date.getDay());

  const hours = [...fields.hours].sort((a, b) => a - b);
  const minutes = [...fields.minutes].sort((a, b) => a - b);

  const day = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  for (let offset = 0; offset < CRON_SEARCH_DAYS; offset += 1) {
    if (dayMatches(day)) {
      // Local minutes come in clock order, and so do their first passes. A
      // second pass comes later than its first but can come before a later
      // minute's first, so the earliest one due is held until a first pass
      // is due too, and the earlier of the two wins.
      let secondPass: Date | undefined;
      for (const hour of hours) {
        for (const minute of minutes) {
          const candidate = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute);
          if (candidate >= start) {
            return secondPass !== undefined && secondPass < candidate ? secondPass : candidate;
          }
          if (fields.wildcardTime && secondPass === undefined) {
            const second = secondPassOf(candidate);
            if (second !== undefined && second >= start) {
              secondPass = second;
            }
          }
        }
      }
      if (secondPass !== undefined) {
        return secondPass;
      }
    }
    day.setDate(day.getDate() + 1);
  }
  // Reachable: `0 0 31 2 *` matches no real date. Creation treats this as
  // a refusal, not a schedule that quietly never runs.
  return undefined;
};

/**
 * The slot after `after`, or undefined when there is none — a one-shot
 * already past, or a cron expression that matches no real date. One
 * implementation, because the scheduler advancing a fired slot and the
 * creation path computing the first one must never disagree.
 */
export const nextFireAfter = (cadence: ScheduleCadence, after: Date): Date | undefined => {
  switch (cadence.kind) {
    case 'every':
      return new Date(after.getTime() + cadence.intervalMs);
    case 'cron':
      return nextCronFire(parseCronExpression(cadence.expression), after);
    case 'at': {
      const at = new Date(cadence.at);
      if (Number.isNaN(at.getTime())) {
        return undefined;
      }
      return at.getTime() > after.getTime() ? at : undefined;
    }
    case 'event':
      // Fired by deliveries, never by the clock.
      return undefined;
    default:
      return undefined;
  }
};

/** One line for a human: `every 30m`, `cron 0 7 * * *`, `once at 2026-…`. */
export const describeCadence = (cadence: ScheduleCadence): string => {
  switch (cadence.kind) {
    case 'every': {
      const units: Array<[number, string]> = [[86_400_000, 'd'], [3_600_000, 'h'], [60_000, 'm'], [1_000, 's']];
      for (const [ms, suffix] of units) {
        if (cadence.intervalMs % ms === 0) {
          return `every ${cadence.intervalMs / ms}${suffix}`;
        }
      }
      return `every ${cadence.intervalMs}ms`;
    }
    case 'cron':
      return `cron ${cadence.expression}`;
    case 'at':
      return `once at ${cadence.at}`;
    case 'event':
      return `on ${cadence.source} events`;
    default:
      return 'unknown';
  }
};

/** The days each month can have, February's leap day included. */
const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/**
 * Whether `narrower` fires only at times `wider` also fires. A cron's
 * firings are its days times its hours times its minutes, so this holds
 * when each of those is inside the other's. Days are compared over every
 * month, day of month and weekday a real date can have, because with both
 * day fields set a day matches on either.
 */
const cronFiresOnlyWhen = (narrower: CronFields, wider: CronFields): boolean => {
  const inside = (a: Set<number>, b: Set<number>): boolean => [...a].every((value) => b.has(value));
  if (!inside(narrower.minutes, wider.minutes) || !inside(narrower.hours, wider.hours)) {
    return false;
  }
  // A wildcard cron also fires in the second pass of a repeated hour, where
  // a fixed-time one doesn't.
  if (narrower.wildcardTime && !wider.wildcardTime) {
    return false;
  }
  for (let month = 1; month <= 12; month += 1) {
    for (let dayOfMonth = 1; dayOfMonth <= DAYS_IN_MONTH[month - 1]!; dayOfMonth += 1) {
      for (let dayOfWeek = 0; dayOfWeek < 7; dayOfWeek += 1) {
        if (cronDayMatches(narrower, month, dayOfMonth, dayOfWeek) && !cronDayMatches(wider, month, dayOfMonth, dayOfWeek)) {
          return false;
        }
      }
    }
  }
  return true;
};

const SLOWER_ONLY = 'schedule.extend only slows a schedule; to change anything else, set a new schedule (that needs approval) and cancel this one.';

/**
 * The latest slot a row can hold. Past year 9999 an ISO string starts with
 * `+`, which sorts before every real timestamp, so the due scan would read
 * the row as due on every tick: a schedule that fires without stopping.
 */
const LATEST_SLOT_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

/**
 * Whether a row can hold `slot`: a date no later than the end of the year
 * 9999. An invalid date (an interval too long for a Date to add) fails the
 * compare too. Creation and `schedule.extend` both refuse a slot that isn't.
 */
export const isSchedulableSlot = (slot: Date): boolean => slot.getTime() <= LATEST_SLOT_MS;

/**
 * The next slot of `record` slowed to `cadence`, or why it can't be.
 * Slowing only ever drops firings a person already approved: an interval
 * gets longer, and a cron is swapped for one that fires at some of the
 * times it already does. A one-shot or an event trigger has no pace to
 * slow. The new slot is never one that was already due (an interval's moves
 * past its current slot, a cron's is after `now`), which is what keeps a
 * tick that read the row while it was due from claiming that slot with the
 * old cadence.
 */
export const planScheduleExtension = (record: ScheduleRecord, cadence: ScheduleCadence, now: Date): Date => {
  const current = record.cadence;
  if ((current.kind !== 'every' && current.kind !== 'cron') || record.nextFireAt === undefined) {
    throw new Error(`Schedule ${record.id} runs ${describeCadence(current)}: only a recurring schedule can be slowed. To stop it, cancel it.`);
  }
  if (current.kind === 'every') {
    if (cadence.kind !== 'every') {
      throw new Error(`Schedule ${record.id} runs ${describeCadence(current)}: slow it with a longer "every", not a cron. ${SLOWER_ONLY}`);
    }
    if (cadence.intervalMs <= current.intervalMs) {
      throw new Error(`${describeCadence(cadence)} isn't slower than ${describeCadence(current)}. ${SLOWER_ONLY}`);
    }
    // The slot it last had plus the new interval: the phase stays, and the
    // next firing is never sooner than the one already due.
    const next = new Date(Date.parse(record.nextFireAt) - current.intervalMs + cadence.intervalMs);
    if (!isSchedulableSlot(next)) {
      throw new Error(`${describeCadence(cadence)} is too long to schedule. To stop the schedule, cancel it.`);
    }
    return next;
  }
  if (cadence.kind !== 'cron') {
    throw new Error(`Schedule ${record.id} runs ${describeCadence(current)}: slow it with a cron that fires at some of those times, not an interval. ${SLOWER_ONLY}`);
  }
  const wider = parseCronExpression(current.expression);
  const narrower = parseCronExpression(cadence.expression);
  if (!cronFiresOnlyWhen(narrower, wider)) {
    throw new Error(`"${cadence.expression}" fires at times "${current.expression}" doesn't, so it isn't only slower. ${SLOWER_ONLY}`);
  }
  if (cronFiresOnlyWhen(wider, narrower)) {
    throw new Error(`"${cadence.expression}" fires at the same times as "${current.expression}", so nothing would change.`);
  }
  const next = nextFireAfter(cadence, now);
  if (next === undefined) {
    throw new Error(`"${cadence.expression}" never fires. To stop the schedule, cancel it.`);
  }
  return next;
};

/**
 * Metadata a firing's session carries. The schedule id is what the
 * permission carve-out resolves the approved destination from, and
 * `scheduled: true` is what lets a renderer say a turn arrived from a
 * schedule rather than a person.
 */
export const SCHEDULE_ID_METADATA_KEY = 'scheduleId';

export const SCHEDULED_TURN_METADATA_KEY = 'scheduled';

export interface ScheduleCreateInput {
  agentId: string;
  cadence: ScheduleCadence;
  prompt: string;
  destination?: ScheduleDestination;
  /** The session whose turn asked, for the audit trail. */
  createdBy?: string;
  /** That session's trust label at the time — see `ScheduleRecord.trust`. */
  trust?: TrustLevel;
  /** Who approved the creating call, when a person did — see `ScheduleRecord.approvedBy`. */
  approvedBy?: string;
}

/**
 * The gateway-supplied handle the schedule tools close over — the same
 * pattern as `agent.delegate`'s dispatcher, because the scheduler needs the
 * store, the roster, and the channels, and none of those are this package's
 * to hold. `create` owns every refusal that needs daemon knowledge: the
 * interval floor, and a destination the agent's channel cannot address —
 * checked NOW, while a person is present to hear why, not at 6am.
 */
export interface SchedulerHandle {
  create(input: ScheduleCreateInput): Promise<ScheduleRecord>;
  list(agentId: string): Promise<ScheduleRecord[]>;
  /** True when a schedule of this agent's was cancelled; false when nothing matched. */
  cancel(agentId: string, scheduleId: string): Promise<boolean>;
  /**
   * Slow one of this agent's recurring schedules to `cadence`
   * (`planScheduleExtension` says what counts as slower). The row as it is
   * now, or undefined when no schedule of this agent's has that id.
   */
  extend(agentId: string, scheduleId: string, cadence: ScheduleCadence): Promise<ScheduleRecord | undefined>;
}

export const parseDestinationInput = (raw: unknown): ScheduleDestination | undefined => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const channel = (raw as JsonObject).channel;
  const to = (raw as JsonObject).to;
  if (typeof channel !== 'string' || channel.trim().length === 0
    || typeof to !== 'string' || to.trim().length === 0) {
    return undefined;
  }
  return { channel: channel.trim().toLowerCase(), to: to.trim() };
};

/**
 * A schedule's destination: `parseDestinationInput` plus the optional
 * `thread` its reports go under. Kept apart so `message.send` and
 * `message.read`, which take their thread as a parameter of their own,
 * never read one out of a destination object.
 */
export const parseScheduleDestinationInput = (raw: unknown): ScheduleDestination | undefined => {
  const destination = parseDestinationInput(raw);
  if (!destination) {
    return undefined;
  }
  const thread = (raw as JsonObject).thread;
  return typeof thread === 'string' && thread.trim().length > 0
    ? { ...destination, thread: thread.trim() }
    : destination;
};

/** Destinations are the same conversation, whatever thread either names. */
export const sameConversation = (a: ScheduleDestination, b: ScheduleDestination): boolean =>
  canonicalDestination(a) === canonicalDestination(b);

export const DESTINATION_PARAMETER = {
  type: 'object',
  description: 'Where firings report. Omit for a schedule that does not speak — its sends will need approval like any other. The channel kind plus the channel-native conversation id (for Slack, a channel id like C0123456789 that your app is a member of).',
  properties: {
    channel: { type: 'string', description: "Channel kind, e.g. 'slack'." },
    to: { type: 'string', description: 'Channel-native conversation id.' },
  },
  required: ['channel', 'to'],
} satisfies JsonObject;

export const SCHEDULE_DESTINATION_PARAMETER = {
  ...DESTINATION_PARAMETER,
  description: 'Where firings report. Omit for a schedule that does not speak — its sends will need approval like any other. The channel kind plus the channel-native conversation id (for Slack, a channel id like C0123456789 that your app is a member of). '
    + 'Set from a thread in that same conversation, reports go into that thread by default, so replies reach you there; pass "thread" to name another, or "topLevel": true on the call to post at the top of the channel.',
  properties: {
    ...DESTINATION_PARAMETER.properties,
    thread: { type: 'string', description: 'Root id of a thread in that conversation to report under (for Slack, its ts).' },
  },
} satisfies JsonObject;

/**
 * One schedule as a surface shows it — the CLI table, the control API's
 * listing, and the tool results all render this one projection, so the
 * operator's view and the agent's cannot drift.
 */
export const describeSchedule = (record: ScheduleRecord): JsonObject => ({
  id: record.id,
  agentId: record.agentId,
  cadence: describeCadence(record.cadence),
  ...(record.approvedCadence ? { approvedCadence: describeCadence(record.approvedCadence) } : {}),
  prompt: record.prompt,
  trust: record.trust ?? 'unknown',
  ...(record.destination ? { destination: canonicalDestination(record.destination) } : {}),
  ...(record.destination?.thread ? { thread: record.destination.thread } : {}),
  ...(record.cadence.kind === 'event'
    ? {
      event: {
        source: record.cadence.source,
        filter: record.cadence.filter as unknown as JsonObject,
        ...(record.cadence.quietHours ? { quietHours: { ...record.cadence.quietHours } } : {}),
        ...(record.cadence.maxPerHour !== undefined ? { maxPerHour: record.cadence.maxPerHour } : {}),
      },
    }
    : {}),
  ...(record.nextFireAt ? { nextFireAt: record.nextFireAt } : {}),
  ...(record.lastFiredAt ? { lastFiredAt: record.lastFiredAt } : {}),
  createdAt: record.createdAt,
});
