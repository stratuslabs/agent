import test from 'node:test';
import assert from 'node:assert/strict';
import { link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  SESSION_TRUST_METADATA_KEY,
  ToolRegistry,
  type ExecutionContext,
  type JsonObject,
  type Session,
  type Tool,
  type TrustLevel,
} from '@stratusagent/core';

import { createFsPlugin } from '../src/index.ts';

const registryFor = async (config: JsonObject): Promise<ToolRegistry> => {
  const tools = new ToolRegistry();
  await createFsPlugin(config).setup({
    bus: { emit: async () => undefined, subscribe: () => () => undefined } as never,
    tools,
  } as never);
  return tools;
};

const sessionAt = (trust: TrustLevel): Session => ({
  id: `session-ava-${trust}`,
  agent: { id: 'ava', name: 'ava' },
  status: 'running',
  messages: [],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  metadata: { [SESSION_TRUST_METADATA_KEY]: trust },
});

const run = async (tools: ToolRegistry, name: string, input: JsonObject, trust: TrustLevel = 'agent', context?: ExecutionContext) =>
  (tools.get(name) as Tool).execute(input, sessionAt(trust), context);

const home = async () => {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-move-case-')));
  const root = path.join(base, 'notes');
  const workspaceRoot = path.join(base, 'workspaces');
  await mkdir(root, { recursive: true });
  await mkdir(workspaceRoot, { recursive: true });
  const tools = await registryFor({ roots: [root], workspaceRoot });
  return { base, root, tools };
};

/** Whether names that differ only in case are one entry here, as on macOS by default. */
const foldsCase = async (dir: string): Promise<boolean> => {
  await writeFile(path.join(dir, 'probe-case'), '');
  try {
    await lstat(path.join(dir, 'PROBE-CASE'));
    return true;
  } catch {
    return false;
  }
};

test('a rename that changes only the case of a name renames it, where the filesystem folds case', async (t) => {
  const { base, root, tools } = await home();
  if (!(await foldsCase(base))) {
    t.skip('this filesystem tells names apart by case');
    return;
  }
  await writeFile(path.join(root, 'readme.md'), 'hello');
  await mkdir(path.join(root, 'drafts'));
  await writeFile(path.join(root, 'drafts', 'a.md'), 'a');

  const moved = await run(tools, 'fs.move', { from: 'readme.md', to: 'README.md' }) as JsonObject;
  await run(tools, 'fs.move', { from: 'drafts', to: 'Drafts' });

  assert.equal(moved.to, 'README.md');
  assert.equal(moved.absolutePath, path.join(root, 'README.md'));
  assert.deepEqual((await readdir(root)).sort(), ['Drafts', 'README.md']);
  assert.equal(await readFile(path.join(root, 'README.md'), 'utf8'), 'hello');
  assert.deepEqual(await readdir(path.join(root, 'Drafts')), ['a.md']);
});

test('a name with an accent is not respelled, since HFS+ would store it in another form than its labels', async (t) => {
  const { base, root, tools } = await home();
  if (!(await foldsCase(base))) {
    t.skip('this filesystem tells names apart by case');
    return;
  }
  await writeFile(path.join(root, 'caf\u00e9.md'), 'menu');

  await assert.rejects(run(tools, 'fs.move', { from: 'caf\u00e9.md', to: 'Caf\u00e9.md' }), /already exists/);
  // Compared composed: HFS+ lists the name decomposed.
  assert.deepEqual((await readdir(root)).map((entry) => entry.normalize('NFC')), ['caf\u00e9.md']);
});

test('a link elsewhere to the file, under the new spelling, is an existing destination and not a respelling', async () => {
  const { root, tools } = await home();
  await writeFile(path.join(root, 'readme.md'), 'hello');
  await mkdir(path.join(root, 'other'));
  await symlink('../readme.md', path.join(root, 'other', 'README.md'));

  await assert.rejects(run(tools, 'fs.move', { from: 'readme.md', to: 'other/README.md' }), /already exists/);
  assert.deepEqual((await readdir(root)).sort(), ['other', 'readme.md']);
  assert.equal((await lstat(path.join(root, 'other', 'README.md'))).isSymbolicLink(), true);
});

test('a respelled file keeps its label under the new spelling', async (t) => {
  const { base, root, tools } = await home();
  if (!(await foldsCase(base))) {
    t.skip('this filesystem tells names apart by case');
    return;
  }
  await run(tools, 'fs.write', { path: 'fetched.md', content: 'From a web page.' }, 'external');
  await run(tools, 'fs.move', { from: 'fetched.md', to: 'Fetched.md' });

  assert.deepEqual(await readdir(root), ['Fetched.md']);
  const marks: TrustLevel[] = [];
  await run(tools, 'fs.read', { path: 'Fetched.md' }, 'user', { markTrust: (trust) => marks.push(trust) });
  assert.deepEqual(marks, ['external']);
});

test('a link to the file in another folder, under a name that differs only in case, is not taken for a respelling', async (t) => {
  const { base, root, tools } = await home();
  if (!(await foldsCase(base))) {
    t.skip('this filesystem tells names apart by case');
    return;
  }
  await mkdir(path.join(root, 'drafts'));
  await mkdir(path.join(root, 'other'));
  await writeFile(path.join(root, 'drafts', 'a.md'), 'same file');
  await link(path.join(root, 'drafts', 'a.md'), path.join(root, 'other', 'a.md'));

  // other/A.md is other/a.md here, an entry that exists in another folder.
  await assert.rejects(run(tools, 'fs.move', { from: 'drafts/a.md', to: 'other/A.md' }), /already exists/);
  assert.deepEqual(await readdir(path.join(root, 'drafts')), ['a.md']);
  assert.deepEqual(await readdir(path.join(root, 'other')), ['a.md']);
});

test('another name for the same file is still an entry that exists, and both names stay', async () => {
  const { root, tools } = await home();
  await writeFile(path.join(root, 'a.md'), 'same file');
  await link(path.join(root, 'a.md'), path.join(root, 'b.md'));

  // rename(2) between two names of one file succeeds and changes nothing,
  // so this has to be refused rather than reported as a move.
  await assert.rejects(run(tools, 'fs.move', { from: 'a.md', to: 'b.md' }), /already exists/);
  assert.deepEqual((await readdir(root)).sort(), ['a.md', 'b.md']);
});

test('a different file whose name differs only in case is never overwritten', async () => {
  const { root, tools } = await home();
  await writeFile(path.join(root, 'a.md'), 'first');
  await writeFile(path.join(root, 'b.md'), 'second');
  let folded = true;
  try {
    await lstat(path.join(root, 'A.md'));
  } catch {
    folded = false;
  }
  if (folded) {
    // A.md is a.md here, another file than the one being moved.
    await assert.rejects(run(tools, 'fs.move', { from: 'b.md', to: 'A.md' }), /already exists/);
    assert.deepEqual((await readdir(root)).sort(), ['a.md', 'b.md']);
    assert.equal(await readFile(path.join(root, 'a.md'), 'utf8'), 'first');
  } else {
    await run(tools, 'fs.move', { from: 'b.md', to: 'A.md' });
    assert.deepEqual((await readdir(root)).sort(), ['A.md', 'a.md']);
    assert.equal(await readFile(path.join(root, 'a.md'), 'utf8'), 'first');
    assert.equal(await readFile(path.join(root, 'A.md'), 'utf8'), 'second');
  }
});

test('moving a file onto its own name is refused, as before', async () => {
  const { root, tools } = await home();
  await writeFile(path.join(root, 'notes.md'), 'kept');
  await assert.rejects(run(tools, 'fs.move', { from: 'notes.md', to: 'notes.md' }), /already exists/);
  assert.equal(await readFile(path.join(root, 'notes.md'), 'utf8'), 'kept');
});
