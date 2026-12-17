import './home-guard.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { runCli } from '../src/index.ts';

// A soul path typed at setup's prompt, or written into the config file,
// reaches Stratus with no shell in between, so its `~` is still there. It
// means the home directory, as it does in a shell and in every other path
// setting, not a folder called `~` under wherever the command ran.

const SOUL = '---\nname: Blair\nid: blair\nprovider: demo\n---\n\nYou are Blair.\n';

const createStreams = () => {
  let stdout = '';
  let stderr = '';
  return {
    streams: {
      stdout: { write(chunk: string) { stdout += chunk; return true; } },
      stderr: { write(chunk: string) { stderr += chunk; return true; } },
    },
    output: {
      get stdout() { return stdout; },
      get stderr() { return stderr; },
    },
  };
};

const homeWithSoul = async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'stratus-home-'));
  await writeFile(path.join(home, 'blair.md'), SOUL);
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'stratus-cwd-'));
  return { home, cwd };
};

test('setup takes an existing soul file typed as ~/x', async () => {
  const { home, cwd } = await homeWithSoul();
  const { streams, output } = createStreams();
  // Agent → Use an existing soul file → the path, then the input ends,
  // which saves what was chosen.
  const exitCode = await runCli({
    argv: ['setup'],
    streams,
    env: {
      cwd,
      homeDir: home,
      processEnv: {},
      servicePlatform: 'darwin',
      serviceRunner: async (command: string, args: string[]) => ({
        code: 0,
        stdout: command === 'launchctl' && args[0] === 'print' ? '\tstate = running\n' : '',
        stderr: '',
      }),
      serviceSleep: async () => {},
      setupInput: Readable.from(['3\n', '2\n', '~/blair.md\n']),
    },
  });

  assert.equal(exitCode, 0, output.stderr);
  assert.match(output.stdout, new RegExp(`Loaded Blair from ${path.join(home, 'blair.md').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.`));
  assert.doesNotMatch(output.stdout, /Could not load that soul file/);
  const config = JSON.parse(await readFile(path.join(home, '.stratus', 'config.json'), 'utf8')) as { soul?: string };
  assert.equal(config.soul, path.join(home, 'blair.md'));
});

test('doctor reads a config file soul written as ~/x from the home directory', async () => {
  const { home, cwd } = await homeWithSoul();
  await mkdir(path.join(home, '.stratus'), { recursive: true });
  await writeFile(path.join(home, '.stratus', 'config.json'), JSON.stringify({ soul: '~/blair.md', provider: 'demo' }), { mode: 0o600 });
  const { streams, output } = createStreams();

  await runCli({ argv: ['doctor'], streams, env: { cwd, homeDir: home, processEnv: {}, servicePlatform: 'darwin', serviceRunner: async () => ({ code: 0, stdout: '', stderr: '' }) } });

  const text = output.stdout + output.stderr;
  assert.doesNotMatch(text, /No run can start/);
  assert.doesNotMatch(text, /~\/blair\.md/);
  assert.match(text, new RegExp(`soul\\s+${path.join(home, 'blair.md').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
});
