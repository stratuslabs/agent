import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { ToolRegistry, type Session, type Tool } from '@stratusagent/core';

import { createFsPlugin } from '../src/index.ts';

const packageDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pluginUrl = pathToFileURL(path.join(packageDir, 'src', 'index.ts')).href;

// One fs.write in a child process whose file-size limit (RLIMIT_FSIZE, about
// 0.5 to 1 MiB depending on the shell's block size) is far below what it
// writes: the kernel refuses the write partway with EFBIG, exactly as a full
// disk refuses it with ENOSPC, after the file has already been emptied.
const childCode = `
import { ToolRegistry } from '@stratusagent/core';
import { createFsPlugin } from ${JSON.stringify(pluginUrl)};
const [root, file, size] = process.argv.slice(1);
const tools = new ToolRegistry();
await createFsPlugin({ roots: [root] }).setup({ bus: { emit: async () => undefined, subscribe: () => () => undefined }, tools });
const session = { id: 's', agent: { id: 'ava', name: 'ava' }, status: 'running', messages: [], createdAt: '', updatedAt: '' };
try {
  await tools.get('fs.write').execute({ path: file, content: 'x'.repeat(Number(size)) }, session);
  console.log(JSON.stringify({ ok: true }));
} catch (error) {
  console.log(JSON.stringify({ error: error.message }));
}
`;

const writeUnderFileSizeLimit = (root: string, file: string, size: number): Promise<{ ok?: true; error?: string }> =>
  new Promise((resolve, reject) => {
    execFile(
      '/bin/sh',
      ['-c', 'ulimit -f 1024 && exec "$@"', 'sh', process.execPath, '--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', childCode, root, file, String(size)],
      { cwd: packageDir },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`${error.message}\n${stderr}`));
          return;
        }
        resolve(JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') as { ok?: true; error?: string });
      },
    );
  });

const NEW_SIZE = 4 * 1024 * 1024;
const ORIGINAL = 'the kettle is in the cupboard\n'.repeat(400);

test('an overwrite the system refuses partway puts the original content back and says so', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-restore-'));
  const target = path.join(root, 'notes.md');
  await writeFile(target, ORIGINAL);

  const outcome = await writeUnderFileSizeLimit(root, 'notes.md', NEW_SIZE);

  assert.equal(outcome.ok, undefined, 'the write itself still fails');
  assert.match(outcome.error ?? '', /EFBIG/, 'the cause is named');
  assert.match(outcome.error ?? '', /original content \(12000 bytes\) was put back/);
  assert.equal(await readFile(target, 'utf8'), ORIGINAL, 'the person\'s file is as it was');
});

test('a new file the system refuses partway is left empty rather than half written', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-restore-'));

  const outcome = await writeUnderFileSizeLimit(root, 'reports/new.md', NEW_SIZE);

  assert.match(outcome.error ?? '', /EFBIG/);
  assert.match(outcome.error ?? '', /new file and is left empty/);
  assert.equal((await stat(path.join(root, 'reports', 'new.md'))).size, 0);
});

test('an original too large to keep is reported lost, with what the file holds now', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-restore-'));
  const target = path.join(root, 'big.log');
  await writeFile(target, Buffer.alloc(16 * 1024 * 1024 + 1, 0x61));

  const outcome = await writeUnderFileSizeLimit(root, 'big.log', NEW_SIZE);

  const held = (await stat(target)).size;
  assert.ok(held > 0 && held < NEW_SIZE, `a partial write is what is left (${held} bytes)`);
  assert.match(outcome.error ?? '', /EFBIG/);
  assert.match(outcome.error ?? '', /larger than 16 MiB/);
  assert.match(outcome.error ?? '', /original content is lost/);
  assert.match(outcome.error ?? '', new RegExp(`holds the first ${held} bytes of the new content`));
});

const sessionFor = (agentId: string): Session => ({
  id: `session-${agentId}`,
  agent: { id: agentId, name: agentId },
  status: 'running',
  messages: [],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});

const writeTool = async (root: string): Promise<Tool> => {
  const tools = new ToolRegistry();
  await createFsPlugin({ roots: [root] }).setup({ bus: { emit: async () => undefined, subscribe: () => () => undefined } as never, tools });
  return tools.get('fs.write') as Tool;
};

test('an overwrite shorter than the original leaves exactly the new content', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-restore-'));
  const target = path.join(root, 'notes.md');
  await writeFile(target, ORIGINAL);

  await (await writeTool(root)).execute({ path: 'notes.md', content: 'short\n' }, sessionFor('ava'));
  assert.equal(await readFile(target, 'utf8'), 'short\n');
  await (await writeTool(root)).execute({ path: 'notes.md', content: 'shorter' }, sessionFor('ava'));
  assert.equal(await readFile(target, 'utf8'), 'shorter');
});

test('a file the agent may write but not read is still overwritten', { skip: process.getuid?.() === 0 ? 'root reads any file' : false }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-restore-'));
  const target = path.join(root, 'drop-box.txt');
  await writeFile(target, 'old');
  await chmod(target, 0o200);
  try {
    await (await writeTool(root)).execute({ path: 'drop-box.txt', content: 'new' }, sessionFor('ava'));
    await chmod(target, 0o600);
    assert.equal(await readFile(target, 'utf8'), 'new');
  } finally {
    await chmod(target, 0o600);
  }
});
