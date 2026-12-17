import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  carriesKey,
  leastTrusted,
  SENDER_TRUST_METADATA_KEY,
  startsTurn,
  type JsonObject,
  type Message,
  type Session,
  type SessionStatus,
  type SessionStoppedEarly,
  type TrustLevel,
  wholeCharactersUpTo,
} from '@stratusagent/core';
import {
  canonicalDestination,
  DEFAULT_EVENT_MAX_PER_HOUR,
  describeCadence,
  isSchedulableSlot,
  isWithinQuietHours,
  MESSAGE_SEND_TOOL_NAME,
  nextFireAfter,
  planScheduleExtension,
  SCHEDULE_ID_METADATA_KEY,
  SCHEDULED_TURN_METADATA_KEY,
  type ScheduleCreateInput,
  type ScheduleDestination,
  type ScheduleRecord,
  type SchedulerHandle,
  DELEGATED_SESSION_ID_MARKER,
} from '@stratusagent/agents';
import { assertDerivedStatePathSync } from '@stratusagent/state';

import type { EventTrigger } from './event-intake.ts';
import type { EventFiringRow, SqliteEventStore } from './events.ts';
import { tightenSqliteFile } from './sessions.ts';
import { SUB_AGENT_SESSION_ID_MARKER } from './session-keys.ts';

/**
 * Durable schedules, in the same database sessions live in — a schedule
 * survives a restart the way a parked approval does, and an operator has
 * one file to back up, not two.
 *
 * Its own connection rather than a second table grown through
 * `SqliteSessionStore`, because the CLI opens this store *without* a
 * gateway: `stratus schedules` lists and cancels against the daemon's
 * database directly, and WAL mode is what makes two processes on one file
 * routine. The `next_fire_at` column exists so the due scan every tick
 * runs reads no JSON body; the empty string means "spent" (a one-shot that
 * fired, kept only until the turn it pre-authorized finishes) and sorts
 * before every real timestamp, which is why the scan compares both ends.
 */
export interface SqliteScheduleStoreOptions {
  /**
   * The state home `filePath` was derived under, when it was — `fleet.db`
   * is. Every component below it must then be real, the rule
   * `assertDerivedStatePath` owns: this constructor creates the file, puts
   * it in WAL, chmods it and creates the table, so without the check a
   * linked `fleet.db` has all of that done to whatever it points at. The
   * `stratus schedules` commands open it directly, with no session index
   * or migration ahead of them to refuse the link first. Omitted for the
   * legacy database, which an operator may have relocated before the rule.
   */
  stateHome?: string;
}

/**
 * Open `fleet.db` the way every store sharing it must: the derived-path
 * check, an owner-only directory and file, WAL with a busy timeout, then
 * `schema`, then the sidecars tightened. One implementation, because the
 * schedule store and the event store each hold their own
 * connection to this file, and a second copy of this sequence is the one
 * that drifts.
 */
export const openFleetDatabase = (
  filePath: string,
  options: SqliteScheduleStoreOptions,
  schema: string,
): DatabaseSync => {
  if (options.stateHome !== undefined) {
    assertDerivedStatePathSync(options.stateHome, filePath, 'file');
  }
  // Same posture as the session store sharing this file: the directory
  // and the database must not be readable by other local users, and the
  // sidecar chmods cover databases created under a looser umask.
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(filePath);
  try {
    chmodSync(filePath, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  db.exec('PRAGMA journal_mode = WAL');
  // WAL serializes writers to one at a time across the whole file, and
  // this database is shared between two processes: the daemon claims
  // slots and saves sessions while `stratus schedules cancel` deletes a
  // row from another connection. Without a busy timeout the loser of that
  // lock throws `database is locked` immediately — a cancel that silently
  // failed would leave the schedule (and its destination grant) live.
  // Wait for the writer instead.
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(schema);
  tightenSqliteFile(filePath);
  return db;
};

export class SqliteScheduleStore {
  private readonly db: DatabaseSync;

  constructor(filePath: string, options: SqliteScheduleStoreOptions = {}) {
    // `schedule_outages` holds one row per agent and report location whose
    // scheduled runs are failing and have been said to be (`beginOutage`).
    // Its own table, not a field on a schedule's row: one outage spans every
    // schedule of the agent's that reports there, and `claimSlot` rewrites a
    // row's whole body from a read taken before its awaits. Created with no
    // schema stamp bump, like `event_firings` and `tasks`, so an older build
    // still opens the home and never reads it.
    this.db = openFleetDatabase(filePath, options, `
      CREATE TABLE IF NOT EXISTS schedules (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        next_fire_at TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS schedule_outages (
        agent_id TEXT NOT NULL,
        report_to TEXT NOT NULL,
        since TEXT NOT NULL,
        PRIMARY KEY (agent_id, report_to)
      );
    `);
  }

  insert(record: ScheduleRecord): void {
    this.db
      .prepare('INSERT INTO schedules (id, agent_id, next_fire_at, body, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(record.id, record.agentId, record.nextFireAt ?? '', JSON.stringify(record), record.createdAt);
  }

  get(id: string): ScheduleRecord | undefined {
    const row = this.db.prepare('SELECT body FROM schedules WHERE id = ?').get(id) as
      | { body: string }
      | undefined;
    return row ? (JSON.parse(row.body) as ScheduleRecord) : undefined;
  }

  /** Every schedule, oldest first — the operator's audit list. */
  list(agentId?: string): ScheduleRecord[] {
    const rows = (agentId !== undefined
      ? this.db.prepare('SELECT body FROM schedules WHERE agent_id = ? ORDER BY created_at ASC').all(agentId)
      : this.db.prepare('SELECT body FROM schedules ORDER BY created_at ASC').all()) as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as ScheduleRecord);
  }

  /** Schedules whose slot has arrived. ISO strings order lexicographically. */
  due(nowIso: string): ScheduleRecord[] {
    const rows = this.db
      .prepare("SELECT body FROM schedules WHERE next_fire_at != '' AND next_fire_at <= ? ORDER BY next_fire_at ASC")
      .all(nowIso) as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as ScheduleRecord);
  }

  /**
   * Consume a slot, atomically: the write the double-run guarantee rests
   * on, executed BEFORE the dispatch so a daemon that dies mid-firing
   * restarts to a row whose window is already spent.
   *
   * Conditional on the slot still being the one the tick read, because
   * the read and this write are separated by real time and the CLI
   * deletes rows from another process: a schedule cancelled in that gap
   * must stay cancelled — `stratus schedules cancel` revoking the grant
   * but the prompt running anyway would be the worst of both. False means
   * the row is gone or its slot moved, and the caller fires nothing.
   */
  claimSlot(record: ScheduleRecord, expectedNextFireAt: string): boolean {
    return this.db
      .prepare('UPDATE schedules SET next_fire_at = ?, body = ? WHERE id = ? AND next_fire_at = ?')
      .run(record.nextFireAt ?? '', JSON.stringify(record), record.id, expectedNextFireAt)
      .changes > 0;
  }

  /**
   * Delete a schedule. When it was the last of its agent's schedules that
   * report where it did, an outage there is forgotten too: nothing is left
   * to say it's over, and a schedule set there later must be announced
   * afresh rather than stay quiet behind it.
   *
   * The delete goes first and alone: a cancel revokes a destination grant,
   * so nothing about outages may fail it or roll it back, an unreadable row
   * included. The cleanup after it needs no shared transaction, since
   * `beginOutage` checks for a reporting schedule under its own lock: one
   * before the delete is ended here, one after it is refused there.
   */
  delete(id: string): boolean {
    let row: ScheduleRecord | undefined;
    try {
      row = this.get(id);
    } catch {
      row = undefined;
    }
    const deleted = this.db.prepare('DELETE FROM schedules WHERE id = ?').run(id).changes > 0;
    if (deleted && row?.destination !== undefined) {
      const { agentId, destination } = row;
      try {
        this.writing(() => {
          const where = reportLocation(destination);
          if (!this.reportsAt(agentId, where)) {
            this.endOutage(agentId, where);
          }
        });
      } catch {
        // An unreadable row of the agent's: the outage, if any, then stays
        // until a run there gets through.
      }
    }
    return deleted;
  }

  /**
   * Record that `agentId`'s scheduled runs reporting at `where`
   * (`reportLocation`) are failing. True only for the call that recorded
   * it, so of several firings failing at once, or one on each side of a
   * restart, exactly one posts the notice. Never recorded where none of the
   * agent's schedules reports any more: with `delete`, that keeps every
   * outage tied to a schedule that can still end it, whatever order a
   * cancel and a notice land in, from this process or another.
   */
  beginOutage(agentId: string, where: string, since: string): boolean {
    return this.writing(() => this.reportsAt(agentId, where)
      && this.db
        .prepare('INSERT OR IGNORE INTO schedule_outages (agent_id, report_to, since) VALUES (?, ?, ?)')
        .run(agentId, where, since)
        .changes > 0);
  }

  /** Clear that record. True only for the call that cleared it: the one that says runs are back. */
  endOutage(agentId: string, where: string): boolean {
    return this.db
      .prepare('DELETE FROM schedule_outages WHERE agent_id = ? AND report_to = ?')
      .run(agentId, where)
      .changes > 0;
  }

  /** Whether any of the agent's schedules reports at `where`. */
  private reportsAt(agentId: string, where: string): boolean {
    return this.list(agentId).some((row) => row.destination !== undefined && reportLocation(row.destination) === where);
  }

  /**
   * A read and the write it decides, as one: `stratus schedules cancel`
   * deletes from another process, which must not land between them.
   */
  private writing<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}

/**
 * Where a schedule's reports land, as one string: its destination's
 * canonical form plus the thread, since a notice goes where the reports
 * go and a person reading one thread doesn't read another.
 */
const reportLocation = (destination: ScheduleDestination): string =>
  destination.thread === undefined ? canonicalDestination(destination) : `${canonicalDestination(destination)} thread ${destination.thread}`;

/**
 * The session-id namespace scheduled firings live in — `schedule:<id>:<slot>`.
 *
 * Reserved: the gateway refuses an *external* dispatch (a control-API
 * message post, a channel) that names a session id in this space, so the
 * only turns that ever run on a firing's session are the firing itself.
 * That is the load-bearing half of the destination carve-out being
 * unforgeable — the id is derivable from `GET /schedules`, so keeping it
 * out of an attacker's reach depends on nobody but the scheduler being
 * allowed to dispatch into it, not on it being secret.
 */
export const SCHEDULE_SESSION_ID_PREFIX = 'schedule:';

/** Whether a session id belongs to the reserved scheduled-firing namespace. */
export const isScheduleSessionId = (sessionId: string): boolean =>
  sessionId.startsWith(SCHEDULE_SESSION_ID_PREFIX);

/**
 * Whether a session id is a firing's own session (`schedule:<id>:<slot>`,
 * or an event trigger's `schedule:<id>:event-<hash>`) rather than a run one
 * of its turns started beneath it. An `agent.spawn` sub-agent and an
 * `agent.delegate` worker take ids that extend their parent's, so they
 * share the namespace without being the firing: nobody saved their
 * instruction as a schedule, and they report to the turn that started them.
 */
export const isFiringSessionId = (sessionId: string): boolean =>
  isScheduleSessionId(sessionId)
  && !sessionId.includes(SUB_AGENT_SESSION_ID_MARKER)
  && !sessionId.includes(DELEGATED_SESSION_ID_MARKER);

/** The longest prefix of `text` that fits in `bytes` of UTF-8, never splitting a character. */
export const utf8Prefix = (text: string, bytes: number): string => {
  const { read } = new TextEncoder().encodeInto(text, new Uint8Array(Math.max(0, bytes)));
  return text.slice(0, read);
};

/**
 * What the next firing of a schedule reads from the one before it,
 * from the gateway's session store: the status, the stopped-early
 * marker, the latest reply and the label that reply carries. Never the
 * transcript.
 */
export interface PreviousRun {
  status: SessionStatus;
  stoppedEarly?: SessionStoppedEarly;
  /** The latest turn's text (`latestTurnReply`): for a stopped run, its wrap-up. */
  reply?: string;
  /** The label the run's own words carry (`sessionWriteTrust`). */
  trust: TrustLevel;
}

/** A resumed firing carries at most this much of the stopped run's summary. */
export const RESUME_SUMMARY_MAX_BYTES = 4_096;

const STOPPED_EARLY_WHY: Record<string, string> = {
  'turn-limit': 'it used all its steps',
  'repeated-failure': 'it kept hitting the same failure',
};

const ordinal = (n: number): string => {
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th');
  return `${n}${suffix}`;
};

/**
 * What a firing that resumes sees after its schedule's prompt: when the
 * stopped run ended and why, its own summary of what was done and left
 * (capped), and, from the second stop in a row, that it's a repeat. The
 * runtime posts nothing about a repeat: only the agent knows whether a
 * person is waiting, so it's told it may post one line to the destination
 * its schedule was approved with, when there is one.
 */
export const renderResumeBlock = (
  stoppedEarly: SessionStoppedEarly,
  reply: string | undefined,
  streak: number,
  reportsSomewhere: boolean,
): string => {
  const text = reply?.trim() ?? '';
  const summary = text === ''
    ? 'It left no summary.'
    : Buffer.byteLength(text) <= RESUME_SUMMARY_MAX_BYTES
      ? text
      : `${utf8Prefix(text, RESUME_SUMMARY_MAX_BYTES)}\n[summary cut at ${Math.round(RESUME_SUMMARY_MAX_BYTES / 1_024)} KB]`;
  const when = typeof stoppedEarly.at === 'string' ? `, at ${stoppedEarly.at},` : '';
  const why = STOPPED_EARLY_WHY[stoppedEarly.reason] ?? 'it stopped before finishing';
  const lines = [
    `Your last run of this schedule${when} stopped early: ${why}. What it said was done and what was left:`,
    '',
    summary,
    '',
    "Carry on from there, and don't redo finished work.",
  ];
  if (streak >= 2) {
    lines.push(
      '',
      `That was the ${ordinal(streak)} run in a row to stop early.`
        + (reportsSomewhere ? " If that blocks someone, post one line to this schedule's report destination saying what's stuck." : ''),
    );
  }
  return lines.join('\n');
};

/**
 * How late a timed firing may start and still be on time. A tick runs every
 * second, so an on-time firing starts within a few seconds of its slot, and
 * a minute is the finest step a cron or a reminder is written in.
 */
const LATE_FIRING_AFTER_MS = 60_000;

const counted = (count: number, unit: string): string => `${count} ${unit}${count === 1 ? '' : 's'}`;

/** `N minutes`, `H hours M minutes` below two days, then `D days`, rounded down. */
const lateness = (ms: number): string => {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) {
    return counted(minutes, 'minute');
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 48) {
    return minutes % 60 === 0 ? counted(hours, 'hour') : `${counted(hours, 'hour')} ${counted(minutes % 60, 'minute')}`;
  }
  return counted(Math.floor(hours / 24), 'day');
};

const WEEKDAY_UTC = new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: 'UTC' });

/**
 * What a timed firing that started a minute or more after its slot is told
 * after its schedule's prompt, or undefined when it is on time. Late is the
 * documented single catch-up after the daemon was stopped or the host
 * slept, a one-shot that waited out a restart, and a slot the per-agent cap
 * or a still-running previous run held back. Without it the turn has the
 * prompt and its own sent mark, the time it started, and a reminder set for
 * 2pm that runs at 5pm reads as on time. The slot is written the way that
 * mark writes a time, in UTC to the minute with the weekday, so the two
 * compare at a glance.
 */
const renderLateNote = (slot: string, now: Date): string | undefined => {
  const due = new Date(slot);
  const late = now.getTime() - due.getTime();
  if (!Number.isFinite(late) || late < LATE_FIRING_AFTER_MS) {
    return undefined;
  }
  const iso = due.toISOString();
  return `This run was due at ${WEEKDAY_UTC.format(due)} ${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC and started ${lateness(late)} late. `
    + 'If the time matters to what it does or says, account for that.';
};

/** How much of a failed send's error a failed-delivery notice quotes. */
const UNDELIVERED_ERROR_MAX_CHARS = 300;

/**
 * How a completed firing's `message.send` calls ended against its
 * schedule's destination: `reached` when one got there, a retry after a
 * failure included; `failed` with the first failed send's error, refused
 * included, when none did; `none` when it never tried, or only sent
 * elsewhere. Undefined for a run that hasn't completed: one still parked
 * on an approval may yet report, and one that failed is a different
 * problem. Reads tool results only, never what the agent said.
 *
 * With `idempotencyKey`, only the turn that key started counts, and no
 * message carrying it means no outcome. An event trigger's firings for
 * one subject share a session, so an earlier turn's post must not stand
 * for this one's, nor an earlier failed send be reported again.
 */
export type SendOutcome =
  | { kind: 'reached' }
  | { kind: 'failed'; error: string }
  | { kind: 'none' };

export const sendOutcome = (
  session: { status: SessionStatus; messages: readonly Message[] },
  destination: ScheduleDestination,
  idempotencyKey?: string,
): SendOutcome | undefined => {
  if (session.status !== 'completed') {
    return undefined;
  }
  let turn = session.messages;
  if (idempotencyKey !== undefined) {
    const start = turn.findLastIndex((message) => carriesKey(message, idempotencyKey));
    if (start < 0) {
      return undefined;
    }
    const next = turn.findIndex((message, index) => index > start && startsTurn(message));
    turn = turn.slice(start + 1, next < 0 ? undefined : next);
  }
  const target = canonicalDestination(destination);
  let failed: string | undefined;
  for (const { toolResult: result } of turn) {
    if (result?.toolName !== MESSAGE_SEND_TOOL_NAME) {
      continue;
    }
    if (result.ok) {
      const output = result.output as { destination?: unknown } | null;
      if (output?.destination === target) {
        return { kind: 'reached' };
      }
    } else {
      failed ??= result.error?.trim() || 'it failed without saying why';
    }
  }
  return failed !== undefined ? { kind: 'failed', error: failed } : { kind: 'none' };
};

/**
 * Whether a firing's send failed, alone: the failed send's error when
 * `sendOutcome` is `failed`, otherwise undefined. Kept for importers from
 * before `sendOutcome`.
 */
export const undeliveredSendError = (
  session: { status: SessionStatus; messages: readonly Message[] },
  destination: ScheduleDestination,
): string | undefined => {
  const outcome = sendOutcome(session, destination);
  return outcome?.kind === 'failed' ? outcome.error : undefined;
};

/**
 * The runtime's own words in a destination whose firing never reported
 * there. Not the run's final reply: that was written knowing nobody reads
 * it, so it can hold notes never meant for the channel.
 */
const renderUndeliveredNotice = (
  record: ScheduleRecord,
  sessionId: string,
  error: string,
): string => {
  const run = record.cadence.kind === 'event' ? 'event-triggered run' : 'scheduled run';
  return `${record.agentId}'s ${run} didn't report here. A message.send in it failed: ${quotedError(error)}`
    + ` Schedule ${record.id}, session ${sessionId}.`;
};

/**
 * An error as a notice quotes it: its first line, cut between characters
 * at `UNDELIVERED_ERROR_MAX_CHARS`, ending as a sentence.
 */
const quotedError = (error: string): string => {
  const firstLine = error.split('\n', 1)[0]!.trim();
  const quoted = firstLine.length <= UNDELIVERED_ERROR_MAX_CHARS
    ? firstLine
    : `${wholeCharactersUpTo(firstLine, UNDELIVERED_ERROR_MAX_CHARS - 1).trimEnd()}…`;
  return `${quoted}${/[.!?…]$/.test(quoted) ? '' : '.'}`;
};

/**
 * The runtime's own line where a schedule reports, when its agent's
 * scheduled runs there start failing (a provider's usage limit, a lost
 * sign-in): once per outage, however many of its schedules report there.
 */
const renderFailingNotice = (agentId: string, error: string): string =>
  `${agentId}'s scheduled runs here are failing: ${quotedError(error)}`
  + ' They keep trying on schedule. I\'ll say here when one gets through.';

/** The same, for a one-time run: it won't try again, so it says so itself. */
const renderOneShotFailedNotice = (agentId: string, error: string): string =>
  `${agentId}'s scheduled run here failed: ${quotedError(error)} It was set to run once, so it won't try again.`;

/** The line that ends an outage `renderFailingNotice` announced. */
const renderRunningAgainNotice = (agentId: string): string =>
  `${agentId}'s scheduled runs here are running again.`;

/**
 * The runtime's own line where a schedule reports, when its agent slows it:
 * slowing needs no approval, so the people who approved the schedule hear
 * about it where they read its reports.
 */
const renderSlowedNotice = (before: ScheduleRecord, after: ScheduleRecord): string => {
  const approved = after.approvedCadence !== undefined
    && describeCadence(after.approvedCadence) !== describeCadence(before.cadence)
    ? ` (approved as ${describeCadence(after.approvedCadence)})`
    : '';
  return `${after.agentId} slowed schedule ${after.id} from ${describeCadence(before.cadence)} to ${describeCadence(after.cadence)}${approved}.`
    + ` Next run: ${after.nextFireAt}.`;
};

export interface SchedulerLimits {
  /**
   * The floor under a recurring cadence, milliseconds. Applied to intervals
   * exactly and to cron expressions by their first observed gap — honest
   * enough to stop `* * * * *`, which is the schedule this floor exists
   * for. Default one minute.
   */
  minIntervalMs?: number;
  /**
   * Concurrent scheduled turns per agent. A firing that would exceed it is
   * deferred to the next tick, not dropped. Default 1: a schedule is the
   * first thing that can spend money while nobody watches, and the last
   * thing that should pile up behind its own slow firings.
   */
  maxConcurrentPerAgent?: number;
  /**
   * `maxConcurrentPerAgent` for the agents named here, by agent id: an
   * operator who wants one agent's work loops to overlap raises that agent
   * alone, and the rest keep the default. Only different schedules share
   * the extra room: one schedule still never starts a firing while its
   * previous one is running or waiting on an approval. Event triggers keep
   * their own cap (`SchedulerEventOptions.maxConcurrentPerAgent`).
   */
  maxConcurrentByAgent?: Readonly<Record<string, number>>;
  /** How often the due scan runs, milliseconds. Default one second. */
  tickMs?: number;
}

const DEFAULT_MIN_INTERVAL_MS = 60_000;
const DEFAULT_MAX_CONCURRENT_PER_AGENT = 1;
const DEFAULT_TICK_MS = 1_000;

/**
 * What the scheduler needs from its store — `SqliteScheduleStore` as the
 * runtime reads it. An interface so a test can wrap the real store and
 * misbehave in the gaps (a cancel racing a due scan), which is exactly
 * where the guarantees live.
 */
export interface ScheduleStoreLike {
  insert(record: ScheduleRecord): void;
  get(id: string): ScheduleRecord | undefined;
  list(agentId?: string): ScheduleRecord[];
  due(nowIso: string): ScheduleRecord[];
  claimSlot(record: ScheduleRecord, expectedNextFireAt: string): boolean;
  delete(id: string): boolean;
  /**
   * The failing-runs record (`SqliteScheduleStore.beginOutage`), which is
   * never recorded where none of the agent's schedules reports. Optional
   * for a store written before it: without both, a failed firing is a line
   * in the log, as it was.
   */
  beginOutage?(agentId: string, where: string, since: string): boolean;
  endOutage?(agentId: string, where: string): boolean;
}

export interface SchedulerRuntimeOptions {
  store: ScheduleStoreLike;
  /**
   * The gateway's own dispatch — never a second runner. Late-bound by
   * closure because the scheduler is built while the gateway still is.
   */
  dispatch(input: {
    sessionId: string;
    agentId: string;
    userMessage: string;
    metadata: JsonObject;
    /** An event firing's batch key: a repeat continues its turn rather than starting a second. */
    idempotencyKey?: string;
  }): Promise<unknown>;
  /**
   * Event triggers: the store their firings wait in, and the
   * sources the operator configured. Without it, an `event` cadence is
   * refused at creation: a trigger nothing can deliver to never fires.
   */
  events?: SchedulerEventOptions;
  /** The clock, for tests. Default `new Date()`. */
  now?(): Date;
  /**
   * Prove a destination can be served, rejecting with a message fit for
   * the person who named it. Called at creation — the whole point is
   * failing while somebody is present to hear why.
   */
  validateDestination(agentId: string, destination: ScheduleDestination): Promise<void>;
  /** Status of a firing's session, for the spent-one-shot sweep. */
  sessionStatus(sessionId: string): Promise<string | undefined>;
  /**
   * The session a schedule's previous firing ran in, or undefined when it
   * doesn't exist. Read when the next firing of an `every` or
   * `cron` schedule is claimed: a run that stopped early is that firing's
   * checkpoint, and a run still going holds the slot back. Without it,
   * every firing starts from its prompt alone, as before.
   */
  previousRun?(sessionId: string): Promise<PreviousRun | undefined>;
  /**
   * Once a firing with a destination has finished, how its sends ended
   * there (`sendOutcome`), read from the gateway's session store, and only
   * for a run that completed. `failed` is posted as a notice through
   * `notify`; `none` is a warning in the log. An event
   * firing passes its batch key, so only its own turn of the shared
   * session counts. Without it, `undeliveredSend` answers the first
   * question alone, and a run that never posted goes unsaid.
   */
  sendOutcome?(sessionId: string, destination: ScheduleDestination, idempotencyKey?: string): Promise<SendOutcome | undefined>;
  /**
   * What a finished firing's sends left undelivered
   * (`undeliveredSendError`). Read only when `sendOutcome` is absent.
   * Without either, or without `notify`, a report that never arrived goes
   * unsaid, as before.
   */
  undeliveredSend?(sessionId: string, destination: ScheduleDestination): Promise<string | undefined>;
  /**
   * Post the runtime's own notice to a firing's destination, thread
   * included: the one thing the scheduler says there itself, and only
   * where the schedule was approved to report.
   */
  notify?(agentId: string, destination: ScheduleDestination, text: string): Promise<void>;
  /**
   * Whether a firing's failure is a stop someone asked for (the gateway's
   * `abortTurns`: a stop from the dashboard or the control API, an agent's
   * deletion). That is nobody's outage, so nothing is said where the
   * schedule reports, as for the daemon's own shutdown. Without it, every
   * other failure is announced there (`notify`).
   */
  isStop?(error: unknown): boolean;
  /** The roster check: a schedule for an agent that does not exist is a refusal. */
  hasAgent(agentId: string): boolean;
  limits?: SchedulerLimits;
  /**
   * Run before every scan of due schedules. A rejection stops the
   * scheduler for good, before any slot is claimed: the gateway passes the
   * state-stamp check here, so a newer build stamping the home under a
   * live daemon stops its firings as well as its turns — a claimed slot is
   * a write into state this build no longer understands, and a one-shot
   * whose firing was refused afterwards would be retired unfired.
   *
   * May be synchronous, and the gateway's is: `start()` runs between the
   * control API announcing its address and the daemon marking itself
   * serving, and I/O there is a window in which a restart is refused as
   * "still starting".
   */
  ready?(): void | Promise<void>;
  /**
   * Whether the gateway's intake is paused. While it is, a due recurring
   * firing is skipped to its next slot (a paused agent catching up on hours
   * of missed firings the moment it resumes is the opposite of paused), and
   * a due one-shot waits: it has no next slot, so skipping it would drop it.
   * Consulted on every scan.
   */
  paused?(): boolean;
  log(line: string): void;
  warn(line: string): void;
}

export interface SchedulerEventOptions {
  store: Pick<SqliteEventStore, 'open' | 'claim' | 'hold' | 'finish' | 'retire' | 'turnsStartedSince' | 'prune'>;
  /** The configured source ids, read at each creation. */
  sources(): readonly string[];
  /**
   * Event firings per agent at once, apart from timed schedules' cap: a
   * Codex review must not wait behind a long work-loop firing, which is the
   * polling this replaces. A firing over it waits, it is not dropped.
   * Default 1.
   */
  maxConcurrentPerAgent?: number;
}

/** A held event firing older than this expires, so a long pause never ends in a burst. */
const EVENT_HOLD_MAX_MS = 24 * 60 * 60 * 1_000;

/** Held firings kept per coalescing key; older ones are superseded. */
const EVENT_HELD_PER_KEY = 5;

/** How often the event tables are pruned to their 7-day window and row cap. */
const EVENT_PRUNE_INTERVAL_MS = 60 * 60 * 1_000;

export interface SchedulerRuntime {
  /** The handle the `schedule.*` tools close over. */
  handle: SchedulerHandle;
  /** The event triggers on a source, for the intake's rule filter. */
  eventTriggers(sourceId: string): EventTrigger[];
  /**
   * Run the hold-or-fire step for waiting event firings now, rather than at
   * the next tick: the intake calls it after a delivery matched.
   */
  kickEvents(): void;
  /**
   * Take event triggers on a host that had no source when it built this
   * runtime: a plugin's source is known only once plugins load, after the
   * gateway built its scheduler. Once, and with the same options
   * `SchedulerRuntimeOptions.events` would have carried.
   */
  attachEvents(events: SchedulerEventOptions): void;
  /**
   * The destination carve-out, shaped for the permission policy's
   * `destinations` option: true exactly when this session is a firing of a
   * schedule that still exists, belongs to this session's agent, and was
   * approved with this destination. Consulted per call — a cancelled
   * schedule gates the very next send.
   */
  isPreauthorized(session: Session, destination: string): boolean;
  /**
   * The thread a live firing's send to its own schedule's destination goes
   * under when the call names none: the thread the schedule was set to
   * report into. Bound exactly as `isPreauthorized` is — a live firing, its
   * agent's schedule, the same conversation — so metadata alone never
   * steers a send.
   */
  reportThreadFor(session: Session, destination: ScheduleDestination): string | undefined;
  /**
   * Where a live firing's approval may be asked when its channel has no
   * approval channel of its own: the destination its schedule was approved
   * with, thread included. Bound exactly as `isPreauthorized`
   * is, so metadata alone never steers a prompt into a conversation.
   */
  approvalDestinationFor(session: Session): ScheduleDestination | undefined;
  /**
   * A firing's own prompt, for the review posture: the whole request of an
   * unattended turn, which a firing's message mixes with the events it
   * delivers. Bound to the session the scheduler opened for that schedule
   * (live, or resumed after a restart), so metadata alone never names a
   * prompt.
   */
  firingPromptFor(session: Session): { kind: 'schedule' | 'trigger'; prompt: string; trust: TrustLevel; approvedBy?: string } | undefined;
  /** All agents' schedules, for the operator surfaces. */
  list(): ScheduleRecord[];
  /** Cancel any agent's schedule — the operator's stop button. */
  cancel(scheduleId: string): boolean;
  /** Sweep missed windows and start the tick loop. */
  start(): Promise<void>;
  /** Stop arming ticks; new firings cease. Idempotent. */
  stop(): void;
  /** Settles when every firing this scheduler started has finished. */
  drain(): Promise<void>;
  /**
   * Retire a spent one-shot whose firing has just finished in THIS process
   * without having been started by it — a firing parked on a human when
   * the last daemon died and recovered by this one. The retirement that
   * normally follows a firing rides on the firing's own promise, which
   * died with that process; without this, the row stayed listed as a
   * schedule until the next restart's sweep. A row that still has a slot,
   * or is not a one-shot, is left alone — and so is one whose last firing
   * was not `sessionId`: the schedule id comes from session metadata, which
   * a row written before the public door refused the daemon's own keys
   * could carry from a caller, and a firing may retire only its own row.
   */
  retireSpentOneShot(scheduleId: string, sessionId: string): void;
}

type StoppedRun = PreviousRun & { stoppedEarly: SessionStoppedEarly };

/** What one firing carries from the run before it. */
interface ResumePlan {
  /** Runs in a row that stopped early, as of this claim. */
  streak: number;
  /** The stopped run this firing resumes from. */
  from?: { sessionId: string; run: StoppedRun };
}

export const createSchedulerRuntime = (options: SchedulerRuntimeOptions): SchedulerRuntime => {
  const { store, dispatch, validateDestination, sessionStatus, hasAgent, log, warn } = options;
  // Late-bindable once: see `attachEvents`.
  let events = options.events;
  const clock = options.now ?? (() => new Date());
  let maxEventsPerAgent = events?.maxConcurrentPerAgent ?? 1;
  const minIntervalMs = options.limits?.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
  const maxConcurrentPerAgent = options.limits?.maxConcurrentPerAgent ?? DEFAULT_MAX_CONCURRENT_PER_AGENT;
  // A Map, not the record itself: an agent called `constructor` must read
  // the default, not a property every object inherits.
  const maxConcurrentByAgent = new Map(Object.entries(options.limits?.maxConcurrentByAgent ?? {}));
  const capFor = (agentId: string): number => maxConcurrentByAgent.get(agentId) ?? maxConcurrentPerAgent;
  const tickMs = options.limits?.tickMs ?? DEFAULT_TICK_MS;

  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const inflight = new Set<Promise<void>>();
  const runningPerAgent = new Map<string, number>();
  /**
   * `${scheduleId}:${slot}` pairs a concurrency-cap deferral has already
   * logged, so a firing that outlasts its cadence warns once per deferred
   * slot rather than once per tick. Cleared when the slot finally fires or
   * is skipped — the same slot recurs on every tick until then.
   */
  const deferralsWarned = new Set<string>();
  /**
   * Session ids of firings THIS scheduler started and has not seen settle.
   *
   * The unforgeable half of the destination carve-out. Metadata alone
   * cannot be it: the control API forwards caller-supplied metadata into
   * new sessions, so a client could stamp a live schedule's id onto a
   * dispatch of its own and borrow the grant. Membership here is minted
   * only by `fireOrSkip`, in memory, so the only sessions that can pass
   * are the ones the scheduler itself dispatched — and a message queued
   * into a firing's session from outside runs after the firing settles
   * (single-flight), by which point the id is gone from this set.
   *
   * Deliberately not durable: a firing recovered after a restart (parked
   * on some other approval, which only happens where a human is
   * reachable) finishes without the grant and simply asks — losing a
   * convenience is the right failure direction for a security scope.
   */
  const activeFirings = new Set<string>();

  /**
   * The outcome source: `sendOutcome`, or the older `undeliveredSend` for
   * a host that wires only that one, which can't tell `none` from `reached`.
   */
  const outcomeOf = async (
    sessionId: string,
    destination: ScheduleDestination,
    idempotencyKey: string | undefined,
  ): Promise<SendOutcome | undefined> => {
    if (options.sendOutcome) {
      return options.sendOutcome(sessionId, destination, idempotencyKey);
    }
    const error = await options.undeliveredSend?.(sessionId, destination);
    return error !== undefined ? { kind: 'failed', error } : undefined;
  };

  /**
   * The row as it is now, when it is still this agent's and still reports
   * somewhere: a schedule cancelled mid-run took its destination grant with
   * it, and the runtime doesn't speak there in its place.
   */
  const liveReporting = (record: ScheduleRecord): (ScheduleRecord & { destination: ScheduleDestination }) | undefined => {
    const row = store.get(record.id);
    return row !== undefined && row.agentId === record.agentId && row.destination !== undefined
      ? row as ScheduleRecord & { destination: ScheduleDestination }
      : undefined;
  };

  /**
   * Outage changes and their notices, one at a time per agent and report
   * location: a run that gets through while a failure's notice is still
   * being posted waits for it, so the channel's last word and the record
   * agree. One process fires schedules, so in-process order is enough.
   */
  const outageSteps = new Map<string, Promise<void>>();
  const outageStep = (agentId: string, where: string, step: () => Promise<void>): Promise<void> => {
    const key = `${agentId}\u0000${where}`;
    const done = (outageSteps.get(key) ?? Promise.resolve()).then(step).catch(() => {});
    outageSteps.set(key, done);
    void done.then(() => {
      if (outageSteps.get(key) === done) {
        outageSteps.delete(key);
      }
    });
    return done;
  };

  /**
   * A firing that failed says so where its schedule reports. The caller
   * rules out a stop someone asked for and the daemon's own shutdown. A
   * one-time run says so itself, since it won't run again. A recurring
   * schedule or a trigger starts an outage for its agent there, and only
   * the firing that started it posts: the rest of the streak, the agent's
   * other schedules reporting there, and the firings after a restart stay
   * quiet until a run gets through (`reportRecovery`). A notice that can't
   * be posted ends the outage again, so the next failure tries again.
   * Never throws.
   */
  const reportFailure = async (record: ScheduleRecord, error: unknown): Promise<void> => {
    const { notify } = options;
    const { beginOutage, endOutage } = store;
    const what = record.cadence.kind === 'event' ? 'event trigger' : 'schedule';
    const text = (error instanceof Error ? error.message : String(error)).trim() || 'it failed without saying why';
    let first: (ScheduleRecord & { destination: ScheduleDestination }) | undefined;
    try {
      first = notify ? liveReporting(record) : undefined;
      if (!notify || first === undefined) {
        return;
      }
      if (first.cadence.kind === 'at') {
        await notify(first.agentId, first.destination, renderOneShotFailedNotice(first.agentId, text));
        return;
      }
    } catch (caught) {
      warn(`${what} ${record.id}: the notice that its run failed could not be posted: ${caught instanceof Error ? caught.message : String(caught)}`);
      return;
    }
    if (!beginOutage || !endOutage) {
      return;
    }
    const where = reportLocation(first.destination);
    await outageStep(first.agentId, where, async () => {
      let begun = false;
      try {
        // Read again after the wait: a schedule cancelled meanwhile took
        // its grant with it.
        const current = liveReporting(record);
        if (current === undefined || reportLocation(current.destination) !== where) {
          return;
        }
        if (!beginOutage.call(store, current.agentId, where, clock().toISOString())) {
          return;
        }
        begun = true;
        await notify(current.agentId, current.destination, renderFailingNotice(current.agentId, text));
        warn(`${what} ${record.id}: ${current.agentId}'s scheduled runs at ${where} are failing; posted a notice there`);
      } catch (caught) {
        const message = caught instanceof Error ? caught.message : String(caught);
        if (!begun) {
          warn(`${what} ${record.id}: the notice that its runs are failing could not be posted: ${message}`);
          return;
        }
        try {
          endOutage.call(store, record.agentId, where);
        } catch {
          // Left standing: the outage is then quiet until a run gets through.
        }
        warn(`${what} ${record.id}: the notice that its runs are failing could not be posted (${where}); the next failure tries again: ${message}`);
      }
    });
  };

  /**
   * A firing that got through ends its agent's outage where it reports, if
   * one was announced, and says so there once. A notice that can't be
   * posted puts the outage back, so the next run that gets through tries
   * again; the readers last heard the runs were failing. Not while the
   * scheduler is stopping: its channels may already be gone, and the
   * outage left standing is ended by the next start's first run that gets
   * through. Never throws.
   */
  const reportRecovery = async (record: ScheduleRecord): Promise<void> => {
    const { notify } = options;
    const { beginOutage, endOutage } = store;
    if (stopped || !notify || !beginOutage || !endOutage) {
      return;
    }
    const what = record.cadence.kind === 'event' ? 'event trigger' : 'schedule';
    let first: (ScheduleRecord & { destination: ScheduleDestination }) | undefined;
    try {
      first = liveReporting(record);
    } catch (error) {
      warn(`${what} ${record.id}: could not check whether its runs were failing: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (first === undefined) {
      return;
    }
    const where = reportLocation(first.destination);
    await outageStep(first.agentId, where, async () => {
      let ended = false;
      try {
        const current = liveReporting(record);
        if (stopped || current === undefined || reportLocation(current.destination) !== where) {
          return;
        }
        if (!endOutage.call(store, current.agentId, where)) {
          return;
        }
        ended = true;
        await notify(current.agentId, current.destination, renderRunningAgainNotice(current.agentId));
      } catch (error) {
        if (ended) {
          try {
            // Not where nothing reports any more: a cancel meanwhile ended it for good.
            beginOutage.call(store, record.agentId, where, clock().toISOString());
          } catch {
            // Then the readers aren't told: the log line below is the trace.
          }
        }
        warn(`${what} ${record.id}: the notice that its runs are getting through again could not be posted; the next run that gets through tries again: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  };

  /**
   * Whether a failure is one to announce: not a stop someone asked for,
   * and not the daemon's own shutdown, which stops this scheduler before
   * the gateway refuses or cuts short anything.
   */
  const isOutage = (error: unknown): boolean => !stopped && options.isStop?.(error) !== true;

  /**
   * A firing that tried to report and never got through says so
   * in its destination, instead of ending "completed" with nobody told.
   * One that never posted there at all is a warning in the log,
   * nothing more: a run that posts only when it has news is allowed to
   * stay quiet, but a report that was expected and never came now leaves
   * a trace. Read from the row as it is now, and again after the session
   * read: a schedule cancelled mid-run, or while that read awaited, took
   * its destination grant with it, and the runtime doesn't speak there in
   * its place. Never throws; a notice that can't be posted is a log line.
   */
  const reportUndelivered = async (record: ScheduleRecord, sessionId: string, idempotencyKey?: string): Promise<void> => {
    const { notify } = options;
    if (!options.sendOutcome && !(options.undeliveredSend && notify)) {
      return;
    }
    const live = (): ScheduleRecord | undefined => liveReporting(record);
    let undelivered = false;
    try {
      const before = live();
      if (before?.destination === undefined) {
        return;
      }
      const outcome = await outcomeOf(sessionId, before.destination, idempotencyKey);
      // Nothing awaits between this read and the post's start.
      const current = live();
      if (
        outcome === undefined
        || outcome.kind === 'reached'
        || current?.destination === undefined
        || canonicalDestination(current.destination) !== canonicalDestination(before.destination)
      ) {
        return;
      }
      if (outcome.kind === 'none') {
        const what = current.cadence.kind === 'event' ? 'event trigger' : 'schedule';
        warn(`${what} ${record.id}: session ${sessionId} finished without posting to its destination ${canonicalDestination(current.destination)} (no message.send reached it)`);
        return;
      }
      if (!notify) {
        return;
      }
      undelivered = true;
      await notify(current.agentId, current.destination, renderUndeliveredNotice(current, sessionId, outcome.error));
      warn(`schedule ${record.id}: no send reached ${canonicalDestination(current.destination)} in session ${sessionId}; posted a notice there`);
    } catch (error) {
      const what = undelivered ? 'the notice that no send reached its destination failed' : 'checking whether its report arrived failed';
      warn(`schedule ${record.id}: ${what} (session ${sessionId}): ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const enforceFloor = (input: ScheduleCreateInput): void => {
    const { cadence } = input;
    if (cadence.kind === 'every' && cadence.intervalMs < minIntervalMs) {
      throw new Error(
        `Schedules may not run more often than every ${Math.round(minIntervalMs / 1000)}s; ${Math.round(cadence.intervalMs / 1000)}s is below the floor.`,
      );
    }
    if (cadence.kind === 'cron') {
      // The first observed gap. Five-field cron cannot express anything
      // under a minute, so with the default floor this refuses nothing —
      // it exists for an operator who RAISES the floor, where `* * * * *`
      // must not slip past just for being spelled as a cron. An irregular
      // expression with one tight pair elsewhere still can — the
      // per-agent concurrency cap is the backstop that bounds the cost.
      const first = nextFireAfter(cadence, new Date());
      const second = first ? nextFireAfter(cadence, first) : undefined;
      if (first && second && second.getTime() - first.getTime() < minIntervalMs) {
        throw new Error(
          `Schedules may not run more often than every ${Math.round(minIntervalMs / 1000)}s; "${cadence.expression}" fires more often than that.`,
        );
      }
    }
  };

  /**
   * An event trigger: no slot, so the due scan never sees it; it fires when
   * a delivery matches. Refused for a source the operator hasn't configured,
   * now, while the person approving it can hear why.
   */
  /**
   * Writes a new row only while its agent is on the roster, checked with no
   * await before the write: a destination check awaits, and a delete can
   * reload the roster meanwhile. A delete sweeps the agent's schedules once
   * the reload is done, so a row written after it would outlive the agent.
   */
  const insertForRosterAgent = (record: ScheduleRecord): void => {
    if (!hasAgent(record.agentId)) {
      throw new Error(`Agent not found: ${record.agentId}`);
    }
    store.insert(record);
  };

  const createTrigger = async (input: ScheduleCreateInput): Promise<ScheduleRecord> => {
    if (input.cadence.kind !== 'event') {
      throw new Error('createTrigger takes an event cadence.');
    }
    if (!events) {
      throw new Error('This daemon takes no events: its config has no "events" sources and no plugin feeds one, so a trigger could never fire. The operator adds a source first.');
    }
    const configured = events.sources();
    if (!configured.includes(input.cadence.source)) {
      throw new Error(
        `No event source "${input.cadence.source}" is configured on this daemon. `
        + (configured.length > 0 ? `Configured: ${configured.join(', ')}.` : 'None is.'),
      );
    }
    if (input.destination) {
      await validateDestination(input.agentId, input.destination);
    }
    const record: ScheduleRecord = {
      id: randomUUID(),
      agentId: input.agentId,
      cadence: input.cadence,
      prompt: input.prompt,
      ...(input.destination ? { destination: input.destination } : {}),
      createdAt: clock().toISOString(),
      ...(input.createdBy ? { createdBy: input.createdBy } : {}),
      ...(input.trust ? { trust: input.trust } : {}),
      ...(input.approvedBy ? { approvedBy: input.approvedBy } : {}),
    };
    insertForRosterAgent(record);
    log(`event trigger ${record.id} created for ${record.agentId} on source ${input.cadence.source}${record.destination ? `, reports to ${canonicalDestination(record.destination)}` : ''}`);
    return record;
  };

  const handle: SchedulerHandle = {
    async create(input) {
      if (!hasAgent(input.agentId)) {
        throw new Error(`Agent not found: ${input.agentId}`);
      }
      if (input.cadence.kind === 'event') {
        return createTrigger(input);
      }
      enforceFloor(input);
      const now = new Date();
      const next = nextFireAfter(input.cadence, now);
      if (!next) {
        throw new Error('This schedule would never fire — check the cadence.');
      }
      if (!isSchedulableSlot(next)) {
        throw new Error(`${describeCadence(input.cadence)} is too far out to schedule: its first firing would come after the year 9999.`);
      }
      if (input.destination) {
        // Refused NOW, while a person is present to hear why — never
        // accepted and then silently unable to report at 6am.
        await validateDestination(input.agentId, input.destination);
      }
      const record: ScheduleRecord = {
        id: randomUUID(),
        agentId: input.agentId,
        cadence: input.cadence,
        prompt: input.prompt,
        ...(input.destination ? { destination: input.destination } : {}),
        createdAt: now.toISOString(),
        ...(input.createdBy ? { createdBy: input.createdBy } : {}),
        ...(input.trust ? { trust: input.trust } : {}),
        ...(input.approvedBy ? { approvedBy: input.approvedBy } : {}),
        nextFireAt: next.toISOString(),
      };
      insertForRosterAgent(record);
      log(`schedule ${record.id} created for ${record.agentId} — first firing ${record.nextFireAt}${record.destination ? `, reports to ${canonicalDestination(record.destination)}` : ''}`);
      return record;
    },
    async list(agentId) {
      return store.list(agentId);
    },
    async cancel(agentId, scheduleId) {
      const record = store.get(scheduleId);
      if (!record || record.agentId !== agentId) {
        // Ownership before existence: an agent probing ids learns nothing
        // about other agents' schedules.
        return false;
      }
      const deleted = store.delete(scheduleId);
      if (deleted) {
        log(`schedule ${scheduleId} cancelled by ${agentId}`);
        expireTriggerFirings(scheduleId);
      }
      return deleted;
    },
    async extend(agentId, scheduleId, cadence) {
      // From the read to the write with no await between, so no tick in
      // this process claims the row in the gap. The write is conditional on
      // the slot read, and the new slot is never one that was already due,
      // so a tick that read the row while it was due finds that slot gone
      // and fires nothing, instead of writing the old cadence back with its
      // claim.
      const current = store.get(scheduleId);
      if (!current || current.agentId !== agentId) {
        // Ownership before existence, as for cancel.
        return undefined;
      }
      const next = planScheduleExtension(current, cadence, clock());
      const slowed: ScheduleRecord = {
        ...current,
        cadence,
        approvedCadence: current.approvedCadence ?? current.cadence,
        nextFireAt: next.toISOString(),
      };
      if (!store.claimSlot(slowed, current.nextFireAt ?? '')) {
        throw new Error(`Schedule ${scheduleId} fired or was cancelled while it was being slowed. schedule.list shows it as it is now; try again.`);
      }
      log(`schedule ${scheduleId} slowed by ${agentId}: ${describeCadence(current.cadence)} -> ${describeCadence(cadence)}, next firing ${slowed.nextFireAt}`);
      if (slowed.destination !== undefined && options.notify) {
        try {
          await options.notify(agentId, slowed.destination, renderSlowedNotice(current, slowed));
        } catch (error) {
          warn(`schedule ${scheduleId}: slowed, but its note to ${canonicalDestination(slowed.destination)} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return slowed;
    },
  };

  /**
   * The first slot strictly after `now`, skipping every window that passed
   * while the daemon was down — in closed form, so downtime never costs a
   * loop. For an interval this stays phase-aligned to the original slot
   * (the cadence keeps its offset); for a cron it is the next matching time
   * after now, which one bounded search already finds. A one-shot never
   * reaches here — a passed `at` has no following occurrence to skip.
   */
  const skipToFuture = (
    cadence: ScheduleRecord['cadence'],
    slotDate: Date,
    now: Date,
  ): Date | undefined => {
    if (cadence.kind === 'every') {
      const elapsed = now.getTime() - slotDate.getTime();
      const jumps = Math.floor(elapsed / cadence.intervalMs) + 1;
      return new Date(slotDate.getTime() + jumps * cadence.intervalMs);
    }
    return nextFireAfter(cadence, now);
  };

  /** `record` with its slot replaced — or removed, for a spent one-shot. */
  const withNextFire = (
    record: ScheduleRecord,
    next: Date | undefined,
    extra: Partial<ScheduleRecord> = {},
  ): ScheduleRecord => {
    const { nextFireAt: _spent, ...rest } = record;
    return { ...rest, ...extra, ...(next ? { nextFireAt: next.toISOString() } : {}) };
  };

  /**
   * A readiness check that failed after an await inside a scan.
   * Carries the reason out to `tick`, which treats it like the check at the
   * top of the tick: the scheduler stops, and at start the failure is
   * `start()`'s rejection.
   */
  class NotReady extends Error {
    readonly scheduleId: string;
    readonly reason: unknown;

    constructor(scheduleId: string, reason: unknown) {
      super(reason instanceof Error ? reason.message : String(reason));
      this.scheduleId = scheduleId;
      this.reason = reason;
    }
  }

  const stillReady = async (scheduleId: string): Promise<void> => {
    if (!options.ready) {
      return;
    }
    try {
      await options.ready();
    } catch (error) {
      stopped = true;
      throw new NotReady(scheduleId, error);
    }
  };

  /**
   * What the firing about to be claimed carries from the one in
   * `lastSessionId`: `'defer'` while that run is still going (a
   * schedule never claims past a run whose outcome it hasn't read, or that
   * run's summary is lost and the streak breaks), otherwise the new streak
   * and the stopped run to resume from, if any. Undefined when the daemon
   * gave no `previousRun`: the claim then leaves both fields as they are.
   */
  const planResume = async (
    record: ScheduleRecord,
    last: string,
    slot: string,
  ): Promise<ResumePlan | 'defer' | undefined> => {
    const deferKey = `${record.id}:${slot}:previous`;
    const holdBack = (): 'defer' => {
      if (!deferralsWarned.has(deferKey)) {
        deferralsWarned.add(deferKey);
        warn(`schedule ${record.id}: its previous run ${last} is still going; deferring this firing (slot ${slot})`);
      }
      return 'defer';
    };
    // Started by this daemon and not settled: its session may not exist yet.
    if (activeFirings.has(last)) {
      return holdBack();
    }
    const read = options.previousRun;
    if (!read) {
      return undefined;
    }
    const streak = record.stoppedEarlyStreak ?? 0;
    const readRun = async (sessionId: string): Promise<PreviousRun | undefined | 'unreadable'> => {
      try {
        return await read(sessionId);
      } catch (error) {
        warn(`schedule ${record.id}: could not read its previous run ${sessionId} (${error instanceof Error ? error.message : String(error)}); firing without it`);
        return 'unreadable';
      }
    };
    const previous = await readRun(last);
    if (previous === 'unreadable') {
      // No outcome to count: the streak stays, and there's no block.
      return { streak };
    }
    if (previous !== undefined) {
      if (previous.status === 'running' || previous.status === 'pending_approval') {
        return holdBack();
      }
      deferralsWarned.delete(deferKey);
      return previous.stoppedEarly !== undefined
        ? { streak: streak + 1, from: { sessionId: last, run: previous as StoppedRun } }
        : { streak: 0 };
    }
    deferralsWarned.delete(deferKey);
    const fallback = record.resumeFrom;
    if (fallback !== undefined && fallback.firing === last) {
      // That firing was claimed and never started: the daemon died before
      // its session existed, or refused it on the way down. It has no
      // outcome, so the streak stays, and it carried a checkpoint, which
      // this firing carries instead.
      const from = await readRun(fallback.from);
      if (from === 'unreadable') {
        return { streak };
      }
      if (from?.stoppedEarly !== undefined) {
        return { streak, from: { sessionId: fallback.from, run: from as StoppedRun } };
      }
      log(`schedule ${record.id}: previous run ${last} never started, and the run it resumed from (${fallback.from}) is gone; starting fresh`);
      return { streak: 0 };
    }
    // Removed after it ran, a home restored without it, or a fallback left
    // for another firing (an older build moved `lastSessionId` without it).
    // Replaying an older checkpoint here could redo finished work.
    log(`schedule ${record.id}: previous run ${last} not found; starting fresh`);
    return { streak: 0 };
  };

  /**
   * A resumed firing whose session exists no longer needs its fallback: the
   * next claim reads that session. Only while the row still names this
   * firing, through the slot claim's own conditional write, so a later
   * claim's fallback is never the one removed. Best effort: one left
   * behind is used only while `lastSessionId` names no session.
   */
  const dropFallback = async (scheduleId: string, sessionId: string): Promise<void> => {
    try {
      if ((await sessionStatus(sessionId)) === undefined) {
        return;
      }
      const current = store.get(scheduleId);
      if (current?.resumeFrom?.firing !== sessionId) {
        return;
      }
      const { resumeFrom: _done, ...rest } = current;
      store.claimSlot(rest, current.nextFireAt ?? '');
    } catch (error) {
      warn(`schedule ${scheduleId}: could not clear the resume fallback for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  /**
   * Fire one due schedule: consume the slot durably, then dispatch.
   *
   * The catch-up rule is inline rather than a separate restart path,
   * because a restart is just a tick that sees an old slot: a slot whose
   * *following* occurrence has also passed is a window gone entirely —
   * advance past it with a log line, never replay. Anything else fires,
   * which on time is the normal case and late is the single catch-up.
   */
  const fireOrSkip = async (record: ScheduleRecord, now: Date): Promise<void> => {
    const slot = record.nextFireAt;
    if (!slot) {
      return;
    }
    const slotDate = new Date(slot);
    const following = nextFireAfter(record.cadence, slotDate);

    if (following && following.getTime() <= now.getTime()) {
      // Window passed entirely. Jump straight to the first slot after now —
      // in closed form, never by stepping one interval at a time. A daemon
      // down for a year against an `every 1m` schedule would otherwise spin
      // ~525k iterations here, synchronously inside the awaited start(),
      // stalling the whole boot. (A concurrent cancel makes the claim
      // no-op, which is fine: skipped and gone both mean "not replayed".)
      const next = skipToFuture(record.cadence, slotDate, now);
      // Two ways here, and the line says which. A slot this daemon deferred
      // under the per-agent cap has been due every tick since; its window
      // closing is the running turn outlasting the cadence, not downtime —
      // and the line that blamed downtime for it sent an operator to look
      // for a restart that never happened.
      const deferralKey = `${record.id}:${slot}`;
      const skippingTo = next ? next.toISOString() : 'never';
      log(deferralsWarned.has(`${deferralKey}:previous`)
        ? `schedule ${record.id}: the firing deferred while its previous run was still going (slot ${slot}) outlasted its window; skipping to ${skippingTo}`
        : deferralsWarned.has(deferralKey)
          ? `schedule ${record.id}: the firing deferred by the per-agent cap (slot ${slot}) outlasted its window; skipping to ${skippingTo}`
          : `schedule ${record.id}: missed firing(s) while the daemon was down; skipping to ${skippingTo}`);
      store.claimSlot(withNextFire(record, next), slot);
      deferralsWarned.delete(deferralKey);
      deferralsWarned.delete(`${deferralKey}:previous`);
      return;
    }

    if (options.paused?.() === true) {
      const pausedKey = `${record.id}:${slot}:paused`;
      if (following) {
        log(`schedule ${record.id}: intake is paused; skipping the firing at ${slot} to ${following.toISOString()}`);
        store.claimSlot(withNextFire(record, following), slot);
        deferralsWarned.delete(pausedKey);
        return;
      }
      if (!deferralsWarned.has(pausedKey)) {
        deferralsWarned.add(pausedKey);
        log(`schedule ${record.id}: intake is paused; this one-time firing (slot ${slot}) waits until it resumes`);
      }
      return;
    }
    deferralsWarned.delete(`${record.id}:${slot}:paused`);

    const running = runningPerAgent.get(record.agentId) ?? 0;
    if (running >= capFor(record.agentId)) {
      // Deferred, not dropped: the slot stays due and the next tick
      // retries. Warned once per deferred slot, not once per tick — a
      // firing that outlasts its cadence would otherwise repeat the same
      // line every tickMs (~1/s) into a log CLAUDE.md keeps as a minimal
      // trace. The entry clears when the slot finally fires or is skipped.
      const deferralKey = `${record.id}:${slot}`;
      if (!deferralsWarned.has(deferralKey)) {
        deferralsWarned.add(deferralKey);
        warn(`schedule ${record.id}: ${record.agentId} already has ${running} scheduled turn(s) running; deferring this firing (slot ${slot})`);
      }
      return;
    }
    deferralsWarned.delete(`${record.id}:${slot}`);

    // What this firing carries from the one before it. Read here,
    // at the claim, so a daemon killed after a wrap-up still leaves the
    // stopped session for this read; it's the one copy of the checkpoint.
    let plan: ResumePlan | undefined;
    if (record.cadence.kind !== 'at' && record.lastSessionId !== undefined) {
      const planned = await planResume(record, record.lastSessionId, slot);
      if (planned === 'defer') {
        return;
      }
      if (planned !== undefined) {
        // An await sat between the readiness check and the claim below,
        // which writes into the schedules table: check both again.
        if (stopped) {
          return;
        }
        await stillReady(record.id);
        plan = planned;
      }
    }

    const firedAt = now.toISOString();
    const sessionId = `${SCHEDULE_SESSION_ID_PREFIX}${record.id}:${slot}`;
    // Advance from the scheduled slot, not from now: `following` is the
    // occurrence after this one, and the branch above proved it is still in
    // the future (a passed-entirely window was skipped there). Computing it
    // from `now` instead would push every future firing later by whatever
    // scheduler or event-loop delay this one suffered, permanently drifting
    // an `every 1h` cadence by the lateness of its first slightly-late tick.
    const next = following;
    // The slot is spent BEFORE the dispatch — the double-run guarantee —
    // and spent ATOMICALLY against the slot this tick read: a schedule
    // cancelled between the due scan and here is gone, and its prompt
    // must not run on a grant that was just revoked.
    let claimed = withNextFire(record, next, { lastFiredAt: firedAt, lastSessionId: sessionId });
    if (plan !== undefined) {
      // The streak and the fallback are written in the same claim as the
      // slot, so a crash can't leave one without the other.
      const { stoppedEarlyStreak: _streak, resumeFrom: _resumeFrom, ...rest } = claimed;
      claimed = {
        ...rest,
        ...(plan.streak > 0 ? { stoppedEarlyStreak: plan.streak } : {}),
        ...(plan.from !== undefined ? { resumeFrom: { firing: sessionId, from: plan.from.sessionId } } : {}),
      };
    }
    if (!store.claimSlot(claimed, slot)) {
      log(`schedule ${record.id}: slot ${slot} was cancelled or already claimed; not firing`);
      return;
    }

    const resumeFrom = plan?.from;
    // Re-read: a firing of this agent's may have settled during the await above.
    runningPerAgent.set(record.agentId, (runningPerAgent.get(record.agentId) ?? 0) + 1);
    activeFirings.add(sessionId);
    const firing = dispatch({
      sessionId,
      agentId: record.agentId,
      userMessage: [
        record.prompt,
        renderLateNote(slot, now),
        resumeFrom === undefined
          ? undefined
          : renderResumeBlock(resumeFrom.run.stoppedEarly, resumeFrom.run.reply, plan!.streak, record.destination !== undefined),
      ].filter((part): part is string => part !== undefined).join('\n\n'),
      metadata: {
        [SCHEDULED_TURN_METADATA_KEY]: true,
        [SCHEDULE_ID_METADATA_KEY]: record.id,
        // The firing's "sender" is the session that wrote the prompt, at
        // the label it had then; a schedule set before labels existed is
        // `unknown`, like every other record from before. A resumed firing
        // also carries the stopped run's own words, so it's sent at the
        // lower of the two, the rule `agent.delegate` uses for a child: a
        // run that read a web page can't launder that page's text into a
        // turn at the schedule's label.
        [SENDER_TRUST_METADATA_KEY]: resumeFrom === undefined
          ? record.trust ?? 'unknown'
          : leastTrusted(record.trust ?? 'unknown', resumeFrom.run.trust),
      },
    }).then(
      async () => {
        log(`schedule ${record.id} fired — session ${sessionId} completed`);
        await reportRecovery(record);
        await reportUndelivered(record, sessionId);
      },
      async (error: unknown) => {
        warn(`schedule ${record.id} firing failed: ${error instanceof Error ? error.message : String(error)}`);
        if (isOutage(error)) {
          await reportFailure(record, error);
        }
      },
    ).then(async () => {
      if (resumeFrom !== undefined) {
        await dropFallback(record.id, sessionId);
      }
    }).finally(async () => {
      activeFirings.delete(sessionId);
      const count = (runningPerAgent.get(record.agentId) ?? 1) - 1;
      if (count > 0) {
        runningPerAgent.set(record.agentId, count);
      } else {
        runningPerAgent.delete(record.agentId);
      }
      // A spent one-shot's row outlives its firing only as the approval's
      // scope; once the turn is over, retire it. A firing a stop left
      // parked on a person is not over: the next start asks again, so the
      // row stays, as the start sweep keeps it.
      if (record.cadence.kind === 'at') {
        const status = await sessionStatus(sessionId).catch(() => undefined);
        if (status !== 'pending_approval') {
          store.delete(record.id);
        }
      }
    });

    inflight.add(firing);
    void firing.finally(() => inflight.delete(firing));
  };

  // ---- event triggers -----------------------------------------------------

  let started = false;
  /** When the event tables were last pruned; unset until the first pass after start. */
  let eventsPrunedAt: number | undefined;
  /** Batches this process dispatched and has not seen settle. Empty after a restart, which is what makes a claimed batch recoverable. */
  const inflightBatches = new Set<string>();
  const runningEventsPerAgent = new Map<string, number>();
  /** Groups whose deferral under the per-agent slot was already logged. */
  const eventDeferralsWarned = new Set<string>();

  /** A trigger's waiting firings never go out once it is cancelled. */
  const expireTriggerFirings = (triggerId: string): void => {
    if (!events) {
      return;
    }
    const ids = events.store.open()
      .filter((row) => row.triggerId === triggerId && !(row.batchKey !== undefined && inflightBatches.has(row.batchKey)))
      .map((row) => row.id);
    if (ids.length > 0) {
      events.store.retire(ids, 'expired', 'Its trigger was cancelled.', clock().toISOString());
    }
  };

  const fireEventBatch = (record: ScheduleRecord, rows: EventFiringRow[], batchKey: string): void => {
    const sessionId = rows[0]!.sessionId;
    const ids = rows.map((row) => row.id);
    inflightBatches.add(batchKey);
    runningEventsPerAgent.set(record.agentId, (runningEventsPerAgent.get(record.agentId) ?? 0) + 1);
    activeFirings.add(sessionId);
    const firing = dispatch({
      sessionId,
      agentId: record.agentId,
      // The trigger's prompt, then each event in the order it arrived.
      userMessage: [record.prompt, ...rows.map((row) => row.block ?? '')].join('\n\n'),
      idempotencyKey: batchKey,
      metadata: {
        [SCHEDULED_TURN_METADATA_KEY]: true,
        [SCHEDULE_ID_METADATA_KEY]: record.id,
        // The event text came from outside: a valid signature proves who
        // delivered it, not who wrote it (anyone can comment on a PR). So
        // the turn runs at `external`, under the gate that applies after
        // reading a web page, whatever the trigger's creator was trusted at.
        [SENDER_TRUST_METADATA_KEY]: 'external',
      },
    }).then(
      async () => {
        events?.store.finish(ids, { status: 'fired' }, clock().toISOString());
        log(`event trigger ${record.id} fired — session ${sessionId} completed (${ids.length} event${ids.length === 1 ? '' : 's'})`);
        await reportRecovery(record);
        await reportUndelivered(record, sessionId, batchKey);
      },
      async (error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error);
        // Refused by a daemon on its way down, or cut short by its stop and
        // left for the next start: the batch stays claimed, and the next
        // start sends it again under its key, which continues that turn
        // (or runs it, if it never started) rather than losing the events.
        // Matched by name, as a channel matches it. Only once this
        // scheduler has stopped, which the gateway does before it refuses
        // or aborts anything: a batch left claimed while ticks still ran
        // would go straight out again.
        if (stopped && error instanceof Error && error.name === 'GatewayStoppingError') {
          log(`event trigger ${record.id}: ${reason} The batch stays claimed for the next start.`);
          return;
        }
        events?.store.finish(ids, { status: 'failed', reason }, clock().toISOString());
        warn(`event trigger ${record.id} firing failed: ${reason}`);
        if (isOutage(error)) {
          await reportFailure(record, error);
        }
      },
    ).finally(() => {
      activeFirings.delete(sessionId);
      inflightBatches.delete(batchKey);
      const count = (runningEventsPerAgent.get(record.agentId) ?? 1) - 1;
      if (count > 0) {
        runningEventsPerAgent.set(record.agentId, count);
      } else {
        runningEventsPerAgent.delete(record.agentId);
      }
    });
    inflight.add(firing);
    void firing.finally(() => inflight.delete(firing));
  };

  /**
   * The hold-or-fire step, for every waiting event firing: a fresh match, a
   * hold whose window opened, and at startup whatever a crash left. One
   * path, so a recovered firing still waits out quiet hours and counts
   * against its trigger's hour like any other.
   */
  const processEvents = (now: Date): void => {
    // Not before start(): a held daemon's scheduler never starts, and its
    // waiting firings must not go out through a delivery's kick either.
    // Read once: the closures below would not see a narrowed `let`.
    const current = events;
    if (!current || stopped || !started) {
      return;
    }
    const nowIso = now.toISOString();
    // The 7-day window and the row cap hold only if something enforces
    // them, and this is the loop that runs for the daemon's whole life: at
    // the start-up pass, then hourly. Kept off the hold-or-fire path's
    // failure: a prune that can't get the lock waits for the next hour.
    if (eventsPrunedAt === undefined || now.getTime() - eventsPrunedAt >= EVENT_PRUNE_INTERVAL_MS) {
      eventsPrunedAt = now.getTime();
      try {
        current.store.prune(nowIso);
      } catch (error) {
        warn(`events: could not prune old deliveries: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const triggers = new Map<string, ScheduleRecord | undefined>();
    const triggerFor = (id: string): ScheduleRecord | undefined => {
      if (!triggers.has(id)) {
        const record = store.get(id);
        triggers.set(id, record?.cadence.kind === 'event' ? record : undefined);
      }
      return triggers.get(id);
    };

    // A claimed batch stays itself; free firings group by trigger and key.
    // Map order is first appearance in `open()`, oldest first.
    const groups = new Map<string, EventFiringRow[]>();
    for (const row of current.store.open()) {
      if (row.batchKey !== undefined && inflightBatches.has(row.batchKey)) {
        continue;
      }
      const trigger = triggerFor(row.triggerId);
      if (!trigger || trigger.agentId !== row.agentId) {
        current.store.retire([row.id], 'expired', 'Its trigger was cancelled.', nowIso);
        continue;
      }
      // Holds expire; a claim does not. A batch claimed before a crash may
      // already have reached the gateway, and its key either continues that
      // turn or sends an event that never went out, however long the
      // daemon was down.
      if (row.status !== 'firing' && now.getTime() - Date.parse(row.createdAt) > EVENT_HOLD_MAX_MS) {
        current.store.retire([row.id], 'expired', 'Held for more than 24 hours.', nowIso);
        continue;
      }
      const key = row.batchKey !== undefined ? `batch\n${row.batchKey}` : `key\n${row.triggerId}\n${row.coalescingKey}`;
      const group = groups.get(key) ?? [];
      group.push(row);
      groups.set(key, group);
    }

    const holdAs = (rows: EventFiringRow[], status: 'held' | 'rate_limited'): void => {
      const ids = rows.filter((row) => row.status !== status).map((row) => row.id);
      if (ids.length > 0) {
        current.store.hold(ids, status, nowIso);
      }
    };

    for (const [groupKey, all] of groups) {
      const trigger = triggerFor(all[0]!.triggerId)!;
      if (trigger.cadence.kind !== 'event') {
        continue;
      }
      let rows = all;
      const batched = rows[0]!.batchKey !== undefined;
      if (!batched && rows.length > EVENT_HELD_PER_KEY) {
        const dropped = rows.slice(0, rows.length - EVENT_HELD_PER_KEY);
        current.store.retire(dropped.map((row) => row.id), 'superseded', `Over ${EVENT_HELD_PER_KEY} waiting for one subject; newer ones were kept.`, nowIso);
        rows = rows.slice(-EVENT_HELD_PER_KEY);
      }
      const { quietHours } = trigger.cadence;
      if (options.paused?.() === true || (quietHours !== undefined && isWithinQuietHours(quietHours, now))) {
        holdAs(rows, 'held');
        continue;
      }
      const running = runningEventsPerAgent.get(trigger.agentId) ?? 0;
      if (running >= maxEventsPerAgent) {
        if (!eventDeferralsWarned.has(groupKey)) {
          eventDeferralsWarned.add(groupKey);
          log(`event trigger ${trigger.id}: ${trigger.agentId} already has ${running} event firing(s) running; this one waits`);
        }
        continue;
      }
      eventDeferralsWarned.delete(groupKey);
      const maxPerHour = trigger.cadence.maxPerHour ?? DEFAULT_EVENT_MAX_PER_HOUR;
      const hourAgo = new Date(now.getTime() - 3_600_000).toISOString();
      if (current.store.turnsStartedSince(trigger.id, hourAgo, rows[0]!.batchKey) >= maxPerHour) {
        if (!batched && rows.length > 1) {
          current.store.retire(rows.slice(0, -1).map((row) => row.id), 'superseded', 'A newer event for the same subject replaced it while over the hourly limit.', nowIso);
          rows = rows.slice(-1);
        }
        holdAs(rows, 'rate_limited');
        continue;
      }
      const batchKey = rows[0]!.batchKey ?? rows[rows.length - 1]!.dispatchKey;
      if (!current.store.claim(rows.map((row) => row.id), batchKey, nowIso, { triggerId: trigger.id })) {
        continue;
      }
      // When it last went out, on the trigger's own row, so `schedule.list`,
      // `stratus schedules` and the control API show it the way they show a
      // timed schedule's. The same conditional write a slot claim makes; an
      // event trigger's slot is always empty, so it only requires the row.
      // A cancel landing after the claim above makes this a no-op, and the
      // claimed batch still goes, as a claimed slot does. An audit field, so
      // a write that fails is warned and never keeps a claimed batch back.
      try {
        store.claimSlot(withNextFire(trigger, undefined, { lastFiredAt: nowIso, lastSessionId: rows[0]!.sessionId }), '');
      } catch (error) {
        warn(`event trigger ${trigger.id}: could not record its last firing: ${error instanceof Error ? error.message : String(error)}`);
      }
      fireEventBatch(trigger, rows, batchKey);
    }
  };

  /**
   * `propagateReadiness` is the startup tick's: a readiness failure there
   * has a caller to reach — `start()`, whose rejection is the gateway's
   * refusal to serve — where the timer-driven ticks have only the log.
   */
  const tick = async (propagateReadiness = false): Promise<void> => {
    if (stopped) {
      return;
    }
    if (options.ready) {
      try {
        await options.ready();
      } catch (error) {
        stopped = true;
        if (propagateReadiness) {
          throw error;
        }
        warn(`scheduler stopped before claiming any firing: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
    }
    try {
      const now = clock();
      for (const record of store.due(now.toISOString())) {
        if (stopped) {
          break;
        }
        await fireOrSkip(record, now);
      }
      processEvents(now);
    } catch (error) {
      if (error instanceof NotReady) {
        if (propagateReadiness) {
          throw error.reason;
        }
        warn(`scheduler stopped before claiming schedule ${error.scheduleId}'s firing: ${error.message}`);
        return;
      }
      warn(`scheduler tick failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!stopped) {
      // Deliberately NOT unref'd, for the approval timer's reason: a
      // stored schedule is real outstanding work — the daemon owes its
      // next firing — and this timer is the only thing that will ever
      // start it. Shutdown belongs to stop(), which clears it.
      timer = setTimeout(() => {
        void tick();
      }, tickMs);
    }
  };

  return {
    handle,
    eventTriggers(sourceId) {
      return store.list()
        .filter((record) => record.cadence.kind === 'event' && record.cadence.source === sourceId)
        .map((record) => ({
          triggerId: record.id,
          agentId: record.agentId,
          source: sourceId,
          filter: (record.cadence as Extract<ScheduleRecord['cadence'], { kind: 'event' }>).filter,
        }));
    },
    attachEvents(attached) {
      if (events) {
        throw new Error('This scheduler already takes events; its sources are read live, so add a source there instead.');
      }
      events = attached;
      maxEventsPerAgent = attached.maxConcurrentPerAgent ?? 1;
    },
    kickEvents() {
      try {
        processEvents(clock());
      } catch (error) {
        warn(`event triggers: processing failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    isPreauthorized(session, destination) {
      // A live firing of this scheduler's, first: session metadata is
      // written by whoever dispatches, so on its own it proves nothing —
      // see `activeFirings`. The row checks then bind the grant to the
      // schedule the human approved, re-read per call so a cancel revokes
      // mid-turn.
      if (!activeFirings.has(session.id)) {
        return false;
      }
      const scheduleId = session.metadata?.[SCHEDULE_ID_METADATA_KEY];
      if (typeof scheduleId !== 'string') {
        return false;
      }
      const record = store.get(scheduleId);
      return record !== undefined
        && record.agentId === session.agent.id
        && record.destination !== undefined
        && canonicalDestination(record.destination) === destination;
    },
    reportThreadFor(session, destination) {
      if (!activeFirings.has(session.id)) {
        return undefined;
      }
      const scheduleId = session.metadata?.[SCHEDULE_ID_METADATA_KEY];
      if (typeof scheduleId !== 'string') {
        return undefined;
      }
      const record = store.get(scheduleId);
      if (record === undefined || record.agentId !== session.agent.id || record.destination === undefined) {
        return undefined;
      }
      return canonicalDestination(record.destination) === canonicalDestination(destination)
        ? record.destination.thread
        : undefined;
    },
    firingPromptFor(session) {
      const scheduleId = session.metadata?.[SCHEDULE_ID_METADATA_KEY];
      if (typeof scheduleId !== 'string') {
        return undefined;
      }
      // A live firing, or one a restart resumed while it was parked on an
      // approval, which this process never put in its live set. Either way
      // its session id is under this schedule's id in the namespace only
      // the scheduler dispatches into, so metadata alone never names a
      // prompt, and a resumed firing is never judged against its message.
      if (!activeFirings.has(session.id) && !session.id.startsWith(`${SCHEDULE_SESSION_ID_PREFIX}${scheduleId}:`)) {
        return undefined;
      }
      const record = store.get(scheduleId);
      if (record === undefined || record.agentId !== session.agent.id) {
        return undefined;
      }
      return {
        kind: record.cadence.kind === 'event' ? 'trigger' : 'schedule',
        prompt: record.prompt,
        trust: record.trust ?? 'unknown',
        ...(record.approvedBy !== undefined ? { approvedBy: record.approvedBy } : {}),
      };
    },
    approvalDestinationFor(session) {
      if (!activeFirings.has(session.id)) {
        return undefined;
      }
      const scheduleId = session.metadata?.[SCHEDULE_ID_METADATA_KEY];
      if (typeof scheduleId !== 'string') {
        return undefined;
      }
      const record = store.get(scheduleId);
      if (record === undefined || record.agentId !== session.agent.id || record.destination === undefined) {
        return undefined;
      }
      const { channel, to, thread } = record.destination;
      return { channel, to, ...(thread !== undefined ? { thread } : {}) };
    },
    list() {
      return store.list();
    },
    cancel(scheduleId) {
      const deleted = store.delete(scheduleId);
      if (deleted) {
        log(`schedule ${scheduleId} cancelled`);
        expireTriggerFirings(scheduleId);
      }
      return deleted;
    },
    async start() {
      // Propagated, not swallowed, at start: the sweep below deletes rows,
      // and a daemon whose home a newer build has stamped must not start
      // serving at all — the tick's swallow-and-stop is for a stamp that
      // advances under a scheduler already running.
      if (options.ready) {
        await options.ready();
      }
      // Spent one-shots first: a row with no next slot is only the
      // approval scope of a firing that may still be parked on a human.
      // Turn over — or turn gone — means the row's work is done.
      for (const record of store.list()) {
        if (record.nextFireAt || record.cadence.kind !== 'at') {
          continue;
        }
        const status = record.lastSessionId ? await sessionStatus(record.lastSessionId) : undefined;
        if (status === 'pending_approval') {
          continue;
        }
        // Once more after the status lookup awaited: the stamp can advance
        // while it does, and this delete is a write into the schedules
        // table — a newer build's row, gone before anything noticed.
        if (options.ready) {
          await options.ready();
        }
        store.delete(record.id);
        log(`schedule ${record.id}: one-shot already fired; removing`);
      }
      // The first tick's readiness check propagates too: the stamp can
      // advance between the check above and here, and a `start()` that
      // resolved after noticing would let the gateway's sweeps run.
      started = true;
      await tick(true);
    },
    stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
    async drain() {
      await Promise.allSettled([...inflight]);
    },
    retireSpentOneShot(scheduleId, sessionId) {
      const record = store.get(scheduleId);
      if (!record || record.cadence.kind !== 'at' || record.nextFireAt || record.lastSessionId !== sessionId) {
        return;
      }
      store.delete(record.id);
      log(`schedule ${record.id}: one-shot's recovered firing finished; removing`);
    },
  };
};
