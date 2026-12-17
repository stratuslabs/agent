import test from 'node:test';
import assert from 'node:assert/strict';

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

import {
  CANCEL_TASK_TOOL_NAME,
  CHANNEL_ARCHIVE_TOOL_NAME,
  CHANNEL_CREATE_TOOL_NAME,
  CHANNEL_INVITE_TOOL_NAME,
  CHANNEL_JOIN_TOOL_NAME,
  createChannelArchiveTool,
  createChannelCreateTool,
  createChannelInviteTool,
  createChannelJoinTool,
  createMessageReadTool,
  createMessageSendTool,
  createTaskTools,
  DELEGATED_BY_METADATA_KEY,
  DELEGATED_SESSION_ID_MARKER,
  MESSAGE_READ_TOOL_NAME,
  MESSAGE_SEND_TOOL_NAME,
} from '../src/index.ts';

/**
 * Sending, reading, channel and task-stopping calls are gated, so a person
 * may be asked first. A call the tool is bound to refuse for its input
 * alone must be answered before that question, not after the person said
 * yes: a yes to a call that then fails is a wasted ask, and the fixed call
 * that follows asks them again.
 */

interface Reached {
  tools: Tool[];
  reached: string[];
}

const reachingTools = (): Reached => {
  const reached: string[] = [];
  const tools: Tool[] = [
    createMessageSendTool(async ({ destination }) => {
      reached.push(`send:${destination.to}`);
      return { id: '1.1' };
    }),
    createMessageReadTool(async ({ source }) => {
      reached.push(`read:${source.to}`);
      return { messages: [], more: false };
    }),
    createChannelCreateTool(async ({ name }) => {
      reached.push(`create:${name}`);
      return { conversation: 'C9', name, invited: [], notInvited: [], notSet: [] };
    }),
    createChannelJoinTool(async ({ conversation }) => {
      reached.push(`join:${conversation}`);
      return { conversation, alreadyMember: false };
    }),
    createChannelInviteTool(async ({ conversation, invite }) => {
      reached.push(`invite:${conversation}`);
      return { invited: invite, notInvited: [] };
    }),
    createChannelArchiveTool(async ({ conversation }) => {
      reached.push(`archive:${conversation}`);
      return { conversation, alreadyArchived: false };
    }),
    ...createTaskTools({
      async list() {
        return [];
      },
      async cancel(taskId) {
        reached.push(`cancel:${taskId}`);
        return { kind: 'stopping', status: 'running' };
      },
      async message() {
        return { kind: 'missing' };
      },
    }).filter((tool) => tool.name === CANCEL_TASK_TOOL_NAME),
  ];
  return { tools, reached };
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

const call = (id: string, toolName: string, input: JsonObject): ToolCall => ({ id, toolName, input });
const slack = (to: string): JsonObject => ({ channel: 'slack', to });

// Each passes the tool's schema (types and required keys), so only the
// tool's own checks can tell it will be refused.
const BAD_CALLS: ToolCall[] = [
  call('send-blank-to', MESSAGE_SEND_TOOL_NAME, { destination: slack('  '), text: 'hi' }),
  call('send-blank-text', MESSAGE_SEND_TOOL_NAME, { destination: slack('C1'), text: '   ' }),
  call('send-blank-thread', MESSAGE_SEND_TOOL_NAME, { destination: slack('C1'), text: 'hi', thread: ' ' }),
  call('send-thread-and-top', MESSAGE_SEND_TOOL_NAME, { destination: slack('C1'), text: 'hi', thread: '1.2', topLevel: true }),
  call('read-blank-channel', MESSAGE_READ_TOOL_NAME, { source: { channel: ' ', to: 'C1' } }),
  call('read-blank-thread', MESSAGE_READ_TOOL_NAME, { source: slack('C1'), thread: '  ' }),
  call('read-blank-after', MESSAGE_READ_TOOL_NAME, { source: slack('C1'), thread: '1.2', after: '' }),
  call('read-blank-before', MESSAGE_READ_TOOL_NAME, { source: slack('C1'), before: ' ' }),
  call('create-blank-channel', CHANNEL_CREATE_TOOL_NAME, { channel: ' ', name: 'room' }),
  call('create-blank-name', CHANNEL_CREATE_TOOL_NAME, { channel: 'slack', name: '  ' }),
  call('create-blank-invitee', CHANNEL_CREATE_TOOL_NAME, { channel: 'slack', name: 'room', invite: ['U1', ' '] }),
  call('join-blank-conversation', CHANNEL_JOIN_TOOL_NAME, { channel: 'slack', conversation: ' ' }),
  call('invite-nobody', CHANNEL_INVITE_TOOL_NAME, { channel: 'slack', conversation: 'C1', invite: [] }),
  call('invite-blank-invitee', CHANNEL_INVITE_TOOL_NAME, { channel: 'slack', conversation: 'C1', invite: [' '] }),
  call('invite-blank-conversation', CHANNEL_INVITE_TOOL_NAME, { channel: 'slack', conversation: '  ', invite: ['U1'] }),
  call('archive-blank-conversation', CHANNEL_ARCHIVE_TOOL_NAME, { channel: 'slack', conversation: ' ' }),
  call('cancel-blank-task', CANCEL_TASK_TOOL_NAME, { task: '  ' }),
];

const GOOD_CALLS: ToolCall[] = [
  call('send-good', MESSAGE_SEND_TOOL_NAME, { destination: slack('C1'), text: 'hi', thread: '1.2' }),
  call('read-good', MESSAGE_READ_TOOL_NAME, { source: slack('C1'), thread: '1.2', after: '1.3' }),
  call('create-good', CHANNEL_CREATE_TOOL_NAME, { channel: 'slack', name: 'room', invite: ['U1'] }),
  call('join-good', CHANNEL_JOIN_TOOL_NAME, { channel: 'slack', conversation: 'C2' }),
  call('invite-good', CHANNEL_INVITE_TOOL_NAME, { channel: 'slack', conversation: 'C2', invite: ['U1'] }),
  call('archive-good', CHANNEL_ARCHIVE_TOOL_NAME, { channel: 'slack', conversation: 'C9' }),
  call('cancel-good', CANCEL_TASK_TOOL_NAME, { task: 't_1' }),
];

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Execute's own refusal of a call, or undefined when it doesn't refuse. */
const executeRefusal = async (tool: Tool, input: JsonObject, session: Session): Promise<string | undefined> => {
  try {
    await tool.execute(input, session);
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
};

const run = async (calls: ToolCall[], metadata?: JsonObject, sessionId = 's-1') => {
  const { tools: list, reached } = reachingTools();
  const tools = new ToolRegistry();
  for (const tool of list) {
    tools.register(tool);
  }
  const asked: string[] = [];
  const runner = new AgentRunner({
    provider: scripted(calls),
    tools,
    store: new InMemorySessionStore(),
    approvals: { approve: async ({ call: asking }) => { asked.push(asking.id); return true; } },
  });
  await runner.initialize();
  const session = await runner.run({
    sessionId,
    agent: { id: 'ava', name: 'Ava', tools: ['*'] },
    userMessage: 'go',
    ...(metadata !== undefined ? { metadata } : {}),
  });
  return { session, asked, reached };
};

test('a gated call its tool would refuse for its input is answered before anyone is asked, with the same reason', async () => {
  const { session, asked, reached } = await run([...BAD_CALLS, ...GOOD_CALLS]);

  assert.deepEqual(asked, GOOD_CALLS.map((good) => good.id), 'only the calls that can run were put to a person');
  assert.equal(reached.length, GOOD_CALLS.length, 'every good call reached its host, and no bad one did');

  // The early answer is execute's own refusal, word for word.
  const direct = new Map(reachingTools().tools.map((tool) => [tool.name, tool]));
  for (const bad of BAD_CALLS) {
    const result = session.messages.find((message) => message.toolResult?.callId === bad.id)?.toolResult;
    assert.equal(result?.ok, false, `${bad.id} was not refused`);
    const thrown = await executeRefusal(direct.get(bad.toolName)!, bad.input, session);
    assert.ok(thrown, `${bad.id}: execute no longer refuses it, so the early answer has no backstop`);
    assert.match(String(result?.error), new RegExp(escape(thrown)), `${bad.id}: a different reason`);
  }
});

test('a delegated session is told it can\'t stop a background task before anyone is asked', async () => {
  const sessionId = `s-parent${DELEGATED_SESSION_ID_MARKER}w1`;
  const { session, asked, reached } = await run(
    [call('cancel-from-worker', CANCEL_TASK_TOOL_NAME, { task: 't_1' })],
    { [DELEGATED_BY_METADATA_KEY]: 'boss' },
    sessionId,
  );
  assert.deepEqual(asked, []);
  assert.deepEqual(reached, []);
  const result = session.messages.find((message) => message.toolResult?.callId === 'cancel-from-worker')?.toolResult;
  assert.equal(result?.ok, false);
  assert.match(String(result?.error), /A delegated session can't cancel background tasks/);
});

test('an unknown task id is still the host\'s to answer, after the approval', async () => {
  // Whether a task exists is the host's lookup at the time it runs; the
  // early answer covers only what the call's own input and session say.
  const { asked } = await run([call('cancel-unknown', CANCEL_TASK_TOOL_NAME, { task: 't_404' })]);
  assert.deepEqual(asked, ['cancel-unknown']);
});

test('with a host refusal hook as well, a malformed read gets its own refusal and never reaches the hook', async () => {
  const hooked: string[] = [];
  const tool = createMessageReadTool(async () => ({ messages: [], more: false }), {
    refusalFor: async ({ source }) => {
      hooked.push(source.to);
      return source.to === 'D1' ? 'not a DM' : undefined;
    },
  });
  const session = { id: 's-3', agent: { id: 'ava', name: 'Ava' }, status: 'running', messages: [], createdAt: '', updatedAt: '' } as Session;
  assert.equal(
    await tool.refusalFor!({ source: slack('C1'), thread: ' ' }, session),
    'message.read: "thread" must be a non-empty string when given.',
  );
  assert.equal(await tool.refusalFor!({ source: slack('D1') }, session), 'not a DM');
  assert.equal(await tool.refusalFor!({ source: slack('C1') }, session), undefined);
  assert.deepEqual(hooked, ['D1', 'C1'], 'the hook saw only the well-formed reads');
});
