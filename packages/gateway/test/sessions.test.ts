import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { Session } from '@stratusagent/core';
import { agentSessionDbIn, fleetDbIn } from '@stratusagent/state';

import {
  FleetSessionIndex,
  SessionIdTakenError,
  ShardedSessionStore,
  SqliteSessionStore,
} from '../src/sessions.ts';

const newStateDir = (): Promise<string> => mkdtemp(path.join(os.tmpdir(), 'stratus-sessions-'));

const session = (id: string, agentId: string, status: Session['status'] = 'completed'): Omit<Session, 'createdAt' | 'updatedAt'> => ({
  id,
  agent: { id: agentId, name: agentId },
  status,
  messages: [],
});

test('each agent writes to its own database, and nothing else is in it', async () => {
  const stateDir = await newStateDir();
  const store = new ShardedSessionStore({ stateDir });
  await store.create(session('a-1', 'ava'));
  await store.create(session('b-1', 'bea'));
  store.close();

  // The isolation claim is structural, so it is checked structurally: open
  // one agent's file directly and there is no row of the other's to filter.
  const ava = new SqliteSessionStore(agentSessionDbIn(stateDir, 'ava'));
  assert.deepEqual(ava.rows().map((row) => row.id), ['a-1']);
  assert.equal(await ava.get('b-1'), undefined);
  ava.close();
});

test('a session id another agent already holds is refused at the create seam', async () => {
  const stateDir = await newStateDir();
  const store = new ShardedSessionStore({ stateDir });
  await store.create(session('shared-id', 'ava'));

  await assert.rejects(
    () => store.create(session('shared-id', 'bea')),
    (error: unknown) => error instanceof SessionIdTakenError && /never cross agent identities/.test(error.message),
  );
  // And nothing of bea's was written on the way to the refusal: the claim
  // is what the create is gated on, not a cleanup after it.
  assert.equal((await store.get('shared-id'))?.agent.id, 'ava');
  store.close();

  const bea = new SqliteSessionStore(agentSessionDbIn(stateDir, 'bea'));
  assert.deepEqual(bea.rows(), []);
  bea.close();
});

test('re-creating an id the same agent holds is the caller re-opening its own session', async () => {
  const stateDir = await newStateDir();
  const store = new ShardedSessionStore({ stateDir });
  await store.create(session('a-1', 'ava'));
  await store.create(session('a-1', 'ava', 'running'));
  assert.equal((await store.get('a-1'))?.status, 'running');
  store.close();
});

test('a lookup with no agent in hand resolves through the index to the right store', async () => {
  const stateDir = await newStateDir();
  const store = new ShardedSessionStore({ stateDir });
  await store.create(session('a-1', 'ava'));
  await store.create(session('b-1', 'bea'));

  // What GET /sessions/:id has: an id and nothing else.
  assert.equal((await store.get('a-1'))?.agent.id, 'ava');
  assert.equal((await store.get('b-1'))?.agent.id, 'bea');
  assert.equal(await store.get('nobody-1'), undefined);
  store.close();
});

test('the fleet-wide reads answer across every sharded store', async () => {
  const stateDir = await newStateDir();
  const store = new ShardedSessionStore({ stateDir });
  await store.create(session('a-1', 'ava'));
  await store.create(session('a-2', 'ava', 'pending_approval'));
  await store.create(session('b-1', 'bea', 'running'));

  // A single-store walk would miss bea's running turn and ava's parked one
  // depending on which file it happened to open — which is an agent whose
  // parked approval never resumes.
  assert.deepEqual(store.countByStatus(), { completed: 1, pending_approval: 1, running: 1 });
  assert.deepEqual(await store.listIdsByStatus('pending_approval'), ['a-2']);
  assert.deepEqual(await store.listIdsByStatus('running'), ['b-1']);
  assert.deepEqual(store.list().map((row) => row.id).sort(), ['a-1', 'a-2', 'b-1']);
  assert.deepEqual(store.list('ava').map((row) => row.id).sort(), ['a-1', 'a-2']);
  assert.equal(store.list(undefined, 2).length, 2);

  const activity = store.lastActivityByAgent();
  assert.equal(activity.ava?.activeSessions, 1);
  assert.equal(activity.bea?.activeSessions, 1);
  assert.ok(activity.ava?.lastActiveAt && Date.parse(activity.ava.lastActiveAt) > 0);
  store.close();
});

test('a listing bound past what SQLite can count lists everything rather than failing', async () => {
  const stateDir = await newStateDir();
  const store = new ShardedSessionStore({ stateDir });
  await store.create(session('a-1', 'ava'));
  await store.create(session('a-2', 'ava'));
  await store.create(session('b-1', 'bea'));

  // SQLite reads LIMIT as a 64-bit integer, and a larger number reaches it
  // as a float it refuses ("datatype mismatch"). A bound that big means
  // every row there is, so that is what the listing gives.
  for (const limit of [2 ** 53, 2 ** 53 + 2, 2 ** 63, 1e19, 1e300, Number.MAX_VALUE]) {
    assert.equal(store.list(undefined, limit).length, 3, `fleet limit ${limit}`);
    assert.equal(store.list('ava', limit).length, 2, `agent limit ${limit}`);
    assert.equal(store.listTitled(undefined, limit).length, 3, `titled limit ${limit}`);
  }
  // Smaller bounds keep meaning what they say.
  assert.equal(store.list(undefined, 0).length, 0);
  assert.equal(store.list(undefined, 2).length, 2);
  store.close();
});

test('a crash after the index claim and before the store write leaves a released id', async () => {
  const stateDir = await newStateDir();
  // Exactly what a kill between the two durable writes leaves: the claim
  // landed, the conversation did not.
  const index = new FleetSessionIndex(fleetDbIn(stateDir));
  index.claim({ id: 'half-1', agentId: 'ava', status: 'running', createdAt: 'x', updatedAt: 'x' });
  index.close();

  const store = new ShardedSessionStore({ stateDir });
  const report = await store.reconcile();
  assert.deepEqual(report.released, ['half-1']);
  // Released means the id is free again, not that a stranded claim answers
  // for a conversation nobody can reach.
  assert.equal(await store.get('half-1'), undefined);
  await store.create(session('half-1', 'bea'));
  assert.equal((await store.get('half-1'))?.agent.id, 'bea');
  store.close();
});

test('a conversation the index lost is re-indexed from the store, which is the record', async () => {
  const stateDir = await newStateDir();
  // The other side of the same kill: the shard write landed and the index
  // row did not — or an operator restored a store file by hand.
  const shard = new SqliteSessionStore(agentSessionDbIn(stateDir, 'ava'));
  await shard.create(session('orphan-1', 'ava', 'pending_approval'));
  shard.close();

  const store = new ShardedSessionStore({ stateDir });
  const report = await store.reconcile();
  assert.deepEqual(report.reindexed, ['orphan-1']);
  assert.equal((await store.get('orphan-1'))?.agent.id, 'ava');
  // And the recovery sweep can see it, which is the point: an unreachable
  // parked turn is one nobody ever resumes or fails.
  assert.deepEqual(await store.listIdsByStatus('pending_approval'), ['orphan-1']);
  store.close();
});

test('the same session id in two agents stores fails loudly, naming both', async () => {
  const stateDir = await newStateDir();
  for (const agentId of ['ava', 'bea']) {
    const shard = new SqliteSessionStore(agentSessionDbIn(stateDir, agentId));
    await shard.create(session('duplicate-1', agentId));
    shard.close();
  }

  const store = new ShardedSessionStore({ stateDir });
  await assert.rejects(
    () => store.reconcile(),
    (error: unknown) => error instanceof Error
      && /duplicate-1/.test(error.message)
      && /ava/.test(error.message)
      && /bea/.test(error.message),
  );
  store.close();
});

test('a directory that is not an agents is not walked as one', async () => {
  const stateDir = await newStateDir();
  const store = new ShardedSessionStore({ stateDir });
  await store.create(session('a-1', 'ava'));
  store.close();

  // A stray file beside the per-agent directories — an editor's backup, a
  // half-written soul — is not a store, and the reconcile must not treat
  // whatever it finds as an agent id to join.
  await writeFile(path.join(stateDir, 'agents', 'notes.txt'), 'not an agent');
  const reopened = new ShardedSessionStore({ stateDir });
  const report = await reopened.reconcile();
  assert.deepEqual(report, { released: [], reindexed: [] });
  reopened.close();
});

test('a reconcile with nothing to fix changes nothing, so a restart is not a rewrite', async () => {
  const stateDir = await newStateDir();
  const store = new ShardedSessionStore({ stateDir });
  await store.create(session('a-1', 'ava'));
  await store.create(session('b-1', 'bea', 'pending_approval'));
  assert.deepEqual(await store.reconcile(), { released: [], reindexed: [] });
  store.close();

  const reopened = new ShardedSessionStore({ stateDir });
  assert.deepEqual(await reopened.reconcile(), { released: [], reindexed: [] });
  reopened.close();
});

test('an agent id that cannot key a path never reaches a join', async () => {
  const stateDir = await newStateDir();
  const store = new ShardedSessionStore({ stateDir });
  await assert.rejects(
    () => store.create(session('escape-1', '../../elsewhere')),
    /single path segment/,
  );
  store.close();
  await rm(stateDir, { recursive: true, force: true });
});

test('a gateway started on a home whose pre-15a state has not moved refuses rather than serving it', async () => {
  const { createGateway } = await import('../src/index.ts');
  const { legacySessionDbPath } = await import('@stratusagent/state');
  const { DatabaseSync } = await import('node:sqlite');
  const home = await mkdtemp(path.join(os.tmpdir(), 'stratus-unmigrated-'));
  const env = { homeDir: home, cwd: home, processEnv: {} };
  await mkdir(path.join(home, '.stratus'), { recursive: true });
  // A shared session database with a conversation in it, as a build before
  // the per-agent layout left it. Serving over it is the quiet failure: the
  // stores open on the new paths, find nothing, and the fleet starts a
  // second population beside every session and schedule it already had.
  // Rows, not just the filename — an empty database at that path is a husk
  // some other process created and has nothing to strand.
  const seeded = new DatabaseSync(legacySessionDbPath(env));
  seeded.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, status TEXT NOT NULL,
      body TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )
  `);
  seeded
    .prepare('INSERT INTO sessions (id, agent_id, status, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('old-1', 'ava', 'completed', '{}', 'x', 'x');
  seeded.close();

  const gateway = createGateway({ env, idleTimeoutMs: 0 });
  await assert.rejects(() => gateway.start(), /pre-per-agent state/);
  await gateway.stop();
  await rm(home, { recursive: true, force: true });
});

test('the refusal asks about the state directory the stores were opened on', async () => {
  const { createGateway } = await import('../src/index.ts');
  const { legacySessionDbIn } = await import('@stratusagent/state');
  const { DatabaseSync } = await import('node:sqlite');
  const home = await mkdtemp(path.join(os.tmpdir(), 'stratus-elsewhere-'));
  const env = { homeDir: home, cwd: home, processEnv: {} };
  // A host that pointed the stores somewhere other than ~/.stratus. The
  // sessions it would strand are in the directory it chose, so asking about
  // the home instead answers "fine" and strands them silently.
  const stateDir = path.join(home, 'elsewhere');
  await mkdir(stateDir, { recursive: true });
  const seeded = new DatabaseSync(legacySessionDbIn(stateDir));
  seeded.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, status TEXT NOT NULL,
      body TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )
  `);
  seeded
    .prepare('INSERT INTO sessions (id, agent_id, status, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('old-1', 'ava', 'completed', '{}', 'x', 'x');
  seeded.close();

  const gateway = createGateway({ env, idleTimeoutMs: 0, stateDir });
  await assert.rejects(() => gateway.start(), (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    // Names the directory it actually found the state in, and says that
    // `stratus update` is not the remedy for a directory it does not know.
    return message.includes(stateDir) && /state directory of your own choosing/.test(message);
  });
  await gateway.stop();
  await rm(home, { recursive: true, force: true });
});

test('a save that moves a session to another agent is refused, not written twice', async () => {
  const stateDir = await newStateDir();
  const store = new ShardedSessionStore({ stateDir });
  const opened = await store.create(session('s-1', 'ava'));

  // What an embedder handing back a session with a changed `agent.id` would
  // otherwise do: a second copy in bea's shard, the index quietly repointed
  // at it, ava's transcript still on disk in a store nothing resolves to —
  // and the next start refusing to serve at all, because the reconcile
  // finds one id in two shards.
  await assert.rejects(
    () => store.save({ ...opened, agent: { id: 'bea', name: 'bea' } }),
    (error: unknown) => error instanceof SessionIdTakenError && /never cross agent identities/.test(error.message),
  );

  assert.equal((await store.get('s-1'))?.agent.id, 'ava');
  // And the reconcile still passes, which is the property the refusal
  // keeps: one id in two shards is what makes it fail loudly and the next
  // start refuse the home entirely.
  assert.deepEqual(await store.reconcile(), { released: [], reindexed: [] });
  store.close();

  const bea = new SqliteSessionStore(agentSessionDbIn(stateDir, 'bea'));
  assert.deepEqual(bea.rows(), []);
  bea.close();
});

test('a save claims the id before it writes, so a concurrent save cannot take it too', async () => {
  const stateDir = await newStateDir();
  const store = new ShardedSessionStore({ stateDir });
  const at = '2026-01-01T00:00:00.000Z';
  const unindexed = (agentId: string): Session => ({
    ...session('s-1', agentId),
    agent: { id: agentId, name: agentId },
    createdAt: at,
    updatedAt: at,
  });

  // An id no `create` ever claimed — the case an embedder reaches by saving
  // a session it built itself. Deliberately not awaited: `save` claims
  // synchronously and then awaits the shard write, so this is exactly the
  // window where a second caller runs. Reading the index and *then* writing
  // the file leaves that whole write between the question and the answer,
  // and both callers write a shard — which the next start refuses to serve
  // over, because the reconcile finds one id under two agents.
  const first = store.save(unindexed('ava'));
  await assert.rejects(
    () => store.save(unindexed('bea')),
    (error: unknown) => error instanceof SessionIdTakenError && /never cross agent identities/.test(error.message),
  );
  await first;

  assert.equal((await store.get('s-1'))?.agent.id, 'ava');
  assert.deepEqual(await store.reconcile(), { released: [], reindexed: [] });
  store.close();

  const bea = new SqliteSessionStore(agentSessionDbIn(stateDir, 'bea'));
  assert.deepEqual(bea.rows(), []);
  bea.close();
});

test('a failed save leaves an existing session\'s index row as the store still has it', async () => {
  const stateDir = await newStateDir();
  const store = new ShardedSessionStore({ stateDir });
  const opened = await store.create(session('s-1', 'ava', 'pending_approval'));
  assert.deepEqual(await store.listIdsByStatus('pending_approval'), ['s-1']);

  // The shard write fails: the agent's own store is gone from under it, so
  // `saveReturning` throws after the claim has already run. Claiming an id
  // that already has a conversation must take the id and nothing else —
  // writing the row it was handed would announce a transition the store
  // never made, and a live daemon would then omit a still-pending session
  // from recovery until the next restart reconciled it.
  store.close();
  await rm(agentSessionDbIn(stateDir, 'ava'), { force: true });
  await mkdir(agentSessionDbIn(stateDir, 'ava'), { recursive: true });
  const reopened = new ShardedSessionStore({ stateDir });

  await assert.rejects(() => reopened.save({ ...opened, status: 'completed' }));

  // Still pending, because that is what the store still holds.
  assert.deepEqual(await reopened.listIdsByStatus('pending_approval'), ['s-1']);
  assert.deepEqual(await reopened.listIdsByStatus('completed'), []);
  reopened.close();
});

test('a directory under agents/ that holds no shard is not an agent to reconcile', async () => {
  const stateDir = await newStateDir();
  const store = new ShardedSessionStore({ stateDir });
  await store.create(session('a-1', 'ava'));

  // Something an operator keeps under `agents/` — the old layout reserved
  // no such names, so nothing told them not to. Opening a store here would
  // create `sessions.db` inside it and chmod the directory to 0700 on every
  // start.
  const theirs = path.join(stateDir, 'agents', 'backups');
  await mkdir(theirs, { recursive: true, mode: 0o755 });
  await writeFile(path.join(theirs, 'notes.txt'), 'mine\n');

  assert.deepEqual(await store.reconcile(), { released: [], reindexed: [] });
  store.close();

  await assert.rejects(() => stat(path.join(theirs, 'sessions.db')));
  assert.equal((await stat(theirs)).mode & 0o777, 0o755);
});

test('a linked agents/ is refused, though the directory the shard names is real', async () => {
  const stateDir = await newStateDir();
  const elsewhere = path.join(stateDir, 'elsewhere');
  // Every per-agent directory under it is a real directory, so a rule that
  // asks only about `agents/<id>` answers "not a symlink" and writes the
  // whole fleet's sessions wherever this one link points.
  await mkdir(path.join(elsewhere, 'ava'), { recursive: true });
  await symlink(elsewhere, path.join(stateDir, 'agents'));

  const store = new ShardedSessionStore({ stateDir });
  await assert.rejects(
    () => store.create(session('a-1', 'ava')),
    (error: unknown) => error instanceof Error && /symlink/.test(error.message),
  );
  // And it names the component to replace, not the leaf that was fine.
  await assert.rejects(
    () => store.create(session('a-2', 'ava')),
    (error: unknown) => error instanceof Error && error.message.startsWith(path.join(stateDir, 'agents')),
  );
});

test('a linked fleet.db is refused rather than indexed outside the home', async () => {
  const stateDir = await newStateDir();
  const outside = path.join(await newStateDir(), 'somebody-elses.db');
  await writeFile(outside, '');
  // The index carries every session id and the schedule rows. It lives
  // directly in the home, which is the one directory that may itself be a
  // link — so the guard that asked about the *parent* exempted this file
  // and the guard that asked about per-agent paths never saw it.
  await symlink(outside, path.join(stateDir, 'fleet.db'));

  assert.throws(
    () => new ShardedSessionStore({ stateDir }),
    (error: unknown) => error instanceof Error && /symlink/.test(error.message),
  );
});

test('an unowned state directory is not chmodded, whatever spelling it arrives in', async () => {
  const stateDir = await newStateDir();
  await chmod(stateDir, 0o755);
  // An embedder's own directory, handed over with the separator still on
  // it. `path.join` normalizes what it builds, so comparing the spellings
  // raw reads this home as its own child and tightens a directory that is
  // not ours — and follows the link, where the home is one.
  const store = new ShardedSessionStore({ stateDir: `${stateDir}${path.sep}` });
  await store.create(session('a-1', 'ava'));
  store.close();

  assert.equal((await stat(stateDir)).mode & 0o777, 0o755);
  // And the agent's own directory, which *is* ours, still is.
  assert.equal((await stat(path.join(stateDir, 'agents', 'ava'))).mode & 0o777, 0o700);
});

test('a home that is itself a link is followed, which is a supported layout', async () => {
  const real = await newStateDir();
  const linked = path.join(await newStateDir(), 'state');
  // `~/.stratus` on another disk. The operator chose this path; everything
  // below it is a name Stratus chose, and only those are refused.
  await symlink(real, linked);

  const store = new ShardedSessionStore({ stateDir: linked, ownedDirectory: true });
  await store.create(session('a-1', 'ava'));
  assert.equal((await store.get('a-1'))?.agent.id, 'ava');
  store.close();
});

test('an agent directory that is a symlink is refused at the live shard, not written through', async () => {
  const stateDir = await newStateDir();
  const elsewhere = path.join(stateDir, 'elsewhere');
  await mkdir(elsewhere, { recursive: true });
  await mkdir(path.join(stateDir, 'agents'), { recursive: true });
  await symlink(elsewhere, path.join(stateDir, 'agents', 'ava'));

  // The migration quarantines this, but a session created after it is a
  // different way in: written through the link and indexed as though it
  // were here, then released at the next start — the sweep reads entry
  // types and sees no directory — and the conversation is unreachable.
  const store = new ShardedSessionStore({ stateDir });
  await assert.rejects(
    () => store.create(session('a-1', 'ava')),
    (error: unknown) => error instanceof Error && /symlink/.test(error.message),
  );
  store.close();

  assert.deepEqual(await readdir(elsewhere), []);
});

test('a sessions.db that is a symlink is neither swept nor opened', async () => {
  const stateDir = await newStateDir();
  const elsewhere = path.join(stateDir, 'elsewhere.db');
  const theirs = path.join(stateDir, 'agents', 'archive');
  await mkdir(theirs, { recursive: true });
  await writeFile(elsewhere, '');
  await symlink(elsewhere, path.join(theirs, 'sessions.db'));

  const store = new ShardedSessionStore({ stateDir });
  await store.create(session('a-1', 'ava'));

  // The sweep must not read this as an agent's shard: following the link
  // creates the table, indexes the rows and tightens the mode in whatever
  // it points at, none of which is ours.
  assert.deepEqual(await store.reconcile(), { released: [], reindexed: [] });
  // And a live open through the link is refused rather than followed.
  await assert.rejects(
    () => store.create(session('b-1', 'archive')),
    (error: unknown) => error instanceof Error && /symlink/.test(error.message),
  );
  store.close();

  assert.equal((await stat(elsewhere)).size, 0);
});

test('a symlinked state home is still usable: the fleet index is not an agent directory', async () => {
  const real = await newStateDir();
  const linked = path.join(await newStateDir(), 'home');
  await symlink(real, linked);

  // A home on another disk, reached through a link — a supported setup, and
  // the one the per-agent symlink refusal must not reach. `~/.stratus` is
  // the operator's path to choose; `agents/<id>` is one Stratus picks.
  const store = new ShardedSessionStore({ stateDir: linked, ownedDirectory: true });
  const opened = await store.create(session('a-1', 'ava'));
  assert.equal(opened.agent.id, 'ava');
  assert.equal((await store.get('a-1'))?.agent.id, 'ava');
  store.close();
});

test('a session that stopped early is listed with its marker, and a later save without one clears it', async () => {
  const stateDir = await newStateDir();
  const store = new ShardedSessionStore({ stateDir });
  const created = await store.create(session('stopped-1', 'ava', 'running'));
  const stoppedEarly = { reason: 'turn-limit' as const, continuations: 1, at: '2026-10-29T19:00:00.000Z' };
  await store.save({ ...created, status: 'completed', stoppedEarly });

  // The listing answers from the fleet index, which never reads a body,
  // so the marker has to be on the index row itself.
  assert.deepEqual(store.list().find((row) => row.id === 'stopped-1')?.stoppedEarly, stoppedEarly);

  // The next message clears the marker on the session, and the row follows.
  const stored = await store.get('stopped-1');
  const { stoppedEarly: _cleared, ...next } = stored!;
  await store.save({ ...next, status: 'running' });
  assert.equal(Object.hasOwn(store.list().find((row) => row.id === 'stopped-1')!, 'stoppedEarly'), false);
  store.close();
});

test('a fleet index made before the stopped-early column gains it, and its old rows list as before', async () => {
  const stateDir = await newStateDir();
  const { DatabaseSync } = await import('node:sqlite');
  const old = new DatabaseSync(fleetDbIn(stateDir));
  old.exec(`
    CREATE TABLE session_index (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  old.prepare('INSERT INTO session_index (id, agent_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run('old-1', 'ava', 'completed', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z');
  old.close();

  const store = new ShardedSessionStore({ stateDir });
  const created = await store.create(session('new-1', 'ava', 'running'));
  const stoppedEarly = { reason: 'repeated-failure' as const, continuations: 0, at: '2026-10-29T19:00:00.000Z' };
  await store.save({ ...created, status: 'completed', stoppedEarly });

  const rows = new Map(store.list().map((row) => [row.id, row]));
  assert.deepEqual(rows.get('new-1')?.stoppedEarly, stoppedEarly);
  assert.deepEqual(rows.get('old-1'), {
    id: 'old-1',
    agentId: 'ava',
    status: 'completed',
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
  });
  store.close();
  // Opening it again finds the column already there.
  new ShardedSessionStore({ stateDir }).close();
});

test('a stopped-early session the index fell behind on is re-indexed with its marker', async () => {
  const stateDir = await newStateDir();
  const store = new ShardedSessionStore({ stateDir });
  await store.create(session('behind-1', 'ava', 'running'));
  store.close();
  // The kill between the shard write and the index write, on the save
  // that completed a stopped-early turn: the store has the marker, the
  // index row is one save behind.
  const shard = new SqliteSessionStore(agentSessionDbIn(stateDir, 'ava'));
  const stored = await shard.get('behind-1');
  const stoppedEarly = { reason: 'turn-limit' as const, continuations: 0, at: '2026-10-29T19:00:00.000Z' };
  await shard.save({ ...stored!, status: 'completed', stoppedEarly });
  shard.close();

  const reopened = new ShardedSessionStore({ stateDir });
  const report = await reopened.reconcile();
  assert.deepEqual(report.reindexed, ['behind-1']);
  const row = reopened.list().find((candidate) => candidate.id === 'behind-1');
  assert.equal(row?.status, 'completed');
  assert.deepEqual(row?.stoppedEarly, stoppedEarly);
  reopened.close();
});
