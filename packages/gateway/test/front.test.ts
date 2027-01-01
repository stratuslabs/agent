import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { FRONT_NOTE, latestTurnReply, turnHandedOff, type StratusEvent } from '@stratusagent/core';
import { FRONT_MAX_STEPS, frontToolEntries } from '@stratusagent/agents';
import { createPermissionPolicy } from '@stratusagent/permissions';
import { fleetDbPath } from '@stratusagent/state';
import {
  createGateway,
  SqliteScheduleStore,
  type ApprovalTransport,
  type GatewayChannelAdapter,
} from '../src/index.ts';
import { until } from './until.ts';

/*
 * A soul's `front:` (the conversation side of an agent): the turns a person
 * is waiting on run with the front's tools, on the agent's own model, and
 * everything else keeps the agent's own tools. Driven through an
 * OpenAI-compatible fake, so each request says which model it asked for and
 * which tools it offered.
 */

interface CapturedRequest {
  model: string;
  messages: Array<{ role: string; content: string | null; tool_call_id?: string }>;
  tools?: Array<{ function: { name: string } }>;
}

const reply = (message: Record<string, unknown>): Response =>
  new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', ...message } }] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

const text = (content: string): Response => reply({ content });

const toolCall = (id: string, name: string, input: Record<string, unknown>): Response =>
  reply({ content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(input) } }] });

const wire = (name: string): string => name.replace(/[^a-zA-Z0-9_-]/g, '_');

const toolsOf = (request: CapturedRequest | undefined): string[] =>
  (request?.tools ?? []).map((tool) => tool.function.name).sort();

const systemOf = (request: CapturedRequest | undefined): string =>
  (request?.messages ?? []).filter((message) => message.role === 'system').map((message) => message.content).join('\n');

const rawLastUserOf = (request: CapturedRequest): string =>
  [...request.messages].reverse().find((message) => message.role === 'user')?.content ?? '';

/** What the newest user message said, without the time a turn's message opens on. */
const lastUserOf = (request: CapturedRequest): string => rawLastUserOf(request).replace(/^\(sent [^)\n]*\)\n/, '');

const homeWith = async (soul: string): Promise<string> => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'stratus-gw-front-'));
  const agentsDir = path.join(home, '.stratus', 'agents');
  await mkdir(agentsDir, { recursive: true });
  await writeFile(path.join(agentsDir, 'ava.md'), soul);
  return home;
};

const AVA_WITH_FRONT = [
  '---', 'name: Ava', 'id: ava', 'provider: openai', 'model: main-model', 'tools: ["*"]',
  'front:', '---', '', 'You are Ava.', '',
].join('\n');

/** A front: block written for a build where the front named its own model. */
const AVA_WITH_OLD_FRONT = [
  '---', 'name: Ava', 'id: ava', 'provider: openai', 'model: main-model', 'tools: ["*"]',
  'front:', '  model: front-model', '  provider: anthropic', '---', '', 'You are Ava.', '',
].join('\n');

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

const deferred = (): Deferred => {
  let resolve!: () => void;
  const promise = new Promise<void>((resolver) => {
    resolve = resolver;
  });
  return { promise, resolve };
};

/** The gate, bounded: a regression fails here instead of hanging the suite. */
const within = async (gate: Deferred, what: string, ms = 5_000): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      gate.promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

test('with front: set, a DM turn runs on the agent\'s own model with only the front tools, and is told it is the front', async () => {
  const home = await homeWith(AVA_WITH_FRONT);
  const captured: CapturedRequest[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    captured.push(JSON.parse(String(init?.body)) as CapturedRequest);
    return text('9:30, the DG block.');
  }) as typeof fetch;
  const env = { homeDir: home, cwd: home, processEnv: { OPENAI_API_KEY: 'sk-test' }, fetch: fetchImpl };
  const gateway = createGateway({ env, idleTimeoutMs: 0, log: () => {}, warn: () => {} });
  await gateway.start();
  try {
    const entries = frontToolEntries({});
    // skill.read rides on the agent having a skill (the built-in one, here),
    // not on any tools list, for a front turn as for every other.
    const expected = [...gateway.tools().map((tool) => tool.name).filter((name) => entries.includes(name)), 'skill.read'].map(wire).sort();
    // The quick reads, memory and messages are here, and the task tools.
    assert.ok(expected.includes('memory_recall') && expected.includes('message_send') && expected.includes('agent_delegate'), expected.join(', '));

    const session = await gateway.dispatch({
      sessionId: 'slack:ava:D01',
      agentId: 'ava',
      userMessage: 'what time is my first call tomorrow?',
      metadata: { channel: 'slack' },
    });

    assert.equal(captured.length, 1);
    assert.equal(captured[0]!.model, 'main-model');
    assert.deepEqual(toolsOf(captured[0]), expected);
    // Nothing the front set leaves out, however wide the agent's own list:
    // no schedules, no forgetting, not even the credential request every
    // other turn is granted.
    for (const absent of ['memory_forget', 'credential_request', 'schedule_every', 'schedule_on', 'schedule_extend']) {
      assert.equal(toolsOf(captured[0]).includes(absent), false, absent);
    }
    // A reminder is one call away: set one, see them, take one back.
    for (const present of ['schedule_at', 'schedule_list', 'schedule_cancel']) {
      assert.ok(toolsOf(captured[0]).includes(present), present);
    }
    assert.ok(systemOf(captured[0]).includes(FRONT_NOTE));
    assert.match(systemOf(captured[0]), /configured to answer as you is main-model on openai\./);
    assert.equal(session.metadata?.model, 'main-model');
    assert.equal(session.messages.at(-1)?.content, '9:30, the DG block.');
  } finally {
    await gateway.stop();
  }
});

test('with front: set, a schedule firing runs on the main model with the agent\'s own tools', async () => {
  const home = await homeWith(AVA_WITH_FRONT);
  const captured: CapturedRequest[] = [];
  const fired = deferred();
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as CapturedRequest;
    captured.push(body);
    if (lastUserOf(body).includes('do the scheduled thing')) {
      fired.resolve();
    }
    return text('done');
  }) as typeof fetch;
  const env = { homeDir: home, cwd: home, processEnv: { OPENAI_API_KEY: 'sk-test' }, fetch: fetchImpl };
  const gateway = createGateway({
    env,
    idleTimeoutMs: 0,
    log: () => {},
    warn: () => {},
    schedules: { minIntervalMs: 500, tickMs: 25 },
  });
  await gateway.start();
  try {
    const store = new SqliteScheduleStore(fleetDbPath({ homeDir: home }));
    store.insert({
      id: 'sched-front',
      agentId: 'ava',
      cadence: { kind: 'every', intervalMs: 600_000 },
      prompt: 'do the scheduled thing',
      createdAt: new Date().toISOString(),
      nextFireAt: new Date(Date.now() - 5).toISOString(),
    });
    store.close();
    await within(fired, 'the firing');
  } finally {
    await gateway.stop();
  }

  const firing = captured.find((request) => lastUserOf(request).includes('do the scheduled thing'));
  assert.ok(firing);
  assert.equal(firing.model, 'main-model');
  // The agent's own list: wider than any front's.
  assert.ok(toolsOf(firing).includes('schedule_every'), toolsOf(firing).join(', '));
  assert.ok(toolsOf(firing).includes('memory_forget'));
  assert.equal(systemOf(firing).includes(FRONT_NOTE), false);
});

test('front.tools never grants what the agent\'s own tools: does not', async () => {
  const home = await homeWith([
    '---', 'name: Ava', 'id: ava', 'provider: openai', 'model: main-model', 'tools: [memory.recall, schedule.list]',
    'front:', '  tools: [memory.recall, message.send, memory.forget]', '---', '', 'You are Ava.', '',
  ].join('\n'));
  const captured: CapturedRequest[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    captured.push(JSON.parse(String(init?.body)) as CapturedRequest);
    return text('ok');
  }) as typeof fetch;
  const env = { homeDir: home, cwd: home, processEnv: { OPENAI_API_KEY: 'sk-test' }, fetch: fetchImpl };
  const gateway = createGateway({ env, idleTimeoutMs: 0, log: () => {}, warn: () => {} });
  await gateway.start();
  try {
    await gateway.dispatch({ sessionId: 'front-narrow', agentId: 'ava', userMessage: 'hi' });
  } finally {
    await gateway.stop();
  }
  // memory.recall is in both lists. message.send and memory.forget are in
  // the front's only, schedule.list in the agent's only, and the task tools
  // in neither the agent's list nor, therefore, the front. skill.read
  // follows skills:, as on every turn.
  assert.deepEqual(toolsOf(captured[0]), ['memory_recall', 'skill_read']);
  assert.equal(captured[0]!.model, 'main-model');
});

test('a soul with no tools: list gives its front only the safe tools of the front set, as it would any turn', async () => {
  const home = await homeWith([
    '---', 'name: Ava', 'id: ava', 'provider: openai', 'model: main-model', 'front:', '---', '', 'You are Ava.', '',
  ].join('\n'));
  const captured: CapturedRequest[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    captured.push(JSON.parse(String(init?.body)) as CapturedRequest);
    return text('ok');
  }) as typeof fetch;
  const env = { homeDir: home, cwd: home, processEnv: { OPENAI_API_KEY: 'sk-test' }, fetch: fetchImpl };
  const gateway = createGateway({ env, idleTimeoutMs: 0, log: () => {}, warn: () => {} });
  await gateway.start();
  let safe: string[];
  try {
    const entries = frontToolEntries({});
    safe = gateway.tools().filter((tool) => entries.includes(tool.name) && tool.risk === 'safe').map((tool) => wire(tool.name));
    await gateway.dispatch({ sessionId: 'front-unlisted', agentId: 'ava', userMessage: 'hi' });
  } finally {
    await gateway.stop();
  }
  assert.equal(captured[0]!.model, 'main-model');
  assert.deepEqual(toolsOf(captured[0]), [...safe, 'skill_read'].sort());
  // message.send is in the front set but not safe, so an omitted list keeps it out.
  assert.equal(toolsOf(captured[0]).includes('message_send'), false);
  assert.ok(toolsOf(captured[0]).includes('memory_recall'));
});

test('an agent without front: runs a DM turn on its own model and tools, as before', async () => {
  const home = await homeWith([
    '---', 'name: Ava', 'id: ava', 'provider: openai', 'model: main-model', 'tools: ["*"]', '---', '', 'You are Ava.', '',
  ].join('\n'));
  const captured: CapturedRequest[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    captured.push(JSON.parse(String(init?.body)) as CapturedRequest);
    return text('ok');
  }) as typeof fetch;
  const env = { homeDir: home, cwd: home, processEnv: { OPENAI_API_KEY: 'sk-test' }, fetch: fetchImpl };
  const gateway = createGateway({ env, idleTimeoutMs: 0, log: () => {}, warn: () => {} });
  await gateway.start();
  try {
    await gateway.dispatch({ sessionId: 'slack:ava:D02', agentId: 'ava', userMessage: 'hi', metadata: { channel: 'slack' } });
  } finally {
    await gateway.stop();
  }
  assert.equal(captured[0]!.model, 'main-model');
  assert.ok(toolsOf(captured[0]).includes('credential_request'));
  assert.ok(toolsOf(captured[0]).includes('schedule_every'));
  assert.equal(systemOf(captured[0]).includes(FRONT_NOTE), false);
});

test('a front: block from an older build still loads: its turns run on the agent\'s own model, and loading it says once that its model is ignored', async () => {
  const home = await homeWith(AVA_WITH_OLD_FRONT);
  const captured: CapturedRequest[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as CapturedRequest;
    captured.push(body);
    return text(`answered by ${body.model}`);
  }) as typeof fetch;
  const warnings: string[] = [];
  // No Anthropic key: the old block's provider is never resolved, so it
  // cannot fail the turn either.
  const env = { homeDir: home, cwd: home, processEnv: { OPENAI_API_KEY: 'sk-test' }, fetch: fetchImpl };
  const gateway = createGateway({ env, idleTimeoutMs: 0, log: () => {}, warn: (line: string) => warnings.push(line) });
  await gateway.start();
  let session;
  try {
    session = await gateway.dispatch({ sessionId: 'slack:ava:D04', agentId: 'ava', userMessage: 'hello', metadata: { channel: 'slack' } });
    await gateway.dispatch({ sessionId: 'slack:ava:D04', agentId: 'ava', userMessage: 'and again', metadata: { channel: 'slack' } });
  } finally {
    await gateway.stop();
  }
  assert.deepEqual(captured.map((request) => request.model), ['main-model', 'main-model']);
  assert.equal(session.messages.at(-1)?.content, 'answered by main-model');
  // Still the front: its tools and its note.
  assert.ok(systemOf(captured[0]).includes(FRONT_NOTE));
  assert.equal(toolsOf(captured[0]).includes('memory_forget'), false);
  assert.doesNotMatch(systemOf(captured[0]), /front-model/);
  const said = warnings.filter((line) => line.includes('front:'));
  assert.equal(said.length, 1, warnings.join('\n'));
  assert.match(said[0]!, /^agent ava's front: names model front-model and provider anthropic, which are ignored: a front runs on the agent's own model \(.*ava\.md\)$/);
});

for (const [agentCap, steps] of [[undefined, FRONT_MAX_STEPS], [3, 3]] as const) {
  test(`a front turn that keeps calling tools wraps up after ${steps} steps${agentCap !== undefined ? ', the agent\'s lower cap winning' : ''}`, async () => {
    const home = await homeWith(AVA_WITH_FRONT);
    const captured: CapturedRequest[] = [];
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as CapturedRequest & { tool_choice?: string };
      captured.push(body);
      // A front that loops: every response asks for another recall until
      // the request says no more tools.
      return body.tool_choice === 'none'
        ? text('Still looking; I started a task for the rest.')
        : toolCall(`call-${captured.length}`, 'memory_recall', { query: 'git chart' });
    }) as typeof fetch;
    const env = { homeDir: home, cwd: home, processEnv: { OPENAI_API_KEY: 'sk-test' }, fetch: fetchImpl };
    const gateway = createGateway({
      env,
      idleTimeoutMs: 0,
      log: () => {},
      warn: () => {},
      ...(agentCap !== undefined ? { maxTurns: agentCap } : {}),
    });
    await gateway.start();
    let session;
    try {
      session = await gateway.dispatch({ sessionId: `front-cap-${steps}`, agentId: 'ava', userMessage: 'find it' });
    } finally {
      await gateway.stop();
    }
    // Its steps, then the one wrap-up that may not call a tool.
    assert.equal(captured.length, steps + 1);
    assert.equal(session.messages.at(-1)?.content, 'Still looking; I started a task for the rest.');
  });
}

test('a background task a front turn starts runs on the main model, and its outcome notice is a front turn', async () => {
  const home = await homeWith(AVA_WITH_FRONT);
  const captured: CapturedRequest[] = [];
  const noticed = deferred();
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as CapturedRequest;
    captured.push(body);
    const said = lastUserOf(body);
    const last = body.messages.at(-1);
    if (said.startsWith('[Background task')) {
      noticed.resolve();
      return text('Here is the updated plan.');
    }
    if (said === 'PLAN-JOB') {
      return text('updated the plan');
    }
    // The front: start the job on itself, then say so.
    return last?.role === 'tool'
      ? text('On it, I started that.')
      : toolCall('delegate-1', 'agent_delegate', { agent: 'ava', prompt: 'PLAN-JOB', background: true });
  }) as typeof fetch;
  const env = { homeDir: home, cwd: home, processEnv: { OPENAI_API_KEY: 'sk-test' }, fetch: fetchImpl };
  const gateway = createGateway({ env, idleTimeoutMs: 0, log: () => {}, warn: () => {}, tasks: { enabled: true } });
  await gateway.start();
  try {
    await gateway.dispatch({ sessionId: 'slack:ava:D03', agentId: 'ava', userMessage: 'update my plan', metadata: { channel: 'slack' } });
    await within(noticed, 'the outcome notice');
  } finally {
    await gateway.stop();
  }

  const worker = captured.find((request) => lastUserOf(request) === 'PLAN-JOB');
  assert.ok(worker, 'the worker ran');
  assert.equal(worker.model, 'main-model');
  assert.ok(toolsOf(worker).includes('memory_forget'), 'the worker holds the agent\'s own tools');
  assert.equal(systemOf(worker).includes(FRONT_NOTE), false);

  const notice = captured.find((request) => lastUserOf(request).startsWith('[Background task'));
  assert.ok(notice, 'the outcome notice ran');
  assert.equal(notice.model, 'main-model');
  assert.ok(systemOf(notice).includes(FRONT_NOTE));
  assert.equal(toolsOf(notice).includes('memory_forget'), false);
});

test('a front that hands off with the marker ends its turn silent, and the task\'s outcome is the reply the conversation gets', async () => {
  const home = await homeWith(AVA_WITH_FRONT);
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as CapturedRequest;
    const said = lastUserOf(body);
    if (said.startsWith('[Background task')) {
      return text('The cache was full.');
    }
    if (said === 'OUTAGE-JOB') {
      return text('cache full');
    }
    return body.messages.at(-1)?.role === 'tool'
      ? text('NO_REPLY')
      : toolCall('delegate-1', 'agent_delegate', { agent: 'ava', prompt: 'OUTAGE-JOB', background: true });
  }) as typeof fetch;
  const env = { homeDir: home, cwd: home, processEnv: { OPENAI_API_KEY: 'sk-test' }, fetch: fetchImpl };
  const gateway = createGateway({ env, idleTimeoutMs: 0, log: () => {}, warn: () => {}, tasks: { enabled: true } });
  const sessionId = 'slack:ava:D04';
  const events: StratusEvent[] = [];
  let outcomes = 0;
  const answered = deferred();
  gateway.bus.subscribe((event) => {
    events.push(event);
    if (event.type === 'session.completed' && event.sessionId === sessionId) {
      outcomes += 1;
      if (outcomes === 2) {
        answered.resolve();
      }
    }
  });
  await gateway.start();
  try {
    const handedOff = await gateway.dispatch({ sessionId, agentId: 'ava', userMessage: 'what broke?', metadata: { channel: 'slack' } });
    assert.equal(handedOff.status, 'completed');
    assert.equal(latestTurnReply(handedOff), undefined);
    assert.equal(turnHandedOff(handedOff), true);
    await within(answered, 'the outcome turn');
    assert.equal((await gateway.sessionRouting(sessionId))?.reply, 'The cache was full.');
  } finally {
    await gateway.stop();
  }
  // The word itself reached nobody: no event carries it, and no transcript.
  assert.equal(JSON.stringify(events).includes('NO_REPLY'), false);
});

/** A minimal Anthropic SSE stream, for the provider that sends an effort. */
const anthropicSse = (events: Array<{ type: string } & Record<string, unknown>>): Response =>
  new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );

const anthropicStart = {
  type: 'message_start',
  message: {
    id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
  },
};

const anthropicText = (said: string): Response => anthropicSse([
  anthropicStart,
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: said } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
  { type: 'message_stop' },
]);

const anthropicToolCall = (wireName: string, args: object): Response => anthropicSse([
  anthropicStart,
  { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: wireName, input: {} } },
  { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(args) } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 2 } },
  { type: 'message_stop' },
]);

interface AnthropicRequest {
  model: string;
  output_config?: { effort?: string };
  system?: string | Array<{ type: string; text?: string }>;
  messages: Array<{ role: string; content: string | Array<{ type: string; text?: string }> }>;
}

/** The newest user message's text, without its sent-at line, and whether it carries a tool result. */
const anthropicLastUser = (request: AnthropicRequest): { said: string; toolResult: boolean } => {
  const last = [...request.messages].reverse().find((message) => message.role === 'user');
  const blocks = typeof last?.content === 'string' ? [{ type: 'text', text: last.content }] : last?.content ?? [];
  return {
    said: blocks.filter((block) => block.type === 'text').map((block) => block.text ?? '').join('\n').replace(/^\(sent [^)\n]*\)\n/, ''),
    toolResult: blocks.some((block) => block.type === 'tool_result'),
  };
};

const anthropicSystemOf = (request: AnthropicRequest): string =>
  typeof request.system === 'string' ? request.system : (request.system ?? []).map((block) => block.text ?? '').join('\n');

test('front: effort: runs front turns at that effort on the agent\'s own model, and its background work at the agent\'s effort', async () => {
  const home = await homeWith([
    '---', 'name: Ava', 'id: ava', 'provider: anthropic', 'model: claude-opus-5-5', 'effort: high', 'tools: ["*"]',
    'front:', '  effort: low', '---', '', 'You are Ava.', '',
  ].join('\n'));
  const captured: AnthropicRequest[] = [];
  const noticed = deferred();
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as AnthropicRequest;
    captured.push(body);
    const { said, toolResult } = anthropicLastUser(body);
    if (said.startsWith('[Background task')) {
      noticed.resolve();
      return anthropicText('Here is the updated plan.');
    }
    if (said === 'PLAN-JOB') {
      return anthropicText('updated the plan');
    }
    return toolResult
      ? anthropicText('On it, I started that.')
      : anthropicToolCall('agent_delegate', { agent: 'ava', prompt: 'PLAN-JOB', background: true });
  }) as typeof fetch;
  const env = { homeDir: home, cwd: home, processEnv: { ANTHROPIC_API_KEY: 'sk-test' }, fetch: fetchImpl };
  const gateway = createGateway({ env, idleTimeoutMs: 0, log: () => {}, warn: () => {}, tasks: { enabled: true } });
  await gateway.start();
  try {
    await gateway.dispatch({ sessionId: 'slack:ava:D04', agentId: 'ava', userMessage: 'update my plan', metadata: { channel: 'slack' } });
    await within(noticed, 'the outcome notice');
  } finally {
    await gateway.stop();
  }

  const front = captured.find((request) => anthropicLastUser(request).said === 'update my plan');
  assert.ok(front, 'the front turn ran');
  assert.equal(front.model, 'claude-opus-5-5');
  assert.equal(front.output_config?.effort, 'low');
  assert.ok(anthropicSystemOf(front).includes(FRONT_NOTE));

  const worker = captured.find((request) => anthropicLastUser(request).said === 'PLAN-JOB');
  assert.ok(worker, 'the worker ran');
  assert.equal(worker.model, 'claude-opus-5-5');
  assert.equal(worker.output_config?.effort, 'high');

  const notice = captured.find((request) => anthropicLastUser(request).said.startsWith('[Background task'));
  assert.ok(notice, 'the outcome notice ran');
  assert.equal(notice.output_config?.effort, 'low');
});

interface FakeSlack extends GatewayChannelAdapter {
  posts: Array<{ to: string; text: string; thread?: string }>;
}

/** A slack-shaped adapter that records what it posts and where. */
const fakeSlack = (members: string[]): FakeSlack => {
  const channel: FakeSlack = {
    name: 'slack',
    posts: [],
    async start() {},
    async stop() {},
    async resolveOutbound({ agentId, to, thread }) {
      if (!members.includes(to)) {
        throw new Error(`slack: ${agentId}'s app is not a member of ${to}.`);
      }
      return {
        post: async (text: string) => {
          channel.posts.push({ to, text, ...(thread !== undefined ? { thread } : {}) });
          return { channel: to, ts: '1' };
        },
      };
    },
  };
  return channel;
};

const REMINDER_ROOT = '1791400000.000100';
const REMINDER_ROOM = { kind: 'public', id: 'CENG00001', thread: true, threadRoot: REMINDER_ROOT };
const REMINDER_SESSION = `slack:ava:T1:CENG00001:${REMINDER_ROOT}`;
const REMINDER_PROMPT = 'Remind the team about the launch thread.';

/**
 * A front turn asked for a reminder in a Slack thread: its first step sets
 * one with schedule.at, naming the conversation but no thread. Every other
 * request is a firing's, and posts the reminder the same way.
 */
const reminderModel = (captured: CapturedRequest[], inMs: number): typeof fetch => {
  let frontCalls = 0;
  let firingCalls = 0;
  return (async (_url: unknown, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body)) as CapturedRequest;
    captured.push(request);
    if (systemOf(request).includes(FRONT_NOTE)) {
      frontCalls += 1;
      return frontCalls === 1
        ? toolCall('call-at', 'schedule_at', {
          // Read when the model asks, so a slow runner never names a past time.
          at: new Date(Date.now() + inMs).toISOString(),
          prompt: REMINDER_PROMPT,
          destination: { channel: 'slack', to: 'CENG00001' },
        })
        : text('Set.');
    }
    firingCalls += 1;
    return firingCalls === 1
      ? toolCall('call-send', 'message_send', { destination: { channel: 'slack', to: 'CENG00001' }, text: 'Reminder: the launch thread.' })
      : text('posted');
  }) as typeof fetch;
};

test('a front turn sets a reminder from a Slack thread: the approval is asked there, and the reminder fires into that thread', async () => {
  const home = await homeWith(AVA_WITH_FRONT);
  const captured: CapturedRequest[] = [];
  const slack = fakeSlack(['CENG00001']);
  const env = { homeDir: home, cwd: home, processEnv: { OPENAI_API_KEY: 'sk-test' }, fetch: reminderModel(captured, 1_500) };
  const gateway = createGateway({
    env,
    idleTimeoutMs: 0,
    log: () => {},
    warn: () => {},
    schedules: { minIntervalMs: 500, tickMs: 25 },
    channels: [slack],
    approvals: (transport: ApprovalTransport) =>
      createPermissionPolicy({ mode: 'remote', request: transport.request, destinations: transport.destinations }),
  });
  const asked: Array<{ tool: string; sessionId: string; threadRoot: unknown }> = [];
  const fired: string[] = [];
  gateway.bus.subscribe((event: StratusEvent) => {
    if (event.type === 'tool.approval-requested') {
      const room = event.metadata?.conversation as { threadRoot?: unknown } | undefined;
      asked.push({ tool: event.call.toolName, sessionId: event.sessionId, threadRoot: room?.threadRoot });
      gateway.resolveApproval({ requestId: event.requestId, answer: 'once', actor: 'U-DYLAN' });
    }
    if (event.type === 'session.completed' && event.sessionId.startsWith('schedule:')) {
      fired.push(event.sessionId);
    }
  });
  await gateway.start();
  try {
    const session = await gateway.dispatch({
      sessionId: REMINDER_SESSION,
      agentId: 'ava',
      userMessage: 'remind us about this thread at 2pm',
      metadata: { channel: 'slack', conversation: REMINDER_ROOM },
    });
    assert.equal(session.status, 'completed');
    // It ran as the front, and the front held schedule.at.
    assert.ok(systemOf(captured[0]).includes(FRONT_NOTE));
    assert.ok(toolsOf(captured[0]).includes('schedule_at'));
    // The person is asked once, in the conversation the turn is in.
    assert.deepEqual(asked, [{ tool: 'schedule.at', sessionId: REMINDER_SESSION, threadRoot: REMINDER_ROOT }]);
    const [created] = gateway.schedules();
    assert.deepEqual(created?.destination, { channel: 'slack', to: 'CENG00001', thread: REMINDER_ROOT });
    assert.equal(created?.cadence.kind, 'at');

    await until('the reminder to fire', () => fired.length > 0);
    // It posts into the thread it was asked in, on the grant its approval
    // made: nobody is asked again when it fires.
    assert.deepEqual(slack.posts, [{ to: 'CENG00001', text: 'Reminder: the launch thread.', thread: REMINDER_ROOT }]);
    assert.equal(asked.length, 1);
  } finally {
    await gateway.stop();
  }
});

test('a front turn whose reminder is denied leaves no schedule behind', async () => {
  const home = await homeWith(AVA_WITH_FRONT);
  const captured: CapturedRequest[] = [];
  const env = { homeDir: home, cwd: home, processEnv: { OPENAI_API_KEY: 'sk-test' }, fetch: reminderModel(captured, 60 * 60_000) };
  const gateway = createGateway({
    env,
    idleTimeoutMs: 0,
    log: () => {},
    warn: () => {},
    schedules: { minIntervalMs: 500, tickMs: 25 },
    channels: [fakeSlack(['CENG00001'])],
    approvals: (transport: ApprovalTransport) =>
      createPermissionPolicy({ mode: 'remote', request: transport.request, destinations: transport.destinations }),
  });
  const asked: string[] = [];
  gateway.bus.subscribe((event: StratusEvent) => {
    if (event.type === 'tool.approval-requested') {
      asked.push(event.call.toolName);
      gateway.resolveApproval({ requestId: event.requestId, answer: 'deny', actor: 'U-DYLAN' });
    }
  });
  await gateway.start();
  try {
    const session = await gateway.dispatch({
      sessionId: REMINDER_SESSION,
      agentId: 'ava',
      userMessage: 'remind us about this thread at 2pm',
      metadata: { channel: 'slack', conversation: REMINDER_ROOM },
    });
    assert.deepEqual(asked, ['schedule.at']);
    assert.deepEqual(gateway.schedules(), []);
    const result = session.messages.find((message) => message.toolResult)?.toolResult;
    assert.equal(result?.ok, false);
  } finally {
    await gateway.stop();
  }
});

test('a front on an agent whose own tools: leaves out schedule.* gets no schedule tools', async () => {
  const home = await homeWith([
    '---', 'name: Ava', 'id: ava', 'provider: openai', 'model: main-model', 'tools: [memory.recall, message.send]',
    'front:', '---', '', 'You are Ava.', '',
  ].join('\n'));
  const captured: CapturedRequest[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    captured.push(JSON.parse(String(init?.body)) as CapturedRequest);
    return text('ok');
  }) as typeof fetch;
  const env = { homeDir: home, cwd: home, processEnv: { OPENAI_API_KEY: 'sk-test' }, fetch: fetchImpl };
  const gateway = createGateway({ env, idleTimeoutMs: 0, log: () => {}, warn: () => {} });
  await gateway.start();
  try {
    await gateway.dispatch({ sessionId: 'front-no-schedules', agentId: 'ava', userMessage: 'remind me at 2pm' });
  } finally {
    await gateway.stop();
  }
  assert.ok(systemOf(captured[0]).includes(FRONT_NOTE));
  assert.deepEqual(toolsOf(captured[0]), ['memory_recall', 'message_send', 'skill_read']);
});
