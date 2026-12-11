// Every tool Stratus ships says what a call is doing in its own words
// (`Tool.activity`), so a channel never falls back to a raw tool name for
// one of ours. A plugin someone else writes may leave them off and reads
// "using <tool name>"; ours don't.
import './home-guard.ts';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createChannelArchiveTool,
  createChannelCreateTool,
  createChannelInviteTool,
  createChannelJoinTool,
  createCredentialRequestTool,
  createDelegateTool,
  createForgetTool,
  createMemoryPassTools,
  createMessageReadTool,
  createMessageSayTool,
  createMessageSendTool,
  createPinTool,
  createRecallTool,
  createRememberTool,
  createScheduleTools,
  createTaskTools,
} from '@stratusagent/agents';
import {
  ACTIVITY_MAX_CHARS,
  createSkillReadTool,
  SkillRegistry,
  type PluginContext,
  type Tool,
} from '@stratusagent/core';
import { createDemoTool } from '@stratusagent/state';
import { createBrowserPlugin } from '@stratusagent/tool-browser';
import { createFsPlugin } from '@stratusagent/tool-fs';
import { createShellPlugin } from '@stratusagent/tool-shell';
import { createWebPlugin } from '@stratusagent/tool-web';

/** Stands in for every callback and store: building a tool never calls them. */
const unused = new Proxy({}, {
  get: () => {
    throw new Error('building a tool called its host');
  },
}) as never;

const shippedTools = async (): Promise<Tool[]> => {
  const tools: Tool[] = [];
  const context = { tools: { register: (tool: Tool) => tools.push(tool) } } as unknown as PluginContext;
  for (const plugin of [createWebPlugin(), createFsPlugin(), createShellPlugin(), createBrowserPlugin()]) {
    await plugin.setup?.(context);
  }
  const pass = createMemoryPassTools(unused, { passId: 'p1', kind: 'save', trust: 'agent' });
  tools.push(
    pass.recall,
    pass.remember,
    createChannelArchiveTool(unused),
    createChannelCreateTool(unused),
    createChannelInviteTool(unused),
    createChannelJoinTool(unused),
    createCredentialRequestTool(unused),
    createDelegateTool({ registry: unused, runner: unused }),
    createForgetTool(unused),
    createMessageReadTool(unused),
    createMessageSayTool(unused),
    createMessageSendTool(unused),
    createPinTool(unused),
    createRecallTool(unused),
    createRememberTool(unused),
    ...createScheduleTools(unused),
    ...createTaskTools(unused),
    createSkillReadTool(new SkillRegistry()),
    createDemoTool(),
  );
  return tools;
};

test('every tool Stratus ships says what a call is doing, in words a channel can frame', async () => {
  const tools = await shippedTools();
  assert.ok(tools.length >= 35, `found only ${tools.length} tools`);
  for (const tool of tools) {
    const words = tool.activity;
    assert.equal(typeof words, 'string', `${tool.name} has no activity words`);
    assert.ok(words!.length > 0 && words!.length <= ACTIVITY_MAX_CHARS, `${tool.name}: "${words}"`);
    assert.equal(words, words!.toLowerCase(), `${tool.name}: "${words}" is not lowercase`);
    assert.match(words!, /^[a-z][a-z ]*[a-z]$/, `${tool.name}: "${words}" has punctuation or extra spaces`);
  }
});
