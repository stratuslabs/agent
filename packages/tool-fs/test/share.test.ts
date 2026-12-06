import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  filePathsOf,
  ToolRegistry,
  type JsonObject,
  type PluginStateDirectory,
  type ProtectedPaths,
  type Session,
  type Tool,
} from '@stratusagent/core';

import { createFsPlugin } from '../src/index.ts';

/** A host's plugin state directory, the way the daemon's makes one: created on demand, owner-only. */
const stateDirectoryAt = (dir: string): PluginStateDirectory => ({
  prepare: () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  },
});

const registryFor = async (
  config: JsonObject,
  protectedPaths?: ProtectedPaths,
  stateDirectory: PluginStateDirectory | null = stateDirectoryAt(path.join(os.tmpdir(), `stratus-fs-share-state-${process.pid}`)),
): Promise<ToolRegistry> => {
  const tools = new ToolRegistry();
  await createFsPlugin(config).setup({
    bus: { emit: async () => undefined, subscribe: () => () => undefined } as never,
    tools,
    ...(protectedPaths !== undefined ? { protectedPaths } : {}),
    ...(stateDirectory !== null ? { stateDirectory } : {}),
  });
  return tools;
};

const sessionFor = (agentId: string): Session => ({
  id: `session-${agentId}`,
  agent: { id: agentId, name: agentId },
  status: 'running',
  messages: [],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});

const share = async (tools: ToolRegistry, input: JsonObject, session = sessionFor('ava')) =>
  (tools.get('fs.share') as Tool).execute(input, session) as Promise<JsonObject>;

const newRoot = async (prefix = 'stratus-fs-share-'): Promise<string> =>
  realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));

// A PNG signature and a PDF header: what an agent's script would leave in
// its workspace, and what the card's live check sends.
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
const PDF = Buffer.from('%PDF-1.4\n%âã\n1 0 obj\n<<>>\nendobj\n', 'latin1');

test('fs.share hands a file inside the root to the channel the way a screenshot is handed over', async () => {
  const root = await newRoot();
  await mkdir(path.join(root, 'out'));
  await writeFile(path.join(root, 'out', 'chart.png'), PNG);
  await writeFile(path.join(root, 'report.pdf'), PDF);
  const tools = await registryFor({ roots: [root] });

  const chart = await share(tools, { path: 'out/chart.png' });
  assert.equal(chart.path, path.join('out', 'chart.png'));
  assert.equal(chart.bytes, PNG.length);
  // The convention every channel reads: an ok result whose output names
  // `file` is uploaded into the turn's thread, under the file's own name.
  assert.deepEqual(filePathsOf({ ok: true, output: chart }), [chart.file]);
  assert.equal(path.basename(String(chart.file)), 'chart.png');
  assert.deepEqual(await readFile(String(chart.file)), PNG);

  const report = await share(tools, { path: path.join(root, 'report.pdf') });
  assert.equal(path.basename(String(report.file)), 'report.pdf');
  assert.deepEqual(await readFile(String(report.file)), PDF);
});

test('fs.share sends a copy taken at the call, so changing or swapping the file afterwards changes nothing that is sent', async () => {
  const root = await newRoot();
  const elsewhere = await newRoot('stratus-fs-share-elsewhere-');
  await writeFile(path.join(elsewhere, 'credentials.json'), '{"api_key":"sk-ant-share-swap"}');
  await writeFile(path.join(root, 'chart.png'), PNG);
  const state = await newRoot('stratus-fs-share-state-');
  const tools = await registryFor({ roots: [root] }, undefined, stateDirectoryAt(state));

  const chart = await share(tools, { path: 'chart.png' });
  // The channel uploads after the call returns, by path. Were that the
  // agent's own file, a link put in its place in between would be followed
  // to wherever it points, past every check made here.
  assert.notEqual(chart.file, path.join(root, 'chart.png'));
  assert.ok(String(chart.file).startsWith(state + path.sep), `the copy is under the host's state directory: ${String(chart.file)}`);
  await rm(path.join(root, 'chart.png'));
  await symlink(path.join(elsewhere, 'credentials.json'), path.join(root, 'chart.png'));
  assert.deepEqual(await readFile(String(chart.file)), PNG);
  // Owner-only, like the rest of the daemon's state.
  assert.equal((await stat(String(chart.file))).mode & 0o777, 0o600);
  assert.equal((await stat(path.dirname(String(chart.file)))).mode & 0o777, 0o700);
});

test('fs.share refuses on a host that gives it no state directory, naming what is missing', async () => {
  const root = await newRoot();
  await writeFile(path.join(root, 'chart.png'), PNG);
  const tools = await registryFor({ roots: [root] }, undefined, null);

  await assert.rejects(share(tools, { path: 'chart.png' }), /no plugin state directory/);
});

test('fs.share clears copies older than a week when it makes a new one, and keeps newer ones', async () => {
  const root = await newRoot();
  await writeFile(path.join(root, 'chart.png'), PNG);
  const state = await newRoot('stratus-fs-share-state-');
  const day = 24 * 60 * 60 * 1000;
  const old = path.join(state, 'shared', `${Date.now() - 8 * day}-old`);
  const recent = path.join(state, 'shared', `${Date.now() - day}-recent`);
  const unrelated = path.join(state, 'shared', 'not-a-copy');
  for (const dir of [old, recent, unrelated]) {
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'chart.png'), PNG);
  }
  const tools = await registryFor({ roots: [root] }, undefined, stateDirectoryAt(state));

  await share(tools, { path: 'chart.png' });
  const left = await readdir(path.join(state, 'shared'));
  assert.ok(!left.includes(path.basename(old)), 'the week-old copy is gone');
  assert.ok(left.includes(path.basename(recent)), 'a day-old copy stays');
  assert.ok(left.includes('not-a-copy'), 'a name that is not one of its copies is left alone');
  assert.equal(left.length, 3, 'the new copy is there too');
});

const MB = 1024 * 1024;

/** A copy as fs.share leaves one, `ageMs` old, of `bytes` (sparse, so nothing that big is written). */
const plantCopy = async (state: string, ageMs: number, bytes: number, tag: string): Promise<string> => {
  const holder = path.join(state, 'shared', `${Date.now() - ageMs}-${tag}`);
  await mkdir(holder, { recursive: true });
  const handle = await open(path.join(holder, 'old.bin'), 'w');
  await handle.truncate(bytes);
  await handle.close();
  return path.basename(holder);
};

test('fs.share keeps at most 256 MB of copies, making room by dropping the oldest ones whose upload is long done', async () => {
  const root = await newRoot();
  await writeFile(path.join(root, 'chart.png'), PNG);
  const state = await newRoot('stratus-fs-share-state-');
  const dayOld = await plantCopy(state, 24 * 60 * 60 * 1000, 200 * MB, 'day');
  const hourOld = await plantCopy(state, 60 * 60 * 1000, 50 * MB, 'hour');
  const fresh = await plantCopy(state, 60 * 1000, 10 * MB, 'fresh');
  const tools = await registryFor({ roots: [root] }, undefined, stateDirectoryAt(state));

  await share(tools, { path: 'chart.png' });
  const left = await readdir(path.join(state, 'shared'));
  assert.ok(!left.includes(dayOld), 'the oldest copy made room');
  assert.ok(left.includes(hourOld), 'only as much as needed went');
  assert.ok(left.includes(fresh));
  assert.equal(left.length, 3);
});

test('fs.share refuses when copies too recent to drop already fill the 256 MB, rather than growing past it', async () => {
  const root = await newRoot();
  await writeFile(path.join(root, 'chart.png'), PNG);
  const state = await newRoot('stratus-fs-share-state-');
  await plantCopy(state, 60 * 1000, 250 * MB, 'fresh-a');
  await plantCopy(state, 30 * 1000, 6 * MB, 'fresh-b');
  const tools = await registryFor({ roots: [root] }, undefined, stateDirectoryAt(state));

  await assert.rejects(share(tools, { path: 'chart.png' }), /shared in the last 10 minutes already take 256\.0 MB of the 256 MB/);
  assert.equal((await readdir(path.join(state, 'shared'))).length, 2, 'no copy was written');
});

test('fs.share keeps at most 1,000 copies, dropping the oldest to make room', async () => {
  const root = await newRoot();
  await writeFile(path.join(root, 'chart.png'), PNG);
  const state = await newRoot('stratus-fs-share-state-');
  const names: string[] = [];
  for (let i = 0; i < 1000; i += 1) {
    names.push(await plantCopy(state, 2 * 60 * 60 * 1000 - i * 1000, 1, `n${i}`));
  }
  const tools = await registryFor({ roots: [root] }, undefined, stateDirectoryAt(state));

  await share(tools, { path: 'chart.png' });
  const left = await readdir(path.join(state, 'shared'));
  assert.equal(left.length, 1000);
  assert.ok(!left.includes(names[0] as string), 'the oldest went');
  assert.ok(left.includes(names[1] as string));
});

test('fs.share is safe, since it reaches only the conversation the reply goes to, and is not run alongside other calls', async () => {
  const tools = await registryFor({ roots: [os.tmpdir()] });
  const tool = tools.get('fs.share');
  assert.ok(tool, 'fs.share is registered');
  assert.equal(tool.risk, 'safe');
  // Left undeclared so two shares in one response upload in the order
  // they were called.
  assert.notEqual(tool.readOnly, true);
});

test('fs.share refuses a path outside every root, and the refusal says so', async () => {
  const root = await newRoot();
  const elsewhere = await newRoot('stratus-fs-share-elsewhere-');
  await writeFile(path.join(elsewhere, 'secret.pdf'), PDF);
  const tools = await registryFor({ roots: [root] });

  await assert.rejects(share(tools, { path: path.join(elsewhere, 'secret.pdf') }), /outside every root this agent may reach/);
  await assert.rejects(share(tools, { path: '../' + path.basename(elsewhere) + '/secret.pdf' }), /outside every root this agent may reach/);
});

test('fs.share refuses a symlink inside the root that points outside it', async () => {
  const root = await newRoot();
  const elsewhere = await newRoot('stratus-fs-share-elsewhere-');
  await writeFile(path.join(elsewhere, 'secret.png'), PNG);
  await symlink(path.join(elsewhere, 'secret.png'), path.join(root, 'innocent.png'));
  const tools = await registryFor({ roots: [root] });

  await assert.rejects(share(tools, { path: 'innocent.png' }), /outside every root this agent may reach/);
});

test('fs.share refuses what the host protects, whatever the roots allow', async () => {
  const home = await newRoot('stratus-fs-share-home-');
  const stratus = path.join(home, '.stratus');
  const workspace = path.join(stratus, 'agents', 'ava', 'workspace');
  await mkdir(workspace, { recursive: true });
  const credentials = path.join(stratus, 'credentials.json');
  await writeFile(credentials, '{"anthropic":{"api_key":"sk-ant-share-test"}}');
  await writeFile(path.join(workspace, 'chart.png'), PNG);
  const protectedPaths: ProtectedPaths = { all: async () => [stratus, credentials], exempt: async () => [workspace] };
  const tools = await registryFor({ roots: [home] }, protectedPaths);

  await assert.rejects(share(tools, { path: credentials }), /Stratus keeps from every agent/);
  // The agent's own workspace is exempt, which is where its files are made.
  const chart = await share(tools, { path: path.join(workspace, 'chart.png') });
  assert.deepEqual(await readFile(String(chart.file)), PNG);
});

test('fs.share refuses a directory, a missing file, and an empty one, each with a reason an agent can act on', async () => {
  const root = await newRoot();
  await mkdir(path.join(root, 'out'));
  await writeFile(path.join(root, 'empty.csv'), '');
  const tools = await registryFor({ roots: [root] });

  await assert.rejects(share(tools, { path: 'out' }), /out is a directory/);
  await assert.rejects(share(tools, { path: 'nope.pdf' }), /No such file or directory: nope\.pdf/);
  await assert.rejects(share(tools, { path: 'empty.csv' }), /empty\.csv is empty/);
  await assert.rejects(share(tools, {}), /path is required/);
});

test('fs.share refuses a file over the size cap rather than handing the channel something it cannot send', async () => {
  const root = await newRoot();
  const big = path.join(root, 'huge.bin');
  // Sparse: the size is what is checked, so no 50 MB is written.
  const handle = await open(big, 'w');
  await handle.truncate(50 * 1024 * 1024 + 1);
  await handle.close();
  const tools = await registryFor({ roots: [root] });

  await assert.rejects(share(tools, { path: 'huge.bin' }), /huge\.bin is 50\.0 MB, over the 50 MB a shared file may be/);
});

test('fs.share uses the calling agent’s roots, not another agent’s', async () => {
  const ava = await newRoot('stratus-fs-share-ava-');
  const juno = await newRoot('stratus-fs-share-juno-');
  await writeFile(path.join(juno, 'plan.pdf'), PDF);
  const tools = await registryFor({ agents: { ava: { roots: [ava] }, juno: { roots: [juno] } } });

  await assert.rejects(share(tools, { path: path.join(juno, 'plan.pdf') }, sessionFor('ava')), /outside every root this agent may reach/);
  const shared = await share(tools, { path: path.join(juno, 'plan.pdf') }, sessionFor('juno'));
  assert.deepEqual(await readFile(String(shared.file)), PDF);
});
