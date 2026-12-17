import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { globalConfigPath, listAgentSummaries, resolveConfiguredSoul, resolveSoulPath } from '../src/index.ts';

// A soul path written where no shell reads it first (the config file, an
// environment line in a launchd plist or a systemd unit) reaches Stratus
// with its `~` intact. It means the home directory there as it does in a
// shell, the way every other path setting reads it.

const SOUL = '---\nname: Blair\nid: blair\n---\n\nYou are Blair.\n';

const homeWithSoul = async (): Promise<{ home: string; cwd: string }> => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'stratus-soul-home-'));
  const cwd = path.join(home, 'project');
  await mkdir(cwd, { recursive: true });
  await writeFile(path.join(home, 'blair.md'), SOUL);
  return { home, cwd };
};

test('a config file soul written as ~/x is read from the home directory', async () => {
  const { home, cwd } = await homeWithSoul();
  await mkdir(path.dirname(globalConfigPath({ homeDir: home })), { recursive: true });
  await writeFile(globalConfigPath({ homeDir: home }), JSON.stringify({ soul: '~/blair.md' }));
  const env = { homeDir: home, cwd, processEnv: {} };

  assert.equal(resolveSoulPath({}, env, { soul: '~/blair.md' }), path.join(home, 'blair.md'));
  const configured = await resolveConfiguredSoul({}, env);
  assert.equal(configured?.path, path.join(home, 'blair.md'));
  assert.equal(configured?.soul.agent.id, 'blair');

  const warnings: string[] = [];
  const summaries = await listAgentSummaries(env, (line) => warnings.push(line));
  assert.deepEqual(warnings, []);
  assert.deepEqual(summaries.map((summary) => summary.id), ['blair']);
});

test('STRATUS_SOUL and --soul written as ~/x are read from the home directory', async () => {
  const { home, cwd } = await homeWithSoul();
  const env = { homeDir: home, cwd, processEnv: { STRATUS_SOUL: '~/blair.md' } };

  assert.equal(resolveSoulPath({}, env, {}), path.join(home, 'blair.md'));
  assert.equal(resolveSoulPath({ soul: '~/blair.md' }, { homeDir: home, cwd, processEnv: {} }, {}), path.join(home, 'blair.md'));

  const warnings: string[] = [];
  const summaries = await listAgentSummaries(env, (line) => warnings.push(line));
  assert.deepEqual(warnings, []);
  assert.deepEqual(summaries.map((summary) => summary.id), ['blair']);
});

test('a relative soul path still resolves against the working directory', async () => {
  const { home, cwd } = await homeWithSoul();
  const env = { homeDir: home, cwd, processEnv: {} };

  assert.equal(resolveSoulPath({}, env, { soul: 'souls/blair.md' }), path.join(cwd, 'souls/blair.md'));
  assert.equal(resolveSoulPath({}, env, { soul: '../blair.md' }), path.join(home, 'blair.md'));
  // Only `~` and `~/`: a shell's `~user` names another account's home,
  // which is not ours to guess, so it stays a plain relative name.
  assert.equal(resolveSoulPath({}, env, { soul: '~blair/x.md' }), path.join(cwd, '~blair/x.md'));
  assert.equal(resolveSoulPath({}, env, { soul: path.join(home, 'blair.md') }), path.join(home, 'blair.md'));
});
