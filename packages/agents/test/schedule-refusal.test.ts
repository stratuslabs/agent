import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AgentRunner,
  InMemorySessionStore,
  ToolRegistry,
  type ExecutionContext,
  type JsonObject,
  type ModelProvider,
  type ProviderResponse,
  type Session,
  type ToolCall,
} from '@stratusagent/core';

import {
  createScheduleTools,
  SCHEDULE_AT_TOOL_NAME,
  SCHEDULE_EVERY_TOOL_NAME,
  SCHEDULE_ON_TOOL_NAME,
  type ScheduleCreateInput,
  type SchedulerHandle,
} from '../src/index.ts';

/**
 * Creating a schedule is gated, so a person is asked first. A call the
 * tool is bound to refuse must be answered before that question, not after
 * the person said yes: a yes to a call that then fails is a wasted ask, and
 * the fixed call that follows asks them again.
 */

const handle = (): SchedulerHandle & { created: ScheduleCreateInput[] } => {
  const created: ScheduleCreateInput[] = [];
  return {
    created,
    async create(input) {
      created.push(input);
      return {
        id: `sched-${created.length}`,
        agentId: input.agentId,
        cadence: input.cadence,
        prompt: input.prompt,
        createdAt: new Date().toISOString(),
        nextFireAt: new Date(Date.now() + 60_000).toISOString(),
      };
    },
    async list() {
      return [];
    },
    async cancel() {
      return false;
    },
    async extend() {
      return undefined;
    },
  };
};

const inAnHour = (): string => new Date(Date.now() + 3_600_000).toISOString();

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

const at = (id: string, input: JsonObject): ToolCall => ({ id, toolName: SCHEDULE_AT_TOOL_NAME, input });
const every = (id: string, input: JsonObject): ToolCall => ({ id, toolName: SCHEDULE_EVERY_TOOL_NAME, input });
const on = (id: string, input: JsonObject): ToolCall => ({ id, toolName: SCHEDULE_ON_TOOL_NAME, input });

const BAD_CALLS: ToolCall[] = [
  at('at-past', { at: '2020-01-01T09:00:00Z', prompt: 'remind me' }),
  at('at-not-a-time', { at: 'tomorrow at 9', prompt: 'remind me' }),
  at('at-date-only', { at: '2031-03-01', prompt: 'remind me' }),
  at('at-no-such-day', { at: '2031-02-30T09:00:00', prompt: 'remind me' }),
  at('at-empty-prompt', { at: inAnHour(), prompt: '   ' }),
  at('at-blank-destination', { at: inAnHour(), prompt: 'remind me', destination: { channel: 'slack', to: '  ' } }),
  at('at-thread-and-top', { at: inAnHour(), prompt: 'remind me', destination: { channel: 'slack', to: 'C1', thread: '1.2' }, topLevel: true }),
  every('every-both', { every: '1h', cron: '0 9 * * *', prompt: 'check in' }),
  every('every-bad-interval', { every: '1w', prompt: 'check in' }),
  every('every-bad-cron', { cron: '0 25 * * *', prompt: 'check in' }),
  on('on-no-source', { source: ' ', filter: { exact: { type: 'x' } }, prompt: 'react' }),
  on('on-bad-quiet-hours', { source: 'github', filter: { exact: { type: 'x' } }, prompt: 'react', quietHours: { from: '25:00', to: '07:00', timeZone: 'America/New_York' } }),
  on('on-bad-filter', { source: 'github', filter: { exact: {} }, prompt: 'react' }),
  on('on-bad-rate', { source: 'github', filter: { exact: { type: 'x' } }, prompt: 'react', maxPerHour: 500 }),
];

const GOOD_CALLS: ToolCall[] = [
  at('at-good', { at: inAnHour(), prompt: 'remind me' }),
  every('every-good', { every: '1h', prompt: 'check in' }),
  on('on-good', { source: 'github', filter: { exact: { type: 'x' } }, prompt: 'react' }),
];

test('a schedule call its tool would refuse is answered before anyone is asked, with the same reason', async () => {
  const scheduler = handle();
  const tools = new ToolRegistry();
  for (const tool of createScheduleTools(scheduler)) {
    tools.register(tool);
  }
  const asked: string[] = [];
  const runner = new AgentRunner({
    provider: scripted([...BAD_CALLS, ...GOOD_CALLS]),
    tools,
    store: new InMemorySessionStore(),
    approvals: { approve: async ({ call }) => { asked.push(call.id); return true; } },
  });
  await runner.initialize();
  const session = await runner.run({ sessionId: 's-1', agent: { id: 'ava', name: 'Ava', tools: ['*'] }, userMessage: 'set them' });

  assert.deepEqual(asked, GOOD_CALLS.map((call) => call.id), 'only the calls that can run were put to a person');
  assert.equal(scheduler.created.length, GOOD_CALLS.length);

  // The early answer is execute's own refusal, word for word.
  const direct = new Map(createScheduleTools(handle()).map((tool) => [tool.name, tool]));
  const sessionStub = session as Session;
  for (const call of BAD_CALLS) {
    const result = session.messages.find((message) => message.toolResult?.callId === call.id)?.toolResult;
    assert.equal(result?.ok, false, `${call.id} was not refused`);
    let thrown: string | undefined;
    try {
      await direct.get(call.toolName)!.execute(call.input, sessionStub);
    } catch (error) {
      thrown = (error as Error).message;
    }
    assert.ok(thrown, `${call.id}: execute no longer refuses it, so the early answer has no backstop`);
    assert.match(String(result?.error), new RegExp(thrown.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `${call.id}: a different reason`);
  }
});

test('a one-shot whose time passes while the call waits for a person says so', async () => {
  const scheduler = handle();
  const tool = createScheduleTools(scheduler).find((candidate) => candidate.name === SCHEDULE_AT_TOOL_NAME)!;
  const session = { id: 's-2', agent: { id: 'ava', name: 'Ava' }, status: 'running', messages: [], createdAt: '', updatedAt: '' } as Session;
  const soon = new Date(Date.now() + 500).toISOString();
  const input = { at: soon, prompt: 'remind me' };
  assert.equal(await tool.refusalFor?.(input, session), undefined, 'still ahead when asked');
  await new Promise((resolve) => setTimeout(resolve, 600));
  const approved: ExecutionContext = { approvedBy: 'U123' };
  await assert.rejects(
    () => tool.execute(input, session, approved),
    (error: Error) => /passed while/.test(error.message) && error.message.includes(soon) && /Nothing was scheduled/.test(error.message),
  );
  assert.equal(scheduler.created.length, 0);
});
