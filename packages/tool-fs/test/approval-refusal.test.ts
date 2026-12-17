import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  AgentRunner,
  InMemorySessionStore,
  ToolRegistry,
  type JsonObject,
  type ModelProvider,
  type ProviderResponse,
  type Session,
  type Tool,
  type ToolCall,
} from '@stratusagent/core';

import { createFsPlugin } from '../src/index.ts';

/**
 * fs.write and fs.move are gated, so a person is asked first. A call the
 * tool is bound to refuse whatever anyone approves (a path outside the
 * agent's roots, one the host protects) must be answered before that
 * question, with the tool's own reason: a yes to a call that then fails is
 * a wasted ask, and the fixed call that follows asks again.
 */

const registryFor = async (config: JsonObject, protectedPaths: string[] = []): Promise<ToolRegistry> => {
  const tools = new ToolRegistry();
  await createFsPlugin(config).setup({
    bus: { emit: async () => undefined, subscribe: () => () => undefined } as never,
    tools,
    protectedPaths: { all: async () => protectedPaths, exempt: async () => [] },
  } as never);
  return tools;
};

const scripted = (calls: ToolCall[]): ModelProvider => {
  let turn = 0;
  return {
    name: 'scripted',
    async generate(): Promise<ProviderResponse> {
      const call = calls[turn];
      turn += 1;
      return call === undefined
        ? { parts: [{ type: 'text', text: 'done' }] }
        : { parts: [{ type: 'tool-call', call }] };
    },
  };
};

const layout = async () => {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-refusal-')));
  const root = path.join(base, 'notes');
  const outside = path.join(base, 'elsewhere');
  const guarded = path.join(root, 'guarded');
  await mkdir(root, { recursive: true });
  await mkdir(outside, { recursive: true });
  await mkdir(guarded, { recursive: true });
  await writeFile(path.join(root, 'here.md'), 'here\n');
  await writeFile(path.join(root, 'there.md'), 'there\n');
  await writeFile(path.join(outside, 'away.md'), 'away\n');
  await writeFile(path.join(guarded, 'secret.json'), '{}\n');
  return { base, root, outside, guarded };
};

const call = (id: string, toolName: string, input: JsonObject): ToolCall => ({ id, toolName, input });

test('an fs.write or fs.move the tool would refuse is answered before anyone is asked, with the same reason', async () => {
  const { base, root, outside, guarded } = await layout();
  const config = { roots: [root], workspaceRoot: path.join(base, 'workspaces') };
  const tools = await registryFor(config, [guarded]);

  const bad = [
    call('write-outside', 'fs.write', { path: path.join(outside, 'new.md'), content: 'x' }),
    call('write-dotdot', 'fs.write', { path: '../elsewhere/new.md', content: 'x' }),
    call('write-protected', 'fs.write', { path: path.join(guarded, 'secret.json'), content: 'x' }),
    call('write-empty-path', 'fs.write', { path: '', content: 'x' }),
    call('move-from-outside', 'fs.move', { from: path.join(outside, 'away.md'), to: path.join(root, 'away.md') }),
    call('move-to-outside', 'fs.move', { from: path.join(root, 'there.md'), to: path.join(outside, 'there.md') }),
    call('move-protected', 'fs.move', { from: path.join(guarded, 'secret.json'), to: path.join(root, 'secret.json') }),
  ];
  const good = [
    call('write-inside', 'fs.write', { path: path.join(root, 'new.md'), content: 'new\n' }),
    call('move-inside', 'fs.move', { from: path.join(root, 'here.md'), to: path.join(root, 'moved.md') }),
  ];

  const asked: string[] = [];
  const runner = new AgentRunner({
    provider: scripted([...bad, ...good]),
    tools,
    store: new InMemorySessionStore(),
    approvals: { approve: async ({ call: asking }) => { asked.push(asking.id); return true; } },
  });
  await runner.initialize();
  const session = await runner.run({ sessionId: 's-1', agent: { id: 'ava', name: 'Ava', tools: ['*'] }, userMessage: 'file them' });

  assert.deepEqual(asked, good.map((entry) => entry.id), 'only the calls that can run were put to a person');
  assert.equal(await readFile(path.join(root, 'new.md'), 'utf8'), 'new\n');
  assert.equal(await readFile(path.join(root, 'moved.md'), 'utf8'), 'here\n');
  assert.equal(await readFile(path.join(outside, 'away.md'), 'utf8'), 'away\n', 'nothing outside the roots moved');
  assert.equal(await readFile(path.join(root, 'there.md'), 'utf8'), 'there\n');

  // The early answer is execute's own refusal, word for word, and execute
  // still refuses the same call on its own (the hook is not the boundary).
  const fresh = await registryFor(config, [guarded]);
  for (const entry of bad) {
    const result = session.messages.find((message) => message.toolResult?.callId === entry.id)?.toolResult;
    assert.equal(result?.ok, false, `${entry.id} was not refused`);
    let thrown: string | undefined;
    try {
      await (fresh.get(entry.toolName) as Tool).execute(entry.input, session as Session);
    } catch (error) {
      thrown = (error as Error).message;
    }
    assert.ok(thrown, `${entry.id}: execute no longer refuses it, so the early answer has no backstop`);
    assert.equal(String(result?.error), thrown, `${entry.id}: a different reason`);
  }
});

test('a lookup that fails for another reason answers nothing, and the call is asked about as before', async () => {
  const { base, root } = await layout();
  const tools = await registryFor({ roots: [root], workspaceRoot: path.join(base, 'workspaces') });
  const session = { id: 's-2', agent: { id: 'ava', name: 'Ava' }, status: 'running', messages: [], createdAt: '', updatedAt: '' } as Session;
  // Moving a file that is not there is execute's to say: it may be there by
  // the time a person answers.
  const move = tools.get('fs.move') as Tool;
  assert.equal(await move.refusalFor?.({ from: path.join(root, 'later.md'), to: path.join(root, 'b.md') }, session), undefined);
  const write = tools.get('fs.write') as Tool;
  assert.equal(await write.refusalFor?.({ path: path.join(root, 'fine.md'), content: 'x' }, session), undefined);
});
