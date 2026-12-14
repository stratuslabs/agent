import { stat } from 'node:fs/promises';

import { canonicalDestination, describeCadence, describeSchedule, type ScheduleRecord } from '@stratusagent/agents';
import { escapeControlCharacters } from '@stratusagent/core';
import { fleetDbPath, legacySessionDbPath, stratusHomePath } from '@stratusagent/state';
import type { CliStreams, CliEnvironment } from '../environment.ts';
import { writeLine } from '../io.ts';
import type { ParsedSchedulesCommand } from '../parse.ts';

/**
 * Every schedule this home has, from every database it keeps them in.
 *
 * Both, for as long as the per-agent move is pending, and merged rather
 * than chosen between. Resolving to one file first — "where are the rows
 * right now" — reads as tidier and loses an audit: `stratus schedules` can
 * see rows in the legacy database, the exclusive migration can rename it in
 * the moment before the store opens, and SQLite creates an empty one at the
 * old name. The command then reports a fleet with nothing scheduled while
 * every row sits safely in `fleet.db`, which is the worst answer this
 * surface can give — an operator reads it as "nothing will fire".
 *
 * **The legacy database is read first**, and reading both is not by itself
 * enough to make that safe. The migration copies the rows and *then*
 * renames the source, so fleet-first leaves the same empty answer one step
 * along: the fleet read finds nothing because the copy has not run, the
 * copy and the rename happen, and the legacy read then finds no file — or
 * the empty husk SQLite creates at the old name. Legacy-first cannot land
 * there. Either the legacy read precedes the rename and sees the rows, or
 * it follows the copy, in which case the fleet read after it has them.
 *
 * Deduped by id because the migration copies with `INSERT OR REPLACE` on
 * that key, so a row caught mid-move is the same row in both places. The
 * fleet copy overwrites the legacy one, so what survives the merge is the
 * row the fleet will actually fire.
 */
const listEverywhere = async (env: CliEnvironment): Promise<ScheduleRecord[]> => {
  const { SqliteScheduleStore } = await import('@stratusagent/gateway');
  const byId = new Map<string, ScheduleRecord>();
  for (const dbPath of [legacySessionDbPath(env), fleetDbPath(env)]) {
    if (!(await pathExists(dbPath))) {
      continue;
    }
    // `fleet.db` is a name Stratus derived and is refused behind a link;
    // the legacy database may be one an operator relocated, and is not.
    const store = new SqliteScheduleStore(
      dbPath,
      dbPath === fleetDbPath(env) ? { stateHome: stratusHomePath(env) } : {},
    );
    try {
      for (const record of store.list()) {
        // Unconditional, so the fleet row read second replaces the legacy
        // copy of the same id rather than losing to it.
        byId.set(record.id, record);
      }
    } finally {
      store.close();
    }
  }
  return [...byId.values()];
};

/**
 * Cancel a schedule out of every database this home has one in.
 *
 * Two of them exist for as long as the per-agent move is pending, and a row
 * that survives in either is a schedule that fires after the operator was
 * told it was cancelled — carrying the standing destination grant the
 * cancel was supposed to revoke with it, which is the failure this surface
 * exists to prevent.
 *
 * **The legacy database goes first**, and the order is the point. The
 * migration copies the rows out of it under an IMMEDIATE transaction, so a
 * delete there either lands before the copy — leaving nothing to copy — or
 * waits out the copy's brief lock and runs after it, in which case the row
 * is now in `fleet.db` and the second delete below removes it. Deleting the
 * fleet row first would invert that and let a copy still in flight put the
 * row back behind us.
 *
 * Returns the record as the first database holding it described it, or
 * undefined when nothing did.
 */
const cancelEverywhere = async (env: CliEnvironment, id: string): Promise<ScheduleRecord | undefined> => {
  const { SqliteScheduleStore } = await import('@stratusagent/gateway');
  let cancelled: ScheduleRecord | undefined;
  for (const dbPath of [legacySessionDbPath(env), fleetDbPath(env)]) {
    if (!(await pathExists(dbPath))) {
      continue;
    }
    // `fleet.db` is a name Stratus derived and is refused behind a link;
    // the legacy database may be one an operator relocated, and is not.
    const store = new SqliteScheduleStore(
      dbPath,
      dbPath === fleetDbPath(env) ? { stateHome: stratusHomePath(env) } : {},
    );
    try {
      const record = store.get(id);
      if (store.delete(id) && record) {
        cancelled ??= record;
      }
    } finally {
      store.close();
    }
  }
  return cancelled;
};

/**
 * Whether the database is there — and only "no" when it is genuinely not.
 *
 * Anything else propagates, because the alternative is this surface's
 * worst failure mode wearing a confident face: a permission error or a
 * failing disk swallowed here makes `stratus schedules` print "No
 * schedules set" over a fleet that is about to fire, and makes `schedules
 * cancel` report an id that does not exist while the schedule — and the
 * standing destination grant riding on it — stays live. Opening the one
 * database used to surface those; reading two must not lose them.
 */
const pathExists = async (filePath: string): Promise<boolean> => {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
};

// Every stored string below is printed escaped. A prompt, a destination and
// its thread are whatever the agent that set the schedule wrote, so a raw
// newline could print a row for a schedule that doesn't exist and an ANSI
// escape could hide the part of a prompt that fires, on the one surface
// that shows what will. The same rule `stratus sessions` and `stratus
// events` follow. JSON escapes them already.
const safe = escapeControlCharacters;

/**
 * List and cancel what the fleet has scheduled — against the daemon's own
 * database, the way `stratus logs` reads the daemon's own log. WAL makes a
 * second process on the file routine; a running daemon re-reads due rows
 * every tick and the destination grant on every send, so a cancel from
 * here takes effect without asking it anything.
 */
export const runSchedules = async (
  command: ParsedSchedulesCommand,
  streams: CliStreams,
  env: CliEnvironment = {},
): Promise<number> => {
  // Lazy like the serve path: node:sqlite loads only for the command that
  // needs it.
  if (command.action === 'cancel') {
    const id = command.scheduleId ?? '';
    const record = await cancelEverywhere(env, id);
    if (!record) {
      writeLine(streams.stderr, `No schedule with id ${safe(id)}. \`stratus schedules\` lists what exists.`);
      return 1;
    }
    writeLine(streams.stdout, `Cancelled ${safe(id)} (${safe(record.agentId)}, ${safe(describeCadence(record.cadence))}).`);
    if (record.destination) {
      writeLine(streams.stdout, `Its pre-authorized destination ${safe(canonicalDestination(record.destination))} is revoked with it.`);
    }
    return 0;
  }

  const schedules = await listEverywhere(env);
  if (command.format === 'json') {
    writeLine(streams.stdout, JSON.stringify({ schedules: schedules.map(describeSchedule) }, null, 2));
    return 0;
  }
  if (schedules.length === 0) {
    writeLine(streams.stdout, 'No schedules set. An agent sets one with the schedule.every / schedule.at tools.');
    return 0;
  }
  for (const record of schedules) {
    const destination = record.destination
      ? `  →  ${safe(canonicalDestination(record.destination))}${record.destination.thread ? ` (thread ${safe(record.destination.thread)})` : ''}`
      : '';
    // A schedule its agent slowed shows the cadence a person approved too.
    const approved = record.approvedCadence ? ` (approved as ${safe(describeCadence(record.approvedCadence))})` : '';
    writeLine(streams.stdout, `${safe(record.id)}  [${safe(record.agentId)}]  ${safe(describeCadence(record.cadence))}${approved}${destination}`);
    // An event trigger has no slot by design; only a one-shot
    // without one is spent.
    const next = record.cadence.kind === 'event'
      ? `when a ${record.cadence.source} event matches`
      : record.nextFireAt ?? '(spent — awaiting cleanup)';
    writeLine(streams.stdout, `  next: ${safe(next)}${record.lastFiredAt ? `   last: ${safe(record.lastFiredAt)}` : ''}`);
    writeLine(streams.stdout, `  prompt: ${safe(record.prompt)}`);
  }
  return 0;
};
