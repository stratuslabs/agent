import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  agentMemoryFilePath,
  agentStateDirPath,
  agentsDirPath,
  credentialsPath,
  fleetDbPath,
  globalConfigPath,
  loadRosterSouls,
  readStateStamp,
  runStateMigrations,
  STATE_MIGRATIONS,
  STATE_SCHEMA_VERSION,
  stateFilePath,
  stratusPersona,
} from '../src/index.ts';

// The agent that answered runs with no soul used to live in code, as
// `stratus`. A home that used it gets it back as a soul file on upgrade, so
// its sessions, memory, grants, schedules and Slack app carry on; a home
// that never used it gets nothing.

// An empty process environment, so a STRATUS_CONFIG in the shell running
// the tests never chooses a config for them.
const freshHome = async (processEnv: NodeJS.ProcessEnv = {}) => ({
  homeDir: await mkdtemp(path.join(os.tmpdir(), 'stratus-soul-migration-')),
  processEnv,
});

const SOUL_MIGRATION_ID = '0007-stratus-agent-soul';

/** A home an older build has served: every migration but this one recorded. */
const upgradedHome = async () => {
  const env = await freshHome();
  await mkdir(path.dirname(stateFilePath(env)), { recursive: true });
  await writeFile(stateFilePath(env), JSON.stringify({
    schemaVersion: STATE_SCHEMA_VERSION,
    applied: STATE_MIGRATIONS.map((migration) => migration.id).filter((id) => id !== SOUL_MIGRATION_ID),
  }));
  return env;
};

const ownSoul = (env: { homeDir: string }) => path.join(agentsDirPath(env), 'stratus.md');

const readConfig = async (env: { homeDir: string }): Promise<Record<string, unknown> | undefined> => {
  try {
    return JSON.parse(await readFile(globalConfigPath(env), 'utf8')) as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
};

const exists = async (filePath: string): Promise<boolean> => stat(filePath).then(() => true, () => false);

const migrate = async (env: { homeDir: string }): Promise<string> =>
  (await runStateMigrations(env, { exclusive: true }))
    .filter((result) => result.id === '0007-stratus-agent-soul')
    .map((result) => result.detail ?? '')
    .join(' ');

const seedMemory = async (env: { homeDir: string }, agentId: string): Promise<void> => {
  await mkdir(agentStateDirPath(env, agentId), { recursive: true });
  await writeFile(
    agentMemoryFilePath(env, agentId),
    `${JSON.stringify({ id: `${agentId}:memory:1`, agentId, content: 'the deploy runs on Fridays', createdAt: '2026-01-01T00:00:00.000Z' })}\n`,
  );
};

const assertStratusSoul = async (env: { homeDir: string }): Promise<void> => {
  const roster = await loadRosterSouls(env, (line) => assert.fail(`unexpected roster warning: ${line}`));
  const stratus = roster.find((entry) => entry.soul.agent.id === 'stratus');
  assert.ok(stratus, `expected a stratus soul, got ${JSON.stringify(roster.map((entry) => entry.soul.agent.id))}`);
  assert.equal(stratus.soul.agent.name, 'Stratus');
  // What the code gave it, written where the person can see and narrow it.
  assert.deepEqual(stratus.soul.agent.tools, ['*']);
  assert.equal(stratus.soul.agent.instructions, stratusPersona('Stratus'));
};

test('a fresh home gets no agent and no config', async () => {
  const env = await freshHome();
  assert.equal(await migrate(env), '');
  assert.equal(await exists(ownSoul(env)), false);
  assert.equal(await readConfig(env), undefined);
});

test('a home with only empty directories under stratus did not use it', async () => {
  const env = await freshHome();
  await mkdir(path.join(agentStateDirPath(env, 'stratus'), 'workspace', 'files'), { recursive: true });
  assert.equal(await migrate(env), '');
  assert.equal(await exists(ownSoul(env)), false);
});

test('a home with stratus memory gets a stratus soul, made the default, other config kept', async () => {
  const env = await freshHome();
  await seedMemory(env, 'stratus');
  await mkdir(path.dirname(globalConfigPath(env)), { recursive: true });
  await writeFile(globalConfigPath(env), `${JSON.stringify({ provider: 'anthropic', model: 'claude-test', approvals: { mode: 'remote' }, futureKey: { kept: true } })}\n`);

  const detail = await migrate(env);

  await assertStratusSoul(env);
  assert.match(detail, /stratus\.md/);
  assert.match(detail, /default agent/);
  assert.deepEqual(await readConfig(env), {
    provider: 'anthropic',
    model: 'claude-test',
    approvals: { mode: 'remote' },
    futureKey: { kept: true },
    soul: ownSoul(env),
  });
  // Its memory is where it was, read under the same id.
  assert.match(await readFile(agentMemoryFilePath(env, 'stratus'), 'utf8'), /Fridays/);
});

test('a config saved with a UTF-8 byte order mark is made the default like any other, and saved without the mark', async () => {
  const env = await freshHome();
  await seedMemory(env, 'stratus');
  await mkdir(path.dirname(globalConfigPath(env)), { recursive: true });
  await writeFile(globalConfigPath(env), `\uFEFF${JSON.stringify({ provider: 'anthropic' })}\n`);

  const detail = await migrate(env);

  assert.doesNotMatch(detail, /can't be used/);
  assert.equal((await readFile(globalConfigPath(env), 'utf8'))[0], '{');
  assert.deepEqual(await readConfig(env), { provider: 'anthropic', soul: ownSoul(env) });
});

test('a home with no config file gets one naming only the soul', async () => {
  const env = await freshHome();
  await seedMemory(env, 'stratus');
  await migrate(env);
  await assertStratusSoul(env);
  assert.deepEqual(await readConfig(env), { soul: ownSoul(env) });
});

test('memories under a legacy default id count as using it', async () => {
  const env = await freshHome();
  await seedMemory(env, 'demo-agent');
  await migrate(env);
  await assertStratusSoul(env);
});

test('a Slack app stored for stratus counts as using it', async () => {
  const env = await freshHome();
  await mkdir(path.dirname(credentialsPath(env)), { recursive: true });
  await writeFile(credentialsPath(env), JSON.stringify({ channels: { slack: { stratus: { appToken: 'xapp-test', botToken: 'xoxb-test' } } } }));
  await migrate(env);
  await assertStratusSoul(env);
});

test('a plugin channel binding stored for stratus counts as using it', async () => {
  const env = await freshHome();
  await mkdir(path.dirname(credentialsPath(env)), { recursive: true });
  await writeFile(credentialsPath(env), JSON.stringify({ channels: { discord: { stratus: { botToken: 'discord-test' } } } }));
  await migrate(env);
  await assertStratusSoul(env);
});

test('a channel binding for another agent does not', async () => {
  const env = await freshHome();
  await mkdir(path.dirname(credentialsPath(env)), { recursive: true });
  await writeFile(credentialsPath(env), JSON.stringify({ channels: { discord: { ava: { botToken: 'discord-test' } }, slack: { ava: { appToken: 'xapp-test', botToken: 'xoxb-test' } } } }));
  assert.equal(await migrate(env), '');
  assert.equal(await exists(ownSoul(env)), false);
});

test('a schedule for stratus counts as using it', async () => {
  const env = await freshHome();
  await mkdir(path.dirname(fleetDbPath(env)), { recursive: true });
  const db = new DatabaseSync(fleetDbPath(env));
  db.exec('CREATE TABLE schedules (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, next_fire_at TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL)');
  db.prepare('INSERT INTO schedules VALUES (?, ?, ?, ?, ?)').run('s-1', 'stratus', '2026-12-01T00:00:00.000Z', '{}', '2026-11-01T00:00:00.000Z');
  db.close();
  await migrate(env);
  await assertStratusSoul(env);
});

test('a schedule for another agent does not', async () => {
  const env = await freshHome();
  await mkdir(path.dirname(fleetDbPath(env)), { recursive: true });
  const db = new DatabaseSync(fleetDbPath(env));
  db.exec('CREATE TABLE schedules (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, next_fire_at TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL)');
  db.prepare('INSERT INTO schedules VALUES (?, ?, ?, ?, ?)').run('s-1', 'ava', '2026-12-01T00:00:00.000Z', '{}', '2026-11-01T00:00:00.000Z');
  db.close();
  assert.equal(await migrate(env), '');
  assert.equal(await exists(ownSoul(env)), false);
});

test('a home with a default soul keeps it, and still gets the stratus soul', async () => {
  const env = await freshHome();
  await seedMemory(env, 'stratus');
  const ava = path.join(agentsDirPath(env), 'ava.md');
  await mkdir(agentsDirPath(env), { recursive: true });
  await writeFile(ava, '---\nname: Ava\nid: ava\n---\n\nYou are Ava.\n');
  await writeFile(globalConfigPath(env), `${JSON.stringify({ soul: ava })}\n`);

  const detail = await migrate(env);

  await assertStratusSoul(env);
  assert.deepEqual(await readConfig(env), { soul: ava });
  assert.doesNotMatch(detail, /default agent/);
});

test('a roster soul already declaring stratus takes the state over, and nothing is written beside it', async () => {
  const env = await freshHome();
  await seedMemory(env, 'stratus');
  await mkdir(agentsDirPath(env), { recursive: true });
  const legacy = path.join(agentsDirPath(env), 'legacy.md');
  await writeFile(legacy, '---\nname: Old Friend\nid: stratus\ntools: [memory.recall]\n---\n\nYou are an old friend.\n');

  const detail = await migrate(env);

  assert.equal(await exists(ownSoul(env)), false);
  const roster = await loadRosterSouls(env, () => {});
  assert.deepEqual(roster.map((entry) => [entry.soul.agent.id, entry.soul.agent.name]), [['stratus', 'Old Friend']]);
  assert.match(detail, /legacy\.md already declares the id stratus/);
  assert.deepEqual(await readConfig(env), { soul: legacy });
});

test('a default soul outside agents/ that declares stratus is left as the agent', async () => {
  const env = await freshHome();
  await seedMemory(env, 'stratus');
  const elsewhere = path.join(env.homeDir, 'souls', 'mine.md');
  await mkdir(path.dirname(elsewhere), { recursive: true });
  await writeFile(elsewhere, '---\nname: Mine\nid: stratus\n---\n\nYou are mine.\n');
  await mkdir(path.dirname(globalConfigPath(env)), { recursive: true });
  await writeFile(globalConfigPath(env), `${JSON.stringify({ soul: elsewhere })}\n`);

  await migrate(env);

  // Two souls on one state directory is what the gateway refuses.
  assert.equal(await exists(ownSoul(env)), false);
  assert.deepEqual(await readConfig(env), { soul: elsewhere });
});

test('an unreadable config is left alone, and the soul is still written', async () => {
  const env = await freshHome();
  await seedMemory(env, 'stratus');
  await mkdir(path.dirname(globalConfigPath(env)), { recursive: true });
  await writeFile(globalConfigPath(env), '{ not json');

  const detail = await migrate(env);

  await assertStratusSoul(env);
  assert.equal(await readFile(globalConfigPath(env), 'utf8'), '{ not json');
  assert.match(detail, /config\.json can't be used \(.+\), so stratus was not made the default agent there/);
  assert.equal(detail.split(globalConfigPath(env)).length - 1, 1, detail);
});

test('a second run writes nothing and says nothing', async () => {
  const env = await freshHome();
  await seedMemory(env, 'stratus');
  await migrate(env);
  const soulBefore = await readFile(ownSoul(env), 'utf8');
  const configBefore = await readFile(globalConfigPath(env), 'utf8');

  // Straight at the registry entry, past the stamp that would skip it: a
  // crash can lose the record of a completed run.
  const { STATE_MIGRATIONS } = await import('../src/index.ts');
  const entry = STATE_MIGRATIONS.find((migration) => migration.id === '0007-stratus-agent-soul');
  assert.ok(entry);
  assert.equal(await entry.apply(env), undefined);
  assert.equal(await readFile(ownSoul(env), 'utf8'), soulBefore);
  assert.equal(await readFile(globalConfigPath(env), 'utf8'), configBefore);
});

test('a stratus.md that is another agent\'s is kept, and the soul goes beside it', async () => {
  const env = await freshHome();
  await seedMemory(env, 'stratus');
  await mkdir(agentsDirPath(env), { recursive: true });
  const ava = '---\nname: Ava\nid: ava\n---\n\nYou are Ava.\n';
  await writeFile(ownSoul(env), ava);

  const detail = await migrate(env);

  // Ava's file as it was, and Ava never made the default for stratus.
  assert.equal(await readFile(ownSoul(env), 'utf8'), ava);
  await assertStratusSoul(env);
  const beside = path.join(agentsDirPath(env), 'stratus-agent.md');
  assert.equal(await exists(beside), true);
  assert.deepEqual(await readConfig(env), { soul: beside });
  assert.match(detail, /stratus-agent\.md/);
});

test('a soul whose id differs from stratus only in case is not taken for it', async () => {
  const env = await freshHome();
  await seedMemory(env, 'stratus');
  await mkdir(agentsDirPath(env), { recursive: true });
  const capital = path.join(agentsDirPath(env), 'capital.md');
  await writeFile(capital, '---\nname: Capital\nid: Stratus\n---\n\nYou are Capital.\n');
  await writeFile(globalConfigPath(env), `${JSON.stringify({ provider: 'anthropic' })}\n`);

  const detail = await migrate(env);

  // A second soul would make two ids the roster refuses; adopting it would
  // hand the state under agents/stratus to an agent whose state directory
  // is agents/Stratus wherever case does not fold. Neither, and it says so.
  assert.equal(await exists(ownSoul(env)), false);
  const roster = await loadRosterSouls(env, () => {});
  assert.deepEqual(roster.map((entry) => entry.soul.agent.id), ['Stratus']);
  assert.deepEqual(await readConfig(env), { provider: 'anthropic' });
  assert.match(detail, /capital\.md declares the id Stratus/);
  assert.match(detail, /id: stratus/);
});

for (const [label, raw] of [['an array', '[]'], ['null', 'null'], ['a number', '7']] as const) {
  test(`a config that is ${label} is left alone, and the soul is still written`, async () => {
    const env = await freshHome();
    await seedMemory(env, 'stratus');
    await mkdir(path.dirname(globalConfigPath(env)), { recursive: true });
    await writeFile(globalConfigPath(env), raw);

    const detail = await migrate(env);

    await assertStratusSoul(env);
    assert.equal(await readFile(globalConfigPath(env), 'utf8'), raw);
    assert.match(detail, /config\.json can't be used \(it is not a JSON object\), so stratus was not made the default agent there/);
  });
}

test('an ordinary command leaves a home with no sign of stratus for serve or update to decide', async () => {
  const env = await upgradedHome();

  // A daemon of the older build may still be serving this home, and its
  // first stratus turn can come after this command. A "never used" written
  // now would never be looked at again.
  assert.deepEqual((await runStateMigrations(env)).map((result) => result.id), []);
  assert.equal((await readStateStamp(env)).applied.includes(SOUL_MIGRATION_ID), false);
  assert.equal(await exists(ownSoul(env)), false);

  // That older daemon's first stratus turn, then the new one starting.
  await seedMemory(env, 'stratus');
  await migrate(env);
  await assertStratusSoul(env);
  assert.equal((await readStateStamp(env)).applied.includes(SOUL_MIGRATION_ID), true);
});

test('an ordinary command gives a home that already used stratus its soul', async () => {
  const env = await upgradedHome();
  await seedMemory(env, 'stratus');

  assert.deepEqual((await runStateMigrations(env)).map((result) => result.id), [SOUL_MIGRATION_ID]);
  await assertStratusSoul(env);
  assert.equal((await readStateStamp(env)).applied.includes(SOUL_MIGRATION_ID), true);
});

test('a home coming from before the one-time notices records a no with them, so they are said once', async () => {
  const env = await freshHome();
  await mkdir(path.dirname(stateFilePath(env)), { recursive: true });
  // Served by a build with the per-agent moves and nothing after them.
  await writeFile(stateFilePath(env), JSON.stringify({
    schemaVersion: STATE_SCHEMA_VERSION,
    applied: ['0001-owner-only-state-files', '0002-provenance-labels', '0003-per-agent-state-layout', '0004-per-agent-workspaces'],
  }));

  const first = (await runStateMigrations(env)).map((result) => result.id);

  assert.ok(first.includes(SOUL_MIGRATION_ID), first.join(', '));
  assert.deepEqual((await readStateStamp(env)).applied, STATE_MIGRATIONS.map((migration) => migration.id));
  assert.deepEqual(await runStateMigrations(env), []);
  assert.equal(await exists(ownSoul(env)), false);
});

test('serve or update records a home with no sign of stratus, and writes nothing', async () => {
  const env = await upgradedHome();
  assert.equal(await migrate(env), '');
  assert.equal((await readStateStamp(env)).applied.includes(SOUL_MIGRATION_ID), true);
  assert.equal(await exists(ownSoul(env)), false);
  assert.equal(await readConfig(env), undefined);
});

for (const block of ['principals', 'approvals', 'slack'] as const) {
  test(`${block} settings kept for stratus in the config count as using it, and stay as they were`, async () => {
    const env = await freshHome();
    const settings = { agents: { stratus: { kept: true } } };
    await mkdir(path.dirname(globalConfigPath(env)), { recursive: true });
    await writeFile(globalConfigPath(env), `${JSON.stringify({ [block]: settings })}\n`);

    await migrate(env);

    await assertStratusSoul(env);
    assert.deepEqual(await readConfig(env), { [block]: settings, soul: ownSoul(env) });
  });
}

test('a plugin\'s settings for stratus count as using it', async () => {
  const env = await freshHome();
  const plugins = { '@stratusagent/tool-fs': { agents: { stratus: { roots: ['/srv'] } } } };
  await mkdir(path.dirname(globalConfigPath(env)), { recursive: true });
  await writeFile(globalConfigPath(env), `${JSON.stringify({ plugins })}\n`);

  await migrate(env);

  await assertStratusSoul(env);
  assert.deepEqual(await readConfig(env), { plugins, soul: ownSoul(env) });
});

test('per-agent settings for another agent do not', async () => {
  const env = await freshHome();
  await mkdir(path.dirname(globalConfigPath(env)), { recursive: true });
  await writeFile(globalConfigPath(env), `${JSON.stringify({ principals: { agents: { ava: { kept: true } } } })}\n`);
  assert.equal(await migrate(env), '');
  assert.equal(await exists(ownSoul(env)), false);
});

const pinnedHome = async (pinned: Record<string, unknown> | undefined) => {
  const base = await freshHome();
  const pinnedPath = path.join(base.homeDir, 'etc', 'stratus.json');
  await mkdir(path.dirname(pinnedPath), { recursive: true });
  if (pinned !== undefined) {
    await writeFile(pinnedPath, `${JSON.stringify(pinned)}\n`);
  }
  return { env: { ...base, processEnv: { STRATUS_CONFIG: pinnedPath } }, pinnedPath };
};

const readJson = async (filePath: string): Promise<unknown> => JSON.parse(await readFile(filePath, 'utf8')) as unknown;

test('the config STRATUS_CONFIG chooses gets the default too, beside the global one', async () => {
  const { env, pinnedPath } = await pinnedHome({ provider: 'anthropic' });
  await seedMemory(env, 'stratus');

  const detail = await migrate(env);

  await assertStratusSoul(env);
  // A process run with the variable reads only that file, and one run
  // without it reads only the global one: both kept reaching stratus.
  assert.deepEqual(await readJson(pinnedPath), { provider: 'anthropic', soul: ownSoul(env) });
  assert.deepEqual(await readConfig(env), { soul: ownSoul(env) });
  assert.ok(detail.includes(pinnedPath), detail);
});

test('a STRATUS_CONFIG with stray spaces names the same config, which gets the default too', async () => {
  const { env, pinnedPath } = await pinnedHome({ provider: 'anthropic' });
  const padded = { ...env, processEnv: { STRATUS_CONFIG: ` ${pinnedPath}\n` } };
  await seedMemory(padded, 'stratus');

  await migrate(padded);

  // Runs read the variable trimmed, so the file they read must get it.
  assert.deepEqual(await readJson(pinnedPath), { provider: 'anthropic', soul: ownSoul(padded) });
  assert.deepEqual(await readConfig(padded), { soul: ownSoul(padded) });
});

test('settings for stratus in the config STRATUS_CONFIG chooses count as using it', async () => {
  const { env, pinnedPath } = await pinnedHome({ approvals: { agents: { stratus: { kept: true } } } });
  await migrate(env);
  await assertStratusSoul(env);
  assert.deepEqual(await readJson(pinnedPath), { approvals: { agents: { stratus: { kept: true } } }, soul: ownSoul(env) });
});

test('a STRATUS_CONFIG config with a default of its own keeps it', async () => {
  const { env, pinnedPath } = await pinnedHome({ soul: '/srv/ava.md' });
  await seedMemory(env, 'stratus');
  await migrate(env);
  assert.deepEqual(await readJson(pinnedPath), { soul: '/srv/ava.md' });
  assert.deepEqual(await readConfig(env), { soul: ownSoul(env) });
});

test('a STRATUS_CONFIG default that declares stratus takes the state over, and nothing is written beside it', async () => {
  const { env, pinnedPath } = await pinnedHome(undefined);
  const outside = path.join(env.homeDir, 'srv', 'mine.md');
  await mkdir(path.dirname(outside), { recursive: true });
  await writeFile(outside, '---\nname: Mine\nid: stratus\n---\n\nYou are Mine.\n');
  await writeFile(pinnedPath, `${JSON.stringify({ soul: outside })}\n`);
  await seedMemory(env, 'stratus');

  await migrate(env);

  // A second soul with the id would be one the daemon on that config
  // refuses as a duplicate.
  assert.equal(await exists(ownSoul(env)), false);
  assert.deepEqual(await readJson(pinnedPath), { soul: outside });
  // A run without the variable reached the same state as the code's agent,
  // and now reaches it through that soul.
  assert.deepEqual(await readConfig(env), { soul: outside });
});

test('a STRATUS_CONFIG config that cannot be read is named, and the rest still happens', async () => {
  const { env, pinnedPath } = await pinnedHome(undefined);
  // A directory where the file should be: unreadable as a config.
  await mkdir(pinnedPath, { recursive: true });
  await seedMemory(env, 'stratus');

  const detail = await migrate(env);

  await assertStratusSoul(env);
  assert.deepEqual(await readConfig(env), { soul: ownSoul(env) });
  // A directory: Node's own message names the path again after its
  // errno text, so the reason is put in words that don't.
  assert.match(detail, /etc\/stratus\.json can't be used \(.+\), so stratus was not made the default agent there/);
  assert.equal(detail.split(pinnedPath).length - 1, 1, detail);
});
