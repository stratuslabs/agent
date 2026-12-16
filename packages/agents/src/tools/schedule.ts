import {
  conversationContextFrom,
  isTaintedTrust,
  leastTrusted,
  sessionWriteTrust,
  type ExecutionContext,
  type JsonObject,
  type Session,
  type Tool,
} from '@stratusagent/core';
import {
  type ScheduleCadence,
  parseInterval,
  parseCronExpression,
  type SchedulerHandle,
  type ScheduleDestination,
  parseScheduleDestinationInput,
  SCHEDULE_DESTINATION_PARAMETER,
  describeSchedule,
  sameConversation,
} from '../schedules.ts';
import { DEFAULT_EVENT_MAX_PER_HOUR, parseEventFilter, parseQuietHours } from '../events.ts';

const TOP_LEVEL_PARAMETER = {
  type: 'boolean',
  description: 'Report at the top of the destination channel even when you set this from a thread in it. Default false: a schedule set from a thread reports into that thread.',
} as const;

/**
 * The thread this session's turn is in, as the channel recorded it, when
 * that conversation is `destination`. What lets "watch this and tell me"
 * report back where it was asked, instead of starting a new top-level
 * post whose replies reach a session that never saw the request.
 */
const originThreadFor = (session: Session, destination: ScheduleDestination): string | undefined => {
  const channel = session.metadata?.channel;
  const room = conversationContextFrom(session.metadata);
  if (typeof channel !== 'string' || room?.id === undefined || room.threadRoot === undefined) {
    return undefined;
  }
  return sameConversation({ channel, to: room.id }, destination) ? room.threadRoot : undefined;
};

export const SCHEDULE_EVERY_TOOL_NAME = 'schedule.every';

export const SCHEDULE_AT_TOOL_NAME = 'schedule.at';

export const SCHEDULE_ON_TOOL_NAME = 'schedule.on';

/** The most turns an hour an event trigger may ask for: one every 30 seconds. */
const MAX_EVENT_TRIGGER_PER_HOUR = 120;

export const SCHEDULE_LIST_TOOL_NAME = 'schedule.list';

export const SCHEDULE_CANCEL_TOOL_NAME = 'schedule.cancel';

export const SCHEDULE_EXTEND_TOOL_NAME = 'schedule.extend';

/** Exactly one of `every` or `cron`, parsed, as `schedule.every` and `schedule.extend` both take them. */
const recurringCadence = (input: JsonObject): ScheduleCadence => {
  const every = typeof input.every === 'string' ? input.every.trim() : '';
  const cron = typeof input.cron === 'string' ? input.cron.trim() : '';
  if ((every === '') === (cron === '')) {
    throw new Error('Pass exactly one of "every" (an interval) or "cron" (a cron expression).');
  }
  if (every) {
    const intervalMs = parseInterval(every);
    if (intervalMs === undefined) {
      throw new Error(`Not an interval: "${every}". Use a positive integer and one unit — "90s", "30m", "2h", "1d".`);
    }
    return { kind: 'every', intervalMs };
  }
  parseCronExpression(cron); // Refuse a bad expression here, with its own message.
  return { kind: 'cron', expression: cron };
};

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/**
 * A year-first date with `-` or `/` between its parts. The year may take
 * ISO's expanded form (`+010000`), so a date past 9999 is refused for being
 * too far out rather than for its shape.
 */
const AT_DATE = String.raw`(?:[+-]\d{6}|\d{4})([-/])\d{1,2}\1\d{1,2}`;

/** That date alone, with no time. */
const AT_DATE_ONLY = new RegExp(`^${AT_DATE}$`);

/**
 * That date with a time: `T` or a space, hours and minutes, optional
 * seconds, optional `Z` or offset (none is this host's local time). `Date`
 * reads these the ISO way. Whatever else it parses it reads by its own
 * rules, and a person approved the text as typed: `01/02/2031` is month
 * first, `2031` is January 1 at midnight UTC, `Feb 30 2031 7:00` rolls into
 * March, and a date alone is midnight UTC, the evening before west of
 * Greenwich (or local midnight, once it has slashes).
 */
const AT_TIMESTAMP = new RegExp(String.raw`^${AT_DATE}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$`, 'i');

/**
 * Why a timestamp's leading year-month-day can't be scheduled, when its
 * month has no such day. `Date` refuses month 13 and day 0 but rolls
 * `2031-02-30` over to March 2, so a one-shot set for a day that doesn't
 * exist would fire on one nobody named, after a person approved the date
 * as typed.
 */
const missingDayOf = (text: string): string | undefined => {
  const match = /^(\d{4})([-/])(\d{1,2})\2(\d{1,2})(?!\d)/.exec(text);
  if (!match) {
    return undefined;
  }
  const year = Number(match[1]);
  const month = Number(match[3]);
  const day = Number(match[4]);
  if (month < 1 || month > 12) {
    return undefined;
  }
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
  return day > days ? `There is no ${match[0]}: ${MONTH_NAMES[month - 1]} ${year} has ${days} days.` : undefined;
};

/**
 * The host's IANA zone, as the parenthetical after "this host's local
 * time". A model is told the time in UTC, and nothing else it sees names
 * the host's zone, so without this "2pm" is a different instant on a Mac
 * in New York and on a host running UTC. Empty when the runtime reports no
 * zone, leaving the wording as it was.
 */
const hostZoneNote = (): string => {
  const zone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  return typeof zone === 'string' && zone.length > 0 ? ` (${zone})` : '';
};

/**
 * What every creating tool takes besides its cadence, checked: the prompt,
 * and where its reports go. Throws the refusal for input that can't be set.
 */
const creationInputOf = (input: JsonObject): { prompt: string; destination: ScheduleDestination | undefined } => {
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  if (!prompt) {
    throw new Error('A schedule needs a non-empty "prompt" — the instruction each firing runs.');
  }
  if (input.destination !== undefined && parseScheduleDestinationInput(input.destination) === undefined) {
    throw new Error('"destination" must be { channel, to } with non-empty strings, or omitted.');
  }
  if (input.topLevel !== undefined && typeof input.topLevel !== 'boolean') {
    throw new Error('"topLevel" must be true or false.');
  }
  const destination = parseScheduleDestinationInput(input.destination);
  if (destination?.thread !== undefined && input.topLevel === true) {
    throw new Error('Pass either a destination "thread" or "topLevel": true, not both.');
  }
  return { prompt, destination };
};

/** An event trigger's cadence from `schedule.on`'s input, checked. */
const eventCadenceOf = (input: JsonObject): ScheduleCadence => {
  const source = typeof input.source === 'string' ? input.source.trim() : '';
  if (!source) {
    throw new Error('schedule.on needs a "source": the id of an event source the operator configured, like "github".');
  }
  if (input.filter === undefined) {
    throw new Error('schedule.on needs a "filter": one expression such as { "exact": { "type": "com.github.pull_request_review.submitted" } }.');
  }
  const filter = parseEventFilter(input.filter);
  const quietHours = input.quietHours !== undefined ? parseQuietHours(input.quietHours) : undefined;
  const maxPerHour = input.maxPerHour;
  if (maxPerHour !== undefined
    && (typeof maxPerHour !== 'number' || !Number.isInteger(maxPerHour) || maxPerHour < 1 || maxPerHour > MAX_EVENT_TRIGGER_PER_HOUR)) {
    throw new Error(`"maxPerHour" must be a whole number from 1 to ${MAX_EVENT_TRIGGER_PER_HOUR}.`);
  }
  return {
    kind: 'event',
    source,
    filter,
    ...(quietHours !== undefined ? { quietHours } : {}),
    ...(maxPerHour !== undefined ? { maxPerHour: maxPerHour as number } : {}),
  };
};

/**
 * A creating tool's `refusalFor`: the refusal its `execute` would give
 * this input, or nothing when the input can be set. Creating a schedule is
 * gated, and a person asked about a call that is then refused has said yes
 * for nothing, and is asked again for the fixed one. `check` makes the
 * checks `execute` makes, in its order, so the text is the same. The
 * scheduler's own checks (a destination the agent can't post to, a source
 * nobody configured) still answer after the approval.
 */
const refusalOf = (check: (input: JsonObject) => unknown) => (input: JsonObject): string | undefined => {
  try {
    check(input);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

/**
 * The six `schedule.*` tools over one handle.
 *
 * Risk is split per tool, not per toolset: creating a schedule spends
 * future money unattended and (with a destination) mints a standing
 * permission to speak, so `schedule.every`, `schedule.at` and `schedule.on`
 * are `gated` —
 * the approval of THAT call is the human decision the whole step leans on.
 * `schedule.list` is a read, and `schedule.cancel` only ever narrows
 * authority — it is the reversal the risk note in the spec names — so both
 * are `safe`: a headless agent that set a bad schedule must be able to
 * undo it without waiting for the human whose absence is the problem.
 * `schedule.extend` is `safe` for cancel's reason: slowing only drops
 * firings a person already approved, and leaves the prompt and the
 * destination grant as they were.
 */
export const createScheduleTools = (scheduler: SchedulerHandle): Tool[] => {
  // Read once, so every description and message from one set agrees.
  const zone = hostZoneNote();
  const create = async (
    session: Session,
    cadence: ScheduleCadence,
    input: JsonObject,
    context: ExecutionContext | undefined,
  ): Promise<JsonObject> => {
    const { prompt, destination: parsed } = creationInputOf(input);
    let destination = parsed;
    if (parsed !== undefined && parsed.thread === undefined && input.topLevel !== true) {
      const thread = originThreadFor(session, parsed);
      destination = thread !== undefined ? { ...parsed, thread } : parsed;
    }
    const record = await scheduler.create({
      agentId: session.agent.id,
      cadence,
      prompt,
      ...(destination ? { destination } : {}),
      createdBy: session.id,
      trust: sessionWriteTrust(session),
      // From the runner alone, never the input: a person said yes to this
      // call, so they were shown this prompt.
      ...(context?.approvedBy !== undefined ? { approvedBy: context.approvedBy } : {}),
    });
    return { created: true, schedule: describeSchedule(record) };
  };

  /** A one-shot's time, read as a person approves it typed; throws for one that can't be set. */
  const atTimeOf = (input: JsonObject): { at: string; parsed: Date } => {
    const at = typeof input.at === 'string' ? input.at.trim() : '';
    const parsed = new Date(at);
    if (!AT_TIMESTAMP.test(at) || Number.isNaN(parsed.getTime())) {
      if (AT_DATE_ONLY.test(at) && !Number.isNaN(parsed.getTime())) {
        throw new Error(`${at} names a day but no time. Add one, like 2026-09-01T09:00:00 for 9 AM on this host's clock${zone}, `
          + 'or end it with Z or an offset for another zone.');
      }
      throw new Error(`Not a timestamp: "${at}". Use ISO-8601, e.g. 2026-09-01T07:00:00.`);
    }
    const missingDay = missingDayOf(at);
    if (missingDay) {
      throw new Error(missingDay);
    }
    return { at, parsed };
  };
  const pastRefusal = (at: string): Error => new Error(`${at} is in the past — a one-shot schedule must name a future time.`);

  return [
    {
      name: SCHEDULE_EVERY_TOOL_NAME,
      activity: 'setting a schedule',
      description: 'Set a recurring schedule for yourself: an interval ("30m", "1d") or a five-field cron expression, the prompt each firing runs, and optionally the destination your reports are pre-authorized to post to. Creating a schedule needs human approval once; its firings then run unattended.',
      risk: 'gated',
      parameters: {
        type: 'object',
        properties: {
          every: { type: 'string', description: 'Interval like "90s", "30m", "2h", "1d". Exactly one of "every" or "cron".' },
          cron: { type: 'string', description: `Five-field cron expression (minute hour day-of-month month day-of-week), this host's local time${zone}. Exactly one of "every" or "cron".` },
          prompt: { type: 'string', description: 'The instruction each firing runs, phrased to stand alone.' },
          destination: SCHEDULE_DESTINATION_PARAMETER,
          topLevel: TOP_LEVEL_PARAMETER,
        },
        required: ['prompt'],
      },
      refusalFor: refusalOf((input) => {
        recurringCadence(input);
        creationInputOf(input);
      }),
      async execute(input: JsonObject, session: Session, context?: ExecutionContext) {
        return create(session, recurringCadence(input), input, context);
      },
    },
    {
      name: SCHEDULE_AT_TOOL_NAME,
      activity: 'setting a schedule',
      description: 'Schedule a one-shot run of a prompt at a future time (ISO-8601). Needs human approval once; the firing then runs unattended.',
      risk: 'gated',
      parameters: {
        type: 'object',
        properties: {
          at: { type: 'string', description: `When to fire, ISO-8601 with a time (e.g. 2026-09-01T07:00:00, this host's local time${zone} unless it ends in Z or an offset). Must be in the future.` },
          prompt: { type: 'string', description: 'The instruction the firing runs, phrased to stand alone.' },
          destination: SCHEDULE_DESTINATION_PARAMETER,
          topLevel: TOP_LEVEL_PARAMETER,
        },
        required: ['at', 'prompt'],
      },
      refusalFor: refusalOf((input) => {
        const { at, parsed } = atTimeOf(input);
        if (parsed.getTime() <= Date.now()) {
          throw pastRefusal(at);
        }
        creationInputOf(input);
      }),
      async execute(input: JsonObject, session: Session, context?: ExecutionContext) {
        const { at, parsed } = atTimeOf(input);
        if (parsed.getTime() <= Date.now()) {
          // A person said yes, and the time was still ahead when they were
          // asked (refusalFor answers a past one first), so it passed while
          // they decided. Said as that, not as the agent naming the past.
          throw context?.approvedBy !== undefined
            ? new Error(`${at} passed while this call waited for approval. Nothing was scheduled; set it again for a time still ahead if it is still wanted.`)
            : pastRefusal(at);
        }
        return create(session, { kind: 'at', at: parsed.toISOString() }, input, context);
      },
    },
    {
      name: SCHEDULE_ON_TOOL_NAME,
      activity: 'setting a schedule',
      description: 'Set an event trigger for yourself: when a delivery from an operator-configured event source (like "github") passes your filter, run your prompt with the event appended. '
        + 'The filter uses the CloudEvents dialects exact, prefix, suffix, all, any and not over attributes such as type, subject, actor and author; a key like "data.review.body" matches a string inside the event\'s data. '
        + 'The event text is from outside, so the turn runs labeled external. Needs human approval once; firings then run unattended.',
      risk: 'gated',
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string', description: 'The event source id the operator configured, e.g. "github".' },
          filter: {
            type: 'object',
            description: 'One filter expression with exactly one dialect key, e.g. { "all": [ { "exact": { "actor": "chatgpt-codex-connector[bot]" } }, { "prefix": { "type": "com.github.pull_request_review" } } ] }.',
          },
          prompt: { type: 'string', description: 'The instruction each firing runs, phrased to stand alone. The event follows it.' },
          quietHours: {
            type: 'object',
            description: 'Optional daily window in which firings are held and then sent together, e.g. { "from": "22:00", "to": "07:00", "timeZone": "America/New_York" }.',
            properties: {
              from: { type: 'string', description: 'Start, HH:MM on a 24-hour clock.' },
              to: { type: 'string', description: 'End, HH:MM on a 24-hour clock.' },
              timeZone: { type: 'string', description: 'IANA time zone, e.g. "America/New_York".' },
            },
            required: ['from', 'to', 'timeZone'],
          },
          maxPerHour: { type: 'number', description: `Most turns an hour this trigger may start (default ${DEFAULT_EVENT_MAX_PER_HOUR}, at most ${MAX_EVENT_TRIGGER_PER_HOUR}).` },
          destination: SCHEDULE_DESTINATION_PARAMETER,
          topLevel: TOP_LEVEL_PARAMETER,
        },
        required: ['source', 'filter', 'prompt'],
      },
      refusalFor: refusalOf((input) => {
        eventCadenceOf(input);
        creationInputOf(input);
      }),
      async execute(input: JsonObject, session: Session, context?: ExecutionContext) {
        return create(session, eventCadenceOf(input), input, context);
      },
    },
    {
      name: SCHEDULE_LIST_TOOL_NAME,
      activity: 'checking schedules',
      description: 'List your own schedules: cadence, prompt, destination, and when each fires next.',
      // A read of state this agent itself created.
      risk: 'safe',
      readOnly: true,
      parameters: { type: 'object', properties: {} },
      async execute(_input: JsonObject, session: Session, context) {
        const records = await scheduler.list(session.agent.id);
        // Each prompt was written by the session that set the schedule, at
        // that session's label — and a schedule from before labels existed
        // has none. Listing puts those prompts in front of the model, so the
        // call is marked at the lowest of them, as `memory.recall` marks a
        // hit: a fresh session must not restate a tainted prompt as its own.
        const lowest = leastTrusted(...records.map((record) => record.trust ?? 'unknown'));
        if (records.length > 0 && isTaintedTrust(lowest)) {
          context?.markTrust?.(lowest);
        }
        return { schedules: records.map(describeSchedule) };
      },
    },
    {
      name: SCHEDULE_CANCEL_TOOL_NAME,
      activity: 'cancelling a schedule',
      description: 'Cancel one of your schedules by id. Cancelling also revokes the pre-authorized destination that was approved with it.',
      // Cancel only ever NARROWS authority — it destroys a human-minted
      // grant — and it is the reversal that keeps schedule creation short
      // of `dangerous`. Gating it would leave a headless agent unable to
      // undo its own schedule for want of the human whose absence is the
      // point of headless.
      risk: 'safe',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'The schedule id, from schedule.list or the creation result.' },
        },
        required: ['id'],
      },
      async execute(input: JsonObject, session: Session) {
        const id = typeof input.id === 'string' ? input.id.trim() : '';
        if (!id) {
          throw new Error('schedule.cancel requires a non-empty "id".');
        }
        const cancelled = await scheduler.cancel(session.agent.id, id);
        if (!cancelled) {
          throw new Error(`No schedule of yours has id ${id}. schedule.list shows what exists.`);
        }
        return { cancelled: true, id };
      },
    },
    {
      name: SCHEDULE_EXTEND_TOOL_NAME,
      activity: 'changing a schedule',
      description: 'Slow one of your own recurring schedules: a longer "every" for an interval schedule, or for a cron schedule a cron that fires only at times it already fires. '
        + 'Runs without approval, since it only drops firings a person already approved. The prompt and destination stay as they were, and a note is posted where the schedule reports. '
        + 'To run more often or change anything else, set a new schedule and cancel this one.',
      risk: 'safe',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'The schedule id, from schedule.list or the creation result.' },
          every: { type: 'string', description: 'For an interval schedule: a longer interval, like "2h". Exactly one of "every" or "cron".' },
          cron: { type: 'string', description: 'For a cron schedule: a five-field cron that fires only at times the current one does, like "10 */2 * * *" for "10,40 * * * *". Exactly one of "every" or "cron".' },
        },
        required: ['id'],
      },
      async execute(input: JsonObject, session: Session) {
        const id = typeof input.id === 'string' ? input.id.trim() : '';
        if (!id) {
          throw new Error('schedule.extend requires a non-empty "id".');
        }
        const record = await scheduler.extend(session.agent.id, id, recurringCadence(input));
        if (!record) {
          throw new Error(`No schedule of yours has id ${id}. schedule.list shows what exists.`);
        }
        // Without its prompt: another session may have written it, at a
        // lower label, and slowing needs no copy of it. schedule.list shows
        // it, and marks the call for it.
        const { prompt: _prompt, ...schedule } = describeSchedule(record);
        return { extended: true, schedule };
      },
    },
  ];
};
