import { chmodSync, mkdirSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  isStoppedEarlyReason,
  type Session,
  type SessionStatus,
  type SessionStoppedEarly,
  type SessionStore,
} from '@stratusagent/core';
import {
  agentSessionDbIn,
  agentStateDirIn,
  agentsDirIn,
  assertDerivedStatePathSync,
  assertPathSafeAgentId,
  fleetDbIn,
} from '@stratusagent/state';

/**
 * Sessions live one database per agent — `agents/<id>/sessions.db` — with
 * one fleet-wide index saying which agent's store holds a given session id.
 *
 * The sharding is the point (per-agent state): a store is opened on one
 * agent's path, so there is no query that could return another agent's
 * conversations. The index is what the sharding costs. Session ids are
 * caller-chosen and the control API resolves them *without* an agent —
 * `GET /sessions/:id`, a message to an existing session — which was
 * unambiguous only because one shared database's primary key made a
 * duplicate id unrepresentable. The index restores that: it is where an id
 * is claimed, and it is what a lookup with no agent in hand consults.
 *
 * It also carries `status`, `created_at`, and `updated_at`, because the
 * session surface is fleet-wide in more places than the point lookup: the
 * health counts, the roster's per-agent activity, the unfiltered listing,
 * and the restart sweep that resumes parked approvals and fails abandoned
 * turns. Answering those from the index rather than by fanning out over
 * every shard is what keeps a recovery sweep from walking only whichever
 * store happened to be open — an agent whose parked approval never
 * resumes.
 */
const SESSIONS_TABLE = `
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    status TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )
`;

/**
 * The same columns minus the conversation body: the index is a routing
 * table and a set of claimed ids, never a second copy of the transcript.
 * Nothing about a conversation can be read out of the fleet database.
 *
 * `stopped_early` is `Session.stoppedEarly` as JSON — a reason and counts,
 * no content — so `stratus sessions` can say a run stopped early without
 * reading bodies. NULL for every other session.
 */
const SESSION_INDEX_TABLE = `
  CREATE TABLE IF NOT EXISTS session_index (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    stopped_early TEXT
  )
`;

/**
 * A stored `stoppedEarly`, or nothing. Read defensively: the column is a
 * display aid, and a value a hand edit or a future build wrote must not
 * fail a listing.
 */
const parseStoppedEarly = (stored: unknown): SessionStoppedEarly | undefined => {
  if (typeof stored !== 'string') {
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(stored);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const { reason, continuations, at } = value as Record<string, unknown>;
  return isStoppedEarlyReason(reason) && typeof continuations === 'number' && typeof at === 'string'
    ? { reason, continuations, at }
    : undefined;
};

/**
 * One listing row, as `GET /api/v1/sessions` returns it. `title` is the
 * conversation's first line (`sessionTitle`), absent when it has none.
 */
export type SessionListRow = Pick<Session, 'id' | 'status' | 'createdAt' | 'updatedAt' | 'stoppedEarly'> & { agentId: string; title?: string };

/** The longest a conversation's title runs, in characters. */
export const SESSION_TITLE_MAX = 120;

/**
 * What a conversation is called: the first line of the first message said
 * to the agent, whitespace collapsed, cut to `SESSION_TITLE_MAX` with an
 * ellipsis. A message the agent only overheard (a channel it was in) is
 * passed over while one said to it exists; with none, the first one at all.
 * Empty when nobody has said anything.
 *
 * Derived from the transcript, never written by anyone, so it can be
 * recomputed whenever it is missing (a row from before titles were stored,
 * or one an older build saved without them).
 */
export const sessionTitle = (session: Pick<Session, 'messages'>): string => {
  const said = (message: Session['messages'][number]): boolean =>
    message.role === 'user' && typeof message.content === 'string' && message.content.trim().length > 0;
  const first = session.messages.find((message) => said(message) && message.overheard !== true && message.observed !== true)
    ?? session.messages.find(said);
  if (first === undefined) {
    return '';
  }
  const line = (first.content.split('\n').find((part) => part.trim().length > 0) ?? '').trim().replace(/\s+/g, ' ');
  // By code point, so the cut never splits an emoji or a surrogate pair.
  const characters = Array.from(line);
  return characters.length > SESSION_TITLE_MAX
    ? `${characters.slice(0, SESSION_TITLE_MAX - 1).join('').trimEnd()}…`
    : line;
};

/**
 * A title search's view of a text: case folded in every script, so `über`
 * finds `Über`, `ПРИВЕТ` finds `Привет` and `STRASSE` finds `Straße`.
 * Uppercase rather than lowercase because it is the fuller fold: `ß`
 * meets `SS`, and the two lowercase sigmas meet `Σ`. It maps each
 * character on its own, so a title that contains the query still contains
 * it once both are folded. Accents stay: `uber` is not `über`.
 */
const searchFold = (text: string): string => text.toUpperCase();

/**
 * Sessions hold complete conversations (prompts, replies, tool output,
 * provider replay state) — owner-only, like the credentials file. The file
 * chmods cover databases created earlier under a looser umask too;
 * directories the stores create are born 0700.
 *
 * Exported because the layout migration writes the same files from
 * `@stratusagent/state` before any store is open, and a second hand-rolled
 * chmod loop is how one of the two ends up leaving a sidecar readable.
 */
export const tightenSqliteFile = (filePath: string): void => {
  // The database file is tightened FIRST: SQLite derives sidecar
  // permissions from the main file's mode, so everything created later
  // inherits owner-only.
  for (const sensitive of [filePath, `${filePath}-wal`, `${filePath}-shm`, `${filePath}-journal`]) {
    try {
      chmodSync(sensitive, 0o600);
    } catch (error) {
      // A sidecar that does not exist has nothing to tighten; anything
      // else means session data stays readable — refuse to run over it.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  }
};

/**
 * Durable session storage on node:sqlite (unflagged on Node 22.13+). The
 * whole session — messages, status, and metadata, including provider replay
 * state like the Anthropic raw-turn cache — round-trips as one JSON body,
 * so a conversation resumed after a daemon restart replays exactly.
 */
export interface SqliteSessionStoreOptions {
  /**
   * The state home this file sits under, when it is one Stratus derived —
   * `~/.stratus`, or whatever `--state-dir` made the home. Given it, the
   * parent directory is tightened to owner-only even when it already exists
   * (mkdir's mode only applies to what it creates, and an upgrade over a
   * looser install must not stay world-readable) and every component below
   * the home is required to be real, through `assertDerivedStatePath`.
   *
   * Left out for a caller-supplied path: a shared parent like `/tmp` or a
   * project directory must never be chmodded implicitly, and its layout is
   * not ours to have opinions about.
   *
   * Replaces `perAgent`, which approximated "did Stratus derive this path"
   * and got the split wrong: the home is the *operator's* path and may be a
   * link to another disk, so it is followed, while everything below it is a
   * name Stratus chose, where nothing legitimate is a link. Naming the home
   * says which is which, and says it about every component rather than the
   * last one — so `fleet.db`, which lives directly in the home and was
   * checked by neither boolean, is covered like any other derived name.
   */
  stateHome?: string;
  /**
   * Whether `stateHome` is itself Stratus's to tighten — true for the
   * default `~/.stratus`, false for a state directory a caller supplied,
   * which may sit in a shared parent that must not be chmodded from under
   * whoever else uses it.
   *
   * Only about that one directory. Everything *below* the home is a
   * directory Stratus created and is tightened either way, which is why
   * this is not the same question as `stateHome` and cannot be folded into
   * it: a caller-supplied state directory still gets `agents/<id>/` at
   * `0700`, and still refuses a link there.
   */
  ownedHome?: boolean;
}

/**
 * Whether a real file is there — the sweep's test for "this directory holds
 * a shard".
 *
 * `lstat`, so a symlink is not one. `stat` follows it, which would classify
 * a directory holding a linked `sessions.db` as an agent's and hand the
 * sweep a store it then creates, indexes and tightens somewhere outside the
 * home. The old layout reserved none of these names, so an operator's
 * `agents/<something>/sessions.db` pointing elsewhere is theirs, not ours.
 */
const shardFileExists = async (filePath: string): Promise<boolean> => {
  try {
    return (await lstat(filePath)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
};

/**
 * Opens the file, tightens it and its sidecars, and puts the connection in
 * the mode every Stratus database runs in. Shared by the per-agent store,
 * the fleet index, and the schedule store, because the posture is one rule:
 * WAL (a DELETE journal recreates a rollback file on every write, which a
 * one-time chmod could never cover), a busy timeout (these files have a
 * second writer — `stratus schedules cancel` opens its own connection —
 * and WAL serializes writers file-wide), and owner-only throughout.
 */
const openStratusDatabase = (filePath: string, options: SqliteSessionStoreOptions = {}): DatabaseSync => {
  const dir = path.dirname(filePath);
  if (options.stateHome !== undefined) {
    // Never through a symlink, at any component below the home — see
    // `assertDerivedStatePath`, which owns that rule. Refused rather than
    // quarantined, unlike the migration: at runtime there is no report to
    // name it in, and a turn that cannot be stored must not read as stored.
    //
    // The file as well as its directory, and `fleet.db` as well as a shard:
    // a link at either is followed just as readily — the table is created,
    // the rows indexed and the mode tightened in whatever it points at, and
    // for the index that is the session ids and the schedule rows leaving
    // the home entirely.
    assertDerivedStatePathSync(options.stateHome, filePath, 'file');
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // `mkdir`'s mode applies only to what it creates, so a directory an
  // earlier build left at `0755` keeps it without this. The home itself only
  // when it is ours; anything below it is a name we chose.
  // Resolved on both sides before comparing. An embedder can hand us
  // `/srv/shared/state/` with the separator still on it, or a `.` component
  // in the middle; `path.join` normalizes what it builds and `path.dirname`
  // answers in that spelling, so a raw string comparison reads the home as
  // its own child and tightens a directory that is not ours — following the
  // link, if the home is one.
  if (options.stateHome !== undefined
    && (path.resolve(dir) !== path.resolve(options.stateHome) || options.ownedHome === true)) {
    chmodSync(dir, 0o700);
  }
  const db = new DatabaseSync(filePath);
  try {
    chmodSync(filePath, 0o600);
  } catch (error) {
    // A database that cannot be tightened must not be used: conversation
    // bodies would stay readable by other local users for the daemon's
    // whole lifetime, silently.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  // Forced into existence here (the user_version pragma is a real page-one
  // write) so the tightening below covers the WAL sidecars for the
  // connection's whole lifetime.
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
};

export class SqliteSessionStore implements SessionStore {
  private readonly db: DatabaseSync;

  constructor(filePath: string, options: SqliteSessionStoreOptions = {}) {
    this.db = openStratusDatabase(filePath, options);
    this.db.exec(SESSIONS_TABLE);
    // The title column, added to a shard made before it. In the agent's own
    // database beside the transcript it is read from, never in `fleet.db`,
    // which holds no conversation content. An older build names its columns
    // in every statement, so it reads past this one, and its saves leave it
    // NULL, which the next read fills in again (`titles`).
    const columns = this.db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === 'title')) {
      try {
        this.db.exec('ALTER TABLE sessions ADD COLUMN title TEXT');
      } catch (error) {
        // Another connection added it between the check and the change.
        if (!/duplicate column/i.test(error instanceof Error ? error.message : String(error))) {
          throw error;
        }
      }
    }
    this.db.exec('PRAGMA user_version = 0');
    tightenSqliteFile(filePath);
  }

  private write(session: Session): Session {
    this.db
      .prepare('INSERT OR REPLACE INTO sessions (id, agent_id, status, body, created_at, updated_at, title) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(session.id, session.agent.id, session.status, JSON.stringify(session), session.createdAt, session.updatedAt, sessionTitle(session));
    return session;
  }

  /**
   * Computes and stores the title of each row that has none yet, one body
   * at a time. A row with no title is one saved before the column existed
   * or by an older build; '' is a computed title too (nothing said yet), so
   * each row is filled at most once.
   */
  private fillTitles(ids: string[]): void {
    const read = this.db.prepare('SELECT body FROM sessions WHERE id = ?');
    const store = this.db.prepare('UPDATE sessions SET title = ? WHERE id = ? AND title IS NULL');
    for (const id of ids) {
      const row = read.get(id) as { body: string } | undefined;
      if (row === undefined) {
        continue;
      }
      let title = '';
      try {
        title = sessionTitle(JSON.parse(row.body) as Session);
      } catch {
        // A body that won't parse has no title to give; '' keeps it from
        // being read again on every listing.
      }
      store.run(title, id);
    }
  }

  /** Titles by id, for the ids given that this store holds, filling any it lacks. */
  titles(ids: readonly string[]): Map<string, string> {
    const titles = new Map<string, string>();
    // In slices: SQLite caps the parameters one statement can bind.
    for (let start = 0; start < ids.length; start += 500) {
      const slice = ids.slice(start, start + 500);
      const marks = slice.map(() => '?').join(', ');
      const select = this.db.prepare(`SELECT id, title FROM sessions WHERE id IN (${marks})`);
      let rows = select.all(...slice) as Array<{ id: string; title: string | null }>;
      const missing = rows.filter((row) => row.title === null).map((row) => row.id);
      if (missing.length > 0) {
        this.fillTitles(missing);
        rows = select.all(...slice) as Array<{ id: string; title: string | null }>;
      }
      for (const row of rows) {
        titles.set(row.id, row.title ?? '');
      }
    }
    return titles;
  }

  /**
   * The ids whose title contains `query`, ignoring case in every script
   * (`searchFold`). Matched here rather than with SQLite's `LIKE`, which
   * folds ASCII letters only, so `über` never found `Über`. Fills every
   * missing title first, so the first search on a store from before titles
   * reads each old body once; after that a search is one scan of a short
   * column.
   */
  searchTitles(query: string): Set<string> {
    const missing = (this.db.prepare('SELECT id FROM sessions WHERE title IS NULL').all() as Array<{ id: string }>).map((row) => row.id);
    if (missing.length > 0) {
      this.fillTitles(missing);
    }
    const needle = searchFold(query);
    const rows = this.db
      .prepare('SELECT id, title FROM sessions WHERE title IS NOT NULL')
      .all() as Array<{ id: string; title: string }>;
    return new Set(rows.filter((row) => searchFold(row.title).includes(needle)).map((row) => row.id));
  }

  async create(input: Omit<Session, 'createdAt' | 'updatedAt'>): Promise<Session> {
    const now = new Date().toISOString();
    return this.write({ ...input, createdAt: now, updatedAt: now });
  }

  async get(id: string): Promise<Session | undefined> {
    const row = this.db.prepare('SELECT body FROM sessions WHERE id = ?').get(id) as
      | { body: string }
      | undefined;
    return row ? (JSON.parse(row.body) as Session) : undefined;
  }

  async save(session: Session): Promise<void> {
    await this.saveReturning(session);
  }

  /**
   * The same save, handing back the row as it was written.
   *
   * For a caller that has to mirror it: the sharded store keeps the fleet
   * index in step, and an index holding a timestamp the store does not is
   * drift the startup reconcile would have to clean up every boot.
   */
  async saveReturning(session: Session): Promise<Session> {
    return this.write({ ...session, updatedAt: new Date().toISOString() });
  }

  /**
   * Session ids in a state, oldest first — the index a restarting daemon
   * sweeps for turns parked on a human. The `status` column carries it, so
   * no conversation body is deserialized to answer the question.
   */
  async listIdsByStatus(status: SessionStatus): Promise<string[]> {
    const rows = this.db
      .prepare('SELECT id FROM sessions WHERE status = ? ORDER BY updated_at ASC')
      .all(status) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  /**
   * One session's `stoppedEarly`, read out of its body by SQLite. For the
   * reconcile re-indexing a row, which is rare: `rows()` stays body-free,
   * because it runs over every session at every start.
   */
  stoppedEarlyOf(id: string): SessionStoppedEarly | undefined {
    const row = this.db.prepare("SELECT json_extract(body, '$.stoppedEarly') AS stopped FROM sessions WHERE id = ?").get(id) as
      | { stopped: unknown }
      | undefined;
    return parseStoppedEarly(row?.stopped);
  }

  /**
   * Every row's routing and lifecycle columns, no bodies — what the
   * startup reconcile compares this shard against the fleet index with.
   */
  rows(): SessionIndexRow[] {
    const rows = this.db
      .prepare('SELECT id, agent_id, status, created_at, updated_at FROM sessions')
      .all() as Array<{ id: string; agent_id: string; status: SessionStatus; created_at: string; updated_at: string }>;
    return rows.map((row) => ({
      id: row.id,
      agentId: row.agent_id,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  close(): void {
    this.db.close();
  }
}

/** One session's routing and lifecycle, as the fleet index holds it. */
export interface SessionIndexRow {
  id: string;
  agentId: string;
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
  /** See `Session.stoppedEarly`. Written by `record`, never by `claim`. */
  stoppedEarly?: SessionStoppedEarly;
}

/**
 * Thrown when a session id another agent already holds is claimed.
 *
 * Sessions never cross agent identities — the dispatcher says so when it
 * finds the conversation, and this is the same rule at the durable seam,
 * where a shared database's primary key used to enforce it for free.
 */
export class SessionIdTakenError extends Error {
  constructor(sessionId: string, heldBy: string, claimedBy: string) {
    super(
      `Session ${sessionId} already belongs to agent ${heldBy}, so ${claimedBy} cannot open a conversation under that id — `
      + 'sessions never cross agent identities. Give the new conversation an id of its own.',
    );
    this.name = 'SessionIdTakenError';
  }
}

/**
 * The fleet's session index, in `fleet.db` beside the schedules.
 *
 * Its own connection rather than a table on the schedule store, for the
 * reason the schedule store gives for its own: `stratus schedules` opens
 * that file from another process, and WAL is what makes two connections on
 * one file routine.
 */
export class FleetSessionIndex {
  private readonly db: DatabaseSync;

  constructor(filePath: string, options: SqliteSessionStoreOptions = {}) {
    this.db = openStratusDatabase(filePath, options);
    this.db.exec(SESSION_INDEX_TABLE);
    // An index made before the column existed gains it. Older builds name
    // their columns in every statement, so they read past it, and their
    // `record` writes it back NULL: after a rollback a listing just stops
    // showing the marker, which the session body still holds.
    const columns = this.db.prepare('PRAGMA table_info(session_index)').all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === 'stopped_early')) {
      try {
        this.db.exec('ALTER TABLE session_index ADD COLUMN stopped_early TEXT');
      } catch (error) {
        // Another connection added it between the check and the change.
        if (!/duplicate column/i.test(error instanceof Error ? error.message : String(error))) {
          throw error;
        }
      }
    }
    tightenSqliteFile(filePath);
  }

  /**
   * Claim an id for an agent, or refuse it.
   *
   * The claim is the create's single transactional authority: it lands
   * before the shard write, so a crash between the two leaves a claim with
   * no conversation — which the reconcile releases — rather than a
   * conversation no lookup can reach. Re-claiming an id this agent already
   * holds is genuinely a no-op: `create` on an existing id is how a caller
   * re-opens its own session, and `save` claims every id it writes.
   *
   * Taking the id is all this does. It deliberately does NOT write the row
   * it was handed, because the id it is claiming may already have a
   * conversation: overwriting that row's status and timestamps here would
   * announce a transition the shard write has not made yet, and a write
   * that then fails leaves the live daemon answering from a lifecycle row
   * no store agrees with — a pending session missing from recovery until
   * the next restart reconciles it. The row is written by the caller,
   * after the shard write, from what the store actually stored.
   */
  claim(row: SessionIndexRow): void {
    // The insert is what decides, not a read before it. `DO NOTHING` makes
    // the row's creation the atomic step: two callers racing for an id no
    // one holds cannot both find it free, because one of their inserts is
    // the conflict. The read after it is then a question with an answer —
    // who holds this id now — rather than a guess that a write could have
    // overtaken. Nothing is overwritten on the way, so a claim that loses
    // has not touched the winner's row.
    this.db
      .prepare('INSERT INTO session_index (id, agent_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING')
      .run(row.id, row.agentId, row.status, row.createdAt, row.updatedAt);
    const held = this.agentFor(row.id);
    if (held !== undefined && held !== row.agentId) {
      throw new SessionIdTakenError(row.id, held, row.agentId);
    }
  }

  /** Write the row as it now stands. Called after every shard write. */
  record(row: SessionIndexRow): void {
    this.db
      .prepare('INSERT OR REPLACE INTO session_index (id, agent_id, status, created_at, updated_at, stopped_early) VALUES (?, ?, ?, ?, ?, ?)')
      .run(
        row.id,
        row.agentId,
        row.status,
        row.createdAt,
        row.updatedAt,
        row.stoppedEarly !== undefined ? JSON.stringify(row.stoppedEarly) : null,
      );
  }

  /** Drop a claim — a reconcile releasing an id whose conversation never landed. */
  release(id: string): void {
    this.db.prepare('DELETE FROM session_index WHERE id = ?').run(id);
  }

  agentFor(id: string): string | undefined {
    const row = this.db.prepare('SELECT agent_id FROM session_index WHERE id = ?').get(id) as
      | { agent_id: string }
      | undefined;
    return row?.agent_id;
  }

  rows(): SessionIndexRow[] {
    const rows = this.db
      .prepare('SELECT id, agent_id, status, created_at, updated_at FROM session_index')
      .all() as Array<{ id: string; agent_id: string; status: SessionStatus; created_at: string; updated_at: string }>;
    return rows.map((row) => ({
      id: row.id,
      agentId: row.agent_id,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  /** One session's status by id, or undefined when the index has no such row. */
  statusOf(id: string): SessionStatus | undefined {
    const row = this.db.prepare('SELECT status FROM session_index WHERE id = ?').get(id) as
      | { status: SessionStatus }
      | undefined;
    return row?.status;
  }

  idsByStatus(status: SessionStatus): string[] {
    const rows = this.db
      .prepare('SELECT id FROM session_index WHERE status = ? ORDER BY updated_at ASC')
      .all(status) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  countByStatus(): Record<string, number> {
    const rows = this.db
      .prepare('SELECT status, COUNT(*) AS total FROM session_index GROUP BY status')
      .all() as Array<{ status: string; total: number }>;
    const counts: Record<string, number> = {};
    for (const row of rows) {
      counts[row.status] = Number(row.total);
    }
    return counts;
  }

  lastActivityByAgent(): Record<string, { lastActiveAt: string; activeSessions: number }> {
    const rows = this.db
      .prepare(`
        SELECT agent_id,
               MAX(updated_at) AS last_active_at,
               SUM(CASE WHEN status IN ('running', 'pending_approval') THEN 1 ELSE 0 END) AS active_sessions
        FROM session_index
        GROUP BY agent_id
      `)
      .all() as Array<{ agent_id: string; last_active_at: string; active_sessions: number }>;
    const activity: Record<string, { lastActiveAt: string; activeSessions: number }> = {};
    for (const row of rows) {
      activity[row.agent_id] = {
        lastActiveAt: row.last_active_at,
        activeSessions: Number(row.active_sessions),
      };
    }
    return activity;
  }

  list(agentId?: string, limit?: number): SessionListRow[] {
    // -1 is SQLite's "no limit", so one prepared statement serves both cases
    // rather than four. A bound past 2^53 is no bound either: no index holds
    // that many rows, and from 2^63 SQLite gets it as a float it refuses.
    const bound = limit !== undefined && Number.isSafeInteger(limit) && limit >= 0 ? limit : -1;
    const rows = (agentId
      ? this.db.prepare('SELECT id, agent_id, status, created_at, updated_at, stopped_early FROM session_index WHERE agent_id = ? ORDER BY updated_at DESC LIMIT ?').all(agentId, bound)
      : this.db.prepare('SELECT id, agent_id, status, created_at, updated_at, stopped_early FROM session_index ORDER BY updated_at DESC LIMIT ?').all(bound)) as Array<{
      id: string;
      agent_id: string;
      status: Session['status'];
      created_at: string;
      updated_at: string;
      stopped_early: unknown;
    }>;
    return rows.map((row) => {
      const stoppedEarly = parseStoppedEarly(row.stopped_early);
      return {
        id: row.id,
        agentId: row.agent_id,
        status: row.status,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        ...(stoppedEarly !== undefined ? { stoppedEarly } : {}),
      };
    });
  }

  close(): void {
    this.db.close();
  }
}

/** What a startup reconcile put back in step, for the daemon's log. */
export interface SessionReconcileReport {
  /** Claims released: an id in the index whose conversation never landed. */
  released: string[];
  /** Sessions re-indexed: a conversation the index had lost, or disagreed about. */
  reindexed: string[];
}

export interface ShardedSessionStoreOptions {
  /** Where `agents/` and `fleet.db` live. The default is `~/.stratus`. */
  stateDir: string;
  /**
   * Whether that directory is dedicated Stratus state and may be tightened
   * to owner-only — see {@link SqliteSessionStoreOptions}.
   */
  ownedDirectory?: boolean;
}

/**
 * The fleet's session store: one SQLite database per agent, behind the
 * `SessionStore` every runner already takes, with the fleet-wide reads the
 * control API and the restart sweeps need answered across all of them.
 *
 * A runner is handed *this* — and every write goes to the store opened on
 * its own agent's path. What the facade adds is the set of questions that
 * were never about one agent: which agent holds an id, how many sessions
 * are in each state, when each agent last did anything, and which ids are
 * parked or abandoned fleet-wide.
 */
export class ShardedSessionStore implements SessionStore {
  private readonly stateDir: string;
  private readonly ownedDirectory: boolean;
  private readonly index: FleetSessionIndex;
  private readonly shards = new Map<string, SqliteSessionStore>();

  constructor(options: ShardedSessionStoreOptions) {
    this.stateDir = options.stateDir;
    this.ownedDirectory = options.ownedDirectory ?? false;
    this.index = new FleetSessionIndex(fleetDbIn(options.stateDir), {
      stateHome: options.stateDir,
      ...(this.ownedDirectory ? { ownedHome: true } : {}),
    });
  }

  /**
   * One agent's store, opened on first use and kept open.
   *
   * Opened lazily because a roster's agents are not all busy: a daemon
   * with forty souls should hold descriptors for the ones that have
   * conversations, not for every id on disk.
   */
  private shardFor(agentId: string): SqliteSessionStore {
    const existing = this.shards.get(agentId);
    if (existing !== undefined) {
      return existing;
    }
    // Always owner-only: a per-agent directory is state this repository
    // creates, never a path an embedder pointed at something shared.
    const shard = new SqliteSessionStore(
      agentSessionDbIn(this.stateDir, agentId),
      { stateHome: this.stateDir },
    );
    this.shards.set(agentId, shard);
    return shard;
  }

  async create(input: Omit<Session, 'createdAt' | 'updatedAt'>): Promise<Session> {
    const agentId = input.agent.id;
    assertPathSafeAgentId(agentId);
    const now = new Date().toISOString();
    // The claim first, and it is what refuses a sibling's id: the store
    // write below is only reachable for an id this agent may have.
    this.index.claim({ id: input.id, agentId, status: input.status, createdAt: now, updatedAt: now });
    const session = await this.shardFor(agentId).create(input);
    this.index.record({
      id: session.id,
      agentId,
      status: session.status,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      ...(session.stoppedEarly !== undefined ? { stoppedEarly: session.stoppedEarly } : {}),
    });
    return session;
  }

  async get(id: string): Promise<Session | undefined> {
    const agentId = this.index.agentFor(id);
    // No claim, no conversation. The index is the authority for "which
    // agent's store holds this id" precisely so a lookup never has to
    // guess by opening stores until one answers.
    return agentId === undefined ? undefined : this.shardFor(agentId).get(id);
  }

  async save(session: Session): Promise<void> {
    const agentId = session.agent.id;
    assertPathSafeAgentId(agentId);
    // One id belongs to one agent, and this is the path that could change
    // that quietly. `save` takes whatever agent the session now names: a
    // caller handing back a session whose `agent.id` has changed would
    // write a second copy into the new agent's shard and then repoint the
    // index at it — the original transcript still on disk but in a store
    // nothing resolves to, and the next start refusing to serve at all,
    // because the reconcile finds one id in two shards and says so.
    //
    // The same `claim` as `create`, not a read of the index. Asking who
    // holds the id and *then* writing the shard leaves the whole file write
    // between the question and the answer, so two callers saving an id
    // nobody has indexed yet — different agents, the same id — both see it
    // free and both write. Claiming takes the id in one statement before
    // either shard write can start, so the loser is refused here, where the
    // error can still name the agent it belongs to, instead of at the next
    // start where it is a daemon that will not come up.
    this.index.claim({
      id: session.id,
      agentId,
      status: session.status,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    });
    // The conversation is the truth and the index is derived from it, so
    // the shard write goes first: a crash in between leaves an index row
    // one status behind, which the next start reconciles, rather than an
    // index pointing at a turn the store never took.
    const written = await this.shardFor(agentId).saveReturning(session);
    this.index.record({
      id: written.id,
      agentId,
      status: written.status,
      createdAt: written.createdAt,
      updatedAt: written.updatedAt,
      ...(written.stoppedEarly !== undefined ? { stoppedEarly: written.stoppedEarly } : {}),
    });
  }

  async listIdsByStatus(status: SessionStatus): Promise<string[]> {
    return this.index.idsByStatus(status);
  }

  countByStatus(): Record<string, number> {
    return this.index.countByStatus();
  }

  lastActivityByAgent(): Record<string, { lastActiveAt: string; activeSessions: number }> {
    return this.index.lastActivityByAgent();
  }

  statusOf(id: string): SessionStatus | undefined {
    return this.index.statusOf(id);
  }

  list(agentId?: string, limit?: number): SessionListRow[] {
    return this.index.list(agentId, limit);
  }

  /**
   * The listing a person reads (`GET /sessions`): `list`, each row with its
   * title from the agent's own store. With `query`, only conversations whose
   * title contains it, across every agent with conversations when no agent
   * is named.
   *
   * Separate from `list`, which the event stream and the fleet reader call
   * for ids and statuses: titles cost a read of each agent's store, and the
   * first one on an old home a read of every body it has.
   */
  listTitled(agentId?: string, limit?: number, query?: string): SessionListRow[] {
    let rows: SessionListRow[];
    if (query === undefined || query.trim().length === 0) {
      rows = this.index.list(agentId, limit);
    } else {
      const needle = query.trim();
      // The agents to ask: the one named, or every agent the index has a
      // conversation for. Only those, so no store is created to answer.
      const agents = agentId !== undefined ? [agentId] : Object.keys(this.index.lastActivityByAgent());
      const matched = new Set<string>();
      for (const agent of agents) {
        if (this.index.list(agent, 1).length === 0) {
          continue;
        }
        for (const id of this.shardFor(agent).searchTitles(needle)) {
          matched.add(id);
        }
      }
      const bound = limit !== undefined && Number.isInteger(limit) && limit >= 0 ? limit : Number.POSITIVE_INFINITY;
      rows = this.index.list(agentId).filter((row) => matched.has(row.id)).slice(0, bound);
    }
    return this.withTitles(rows);
  }

  private withTitles(rows: SessionListRow[]): SessionListRow[] {
    const byAgent = new Map<string, string[]>();
    for (const row of rows) {
      byAgent.set(row.agentId, [...(byAgent.get(row.agentId) ?? []), row.id]);
    }
    const titles = new Map<string, string>();
    for (const [agent, ids] of byAgent) {
      for (const [id, title] of this.shardFor(agent).titles(ids)) {
        titles.set(id, title);
      }
    }
    return rows.map((row) => {
      const title = titles.get(row.id);
      return title ? { ...row, title } : row;
    });
  }

  /**
   * Put the index and the shards back in step, before anything reads
   * either. Two durable writes stand where one atomic primary key used to,
   * and this is what makes a crash between them resolve one way rather
   * than leaving them to disagree:
   *
   * - a claim whose conversation never landed is released, freeing the id;
   * - a conversation the index has lost — or disagrees with — is
   *   re-indexed from the shard, which is the record;
   * - the same id in two agents' shards is refused loudly, naming both,
   *   because picking one would silently hand somebody else's conversation
   *   to whoever asks for that id next.
   */
  async reconcile(): Promise<SessionReconcileReport> {
    const report: SessionReconcileReport = { released: [], reindexed: [] };
    const owners = new Map<string, SessionIndexRow>();
    // Read first, so a row about to be re-indexed can take its marker from
    // the shard while that shard is open.
    const indexed = new Map(this.index.rows().map((row) => [row.id, row]));
    const behind = (row: SessionIndexRow): boolean => {
      const claim = indexed.get(row.id);
      return claim === undefined
        || claim.agentId !== row.agentId
        || claim.status !== row.status
        || claim.updatedAt !== row.updatedAt;
    };
    for (const agentId of await this.shardedAgentIds()) {
      // Read through a connection this reconcile owns, and let it go again
      // unless the store was already open: a roster's every agent has a
      // store on disk, and holding one descriptor per agent from start-up
      // would make a big roster pay at rest for a sweep that runs once.
      const cached = this.shards.get(agentId);
      const shard = cached ?? new SqliteSessionStore(
        agentSessionDbIn(this.stateDir, agentId),
        { stateHome: this.stateDir },
      );
      try {
        for (const row of shard.rows()) {
          const seen = owners.get(row.id);
          if (seen !== undefined) {
            throw new Error(
              `Session ${row.id} exists in both ${seen.agentId}'s and ${agentId}'s store. `
              + 'Two agents cannot share a session id; move or remove one of the two `agents/<id>/sessions.db` rows before starting.',
            );
          }
          // Only for a row the index fell behind on: the marker lives in the
          // body, and reading bodies for every row would make every start
          // pay for a repair that is almost never needed.
          const stoppedEarly = behind(row) ? shard.stoppedEarlyOf(row.id) : undefined;
          owners.set(row.id, stoppedEarly !== undefined ? { ...row, stoppedEarly } : row);
        }
      } finally {
        if (cached === undefined) {
          shard.close();
        }
      }
    }
    for (const [id] of indexed) {
      if (!owners.has(id)) {
        this.index.release(id);
        report.released.push(id);
      }
    }
    for (const [id, row] of owners) {
      if (behind(row)) {
        this.index.record(row);
        report.reindexed.push(id);
      }
    }
    return report;
  }

  /**
   * Which agents have a store on disk — the roster is not the answer, on
   * purpose: the gateway keeps a missing soul's sessions when it drops the
   * soul, and a recovery sweep that skipped those would strand exactly the
   * conversations nobody is watching.
   */
  private async shardedAgentIds(): Promise<string[]> {
    let entries;
    try {
      entries = await readdir(agentsDirIn(this.stateDir), { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw error;
    }
    const named = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((name) => {
        try {
          // A directory whose name cannot key a path is not an agent's —
          // `agentStateDirIn` is what says so, and the reason it throws
          // rather than sanitizing.
          agentStateDirIn(this.stateDir, name);
          return true;
        } catch {
          return false;
        }
      });

    // And only the ones that already hold a shard. This sweep reads what is
    // there; opening a store *creates* the database and tightens the
    // directory around it, so treating every well-named subdirectory as an
    // agent means a start-up that writes `sessions.db` into whatever an
    // operator keeps under `agents/` — a `backups/` folder, an export — and
    // chmods it to 0700 on the way past. The old layout reserved no such
    // names, so nothing warned them. An agent with no conversations yet has
    // nothing to reconcile either, which is the same answer.
    const held: string[] = [];
    for (const name of named) {
      if (await shardFileExists(agentSessionDbIn(this.stateDir, name))) {
        held.push(name);
      }
    }
    return held;
  }

  close(): void {
    for (const shard of this.shards.values()) {
      shard.close();
    }
    this.shards.clear();
    this.index.close();
  }
}
