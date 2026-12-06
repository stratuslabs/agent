import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, open, realpath, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  filePathsOf,
  ToolRegistry,
  type JsonObject,
  type ProtectedPaths,
  type Session,
  type Tool,
} from '@stratusagent/core';

import { createFsPlugin } from '../src/index.ts';

const registryFor = async (config: JsonObject, protectedPaths?: ProtectedPaths): Promise<ToolRegistry> => {
  const tools = new ToolRegistry();
  await createFsPlugin(config).setup({
    bus: { emit: async () => undefined, subscribe: () => () => undefined } as never,
    tools,
    ...(protectedPaths !== undefined ? { protectedPaths } : {}),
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
  assert.equal(chart.file, path.join(root, 'out', 'chart.png'));
  assert.equal(chart.path, path.join('out', 'chart.png'));
  assert.equal(chart.bytes, PNG.length);
  // The convention every channel reads: an ok result whose output names
  // `file` is uploaded into the turn's thread.
  assert.deepEqual(filePathsOf({ ok: true, output: chart }), [path.join(root, 'out', 'chart.png')]);

  const report = await share(tools, { path: path.join(root, 'report.pdf') });
  assert.deepEqual(filePathsOf({ ok: true, output: report }), [path.join(root, 'report.pdf')]);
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
  assert.equal(chart.file, path.join(workspace, 'chart.png'));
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
  assert.equal(shared.file, path.join(juno, 'plan.pdf'));
});
