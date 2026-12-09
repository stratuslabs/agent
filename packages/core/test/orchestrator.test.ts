import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AgentRunner,
  AllowAllApprovalPolicy,
  CONTEXT_FLOOR_METADATA_KEY,
  CONTEXT_SUMMARY_REQUEST,
  ContextOverflowError,
  contextFloorOf,
  transcriptOf,
  RunAbortedError,
  EventBus,
  InMemorySessionStore,
  PENDING_APPROVAL_METADATA_KEY,
  PluginRegistry,
  readPendingApproval,
  ToolRegistry,
  TURN_LIMIT_NOTE,
  type Executor,
  type ModelProvider,
  type ProviderRequest,
  type Session,
  type StratusEvent,
  type Tool,
  type ToolCall,
  type ToolResult,
} from '../src/index.ts';

test('agent runner loops provider -> tool -> provider until no tool calls remain', async () => {
  const events: string[] = [];
  const bus = new EventBus();
  bus.subscribe((event) => {
    events.push(event.type);
  });

  const tools = new ToolRegistry();
  const traces: string[] = [];

  const echoTool: Tool = {
    name: 'echo',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    async execute(input) {
      traces.push(`tool:${String(input.text)}`);
      return { echoed: String(input.text).toUpperCase() };
    },
  };

  const provider: ModelProvider = {
    name: 'fake-provider',
    async generate({ session, tools: offeredTools }) {
      traces.push(`provider:${session.messages.at(-1)?.role ?? ''}`);
      assert.equal(offeredTools?.[0]?.name, 'echo');
      assert.equal(offeredTools?.[0]?.parameters?.type, 'object');

      if (session.messages.at(-1)?.role === 'tool') {
        return { parts: [{ type: 'text', text: 'All set' }] };
      }

      return {
        parts: [
          { type: 'text', text: 'Working on it' },
          {
            type: 'tool-call',
            call: {
              id: 'call-1',
              toolName: 'echo',
              input: { text: 'hello stratus' },
            },
          },
        ],
      };
    },
  };

  const executor: Executor = {
    async execute(call: ToolCall, tool: Tool, session: Session): Promise<ToolResult> {
      traces.push(`executor:${call.toolName}:${session.id}`);
      const output = await tool.execute(call.input, session);
      // Labelled as a real executor labels it; one that returns no label
      // is read as `unknown` and taints the session — its own test below.
      return { callId: call.id, toolName: call.toolName, ok: true, output, trust: 'agent' };
    },
  };

  tools.register(echoTool);

  const runner = new AgentRunner({ provider, tools, executor, bus, approvals: new AllowAllApprovalPolicy() });
  await runner.initialize();

  const session = await runner.run({
    sessionId: 'session-1',
    agent: { id: 'agent-1', name: 'Kernel', tools: ['*'] },
    userMessage: 'Say hi',
  });

  assert.equal(session.status, 'completed');
  assert.deepEqual(traces, [
    'provider:user',
    'executor:echo:session-1',
    'tool:hello stratus',
    'provider:tool',
  ]);
  assert.deepEqual(events, [
    'session.created',
    'session.updated',
    'provider.response',
    'tool.called',
    'tool.completed',
    'provider.response',
    'session.updated',
    'session.completed',
  ]);
  assert.equal(session.messages[1]?.content, 'Working on it');
  assert.deepEqual(session.messages[2]?.toolCalls, [
    { id: 'call-1', toolName: 'echo', input: { text: 'hello stratus' } },
  ]);
  assert.match(session.messages[3]?.content ?? '', /HELLO STRATUS/);
  assert.equal(session.messages[3]?.toolResult?.ok, true);
  assert.equal(session.messages[4]?.content, 'All set');
});

test('plugins can register tools before a run', async () => {
  const tools = new ToolRegistry();
  const plugins = new PluginRegistry();

  plugins.register({
    name: 'register-ping',
    setup(context) {
      context.tools.register({
        name: 'ping',
        async execute() {
          return { pong: true };
        },
      });
    },
  });

  const provider: ModelProvider = {
    name: 'plugin-provider',
    async generate({ session }) {
      if (session.messages.at(-1)?.role === 'tool') {
        return { parts: [{ type: 'text', text: 'Pinged.' }] };
      }

      return {
        parts: [
          {
            type: 'tool-call',
            call: { id: 'call-2', toolName: 'ping', input: {} },
          },
        ],
      };
    },
  };

  const runner = new AgentRunner({ provider, tools, plugins });
  await runner.initialize();

  const session = await runner.run({
    sessionId: 'session-2',
    agent: { id: 'agent-2', name: 'Plugin Agent', tools: ['*'] },
    userMessage: 'Run ping',
  });

  assert.equal(session.status, 'completed');
  assert.equal(tools.get('ping')?.name, 'ping');
});

test('the approval policy is handed the resolved tool and its risk', async () => {
  const seen: Array<{ toolName: string; risk: string; declared: string | undefined }> = [];
  const tools = new ToolRegistry();
  tools.register({
    name: 'safe.read',
    risk: 'safe',
    async execute() {
      return { ok: true };
    },
  });
  // No risk declared. A policy must see this as gated, not safe: forgetting
  // to classify a tool should cost a prompt, never an unattended run.
  tools.register({
    name: 'unclassified',
    async execute() {
      return { ok: true };
    },
  });

  const calls = [
    { id: 'call-a', toolName: 'safe.read', input: {} },
    { id: 'call-b', toolName: 'unclassified', input: {} },
    // Nothing registered under this name: it must never reach the policy,
    // since asking a human to approve a tool that does not exist is noise.
    { id: 'call-c', toolName: 'ghost.tool', input: {} },
  ];

  const provider: ModelProvider = {
    name: 'risk-provider',
    async generate() {
      const next = calls.shift();
      if (!next) {
        return { parts: [{ type: 'text', text: 'done' }] };
      }
      return { parts: [{ type: 'tool-call', call: next }] };
    },
  };

  const runner = new AgentRunner({
    provider,
    tools,
    bus: new EventBus(),
    maxTurns: 8,
    approvals: {
      async approve({ call, tool, risk }) {
        seen.push({ toolName: call.toolName, risk, declared: tool.risk });
        return true;
      },
    },
  });

  const session = await runner.run({
    sessionId: 'risk-session',
    agent: { id: 'risk-agent', name: 'Risk Agent', tools: ['*'] },
    userMessage: 'use the tools',
  });

  assert.equal(session.status, 'completed');
  assert.deepEqual(seen, [
    { toolName: 'safe.read', risk: 'safe', declared: 'safe' },
    { toolName: 'unclassified', risk: 'gated', declared: undefined },
  ]);
});

test('advertised tool descriptors carry the resolved risk', () => {
  const tools = new ToolRegistry();
  tools.register({ name: 'safe.read', risk: 'safe', async execute() { return null; } });
  tools.register({ name: 'unclassified', async execute() { return null; } });

  assert.deepEqual(
    tools.describe().map((descriptor) => [descriptor.name, descriptor.risk]),
    [['safe.read', 'safe'], ['unclassified', 'gated']],
  );
});

test('denied tool calls are fed back to the provider instead of failing the session', async () => {
  const events: StratusEvent[] = [];
  const bus = new EventBus();
  bus.subscribe((event) => {
    events.push(event);
  });

  const tools = new ToolRegistry();
  let toolRan = false;
  tools.register({
    name: 'guarded',
    async execute() {
      toolRan = true;
      return { ok: true };
    },
  });

  const provider: ModelProvider = {
    name: 'denied-provider',
    async generate({ session }) {
      const last = session.messages.at(-1);
      if (last?.role === 'tool') {
        assert.equal(last.toolResult?.ok, false);
        assert.match(last.toolResult?.error ?? '', /denied by approval policy/);
        return { parts: [{ type: 'text', text: 'Understood, skipping the tool.' }] };
      }

      return {
        parts: [
          { type: 'tool-call', call: { id: 'call-3', toolName: 'guarded', input: {} } },
        ],
      };
    },
  };

  const runner = new AgentRunner({
    provider,
    tools,
    bus,
    approvals: {
      async approve() {
        return false;
      },
    },
  });

  const session = await runner.run({
    sessionId: 'session-3',
    agent: { id: 'agent-3', name: 'Guarded Agent', tools: ['*'] },
    userMessage: 'Try the guarded tool',
  });

  assert.equal(session.status, 'completed');
  assert.equal(toolRan, false);
  assert.ok(events.some((event) => event.type === 'tool.denied'));
  assert.ok(!events.some((event) => event.type === 'tool.called'));
  assert.equal(session.messages.at(-1)?.content, 'Understood, skipping the tool.');
});

test('unknown tools produce a failure result the provider can react to', async () => {
  const provider: ModelProvider = {
    name: 'missing-tool-provider',
    async generate({ session }) {
      const last = session.messages.at(-1);
      if (last?.role === 'tool') {
        assert.match(last.toolResult?.error ?? '', /Tool not found: nope/);
        return { parts: [{ type: 'text', text: 'That tool does not exist.' }] };
      }

      return {
        parts: [
          { type: 'tool-call', call: { id: 'call-4', toolName: 'nope', input: {} } },
        ],
      };
    },
  };

  const runner = new AgentRunner({ provider });
  const session = await runner.run({
    sessionId: 'session-4',
    agent: { id: 'agent-4', name: 'Curious Agent', tools: ['*'] },
    userMessage: 'Use a tool that does not exist',
  });

  assert.equal(session.status, 'completed');
  assert.equal(session.messages.at(-1)?.content, 'That tool does not exist.');
});

test('the smallest maxTurns still answers a turn that needs no tool call', async () => {
  // The ceiling is tested before each provider call, so `maxTurns: 1`
  // permits the first one and refuses the second. That makes 1 a real
  // setting — an agent that can answer outright still answers — rather
  // than an off switch, which is what the config reference used to say it
  // was. Pinned here because the claim is documented, and prose drifts.
  const provider: ModelProvider = {
    name: 'plain-provider',
    async generate() {
      return { parts: [{ type: 'text', text: 'answered outright' }] };
    },
  };

  const answered = await new AgentRunner({ provider, maxTurns: 1 }).run({
    sessionId: 'session-max-turns-1',
    agent: { id: 'agent-max-turns-1', name: 'Terse Agent', tools: ['*'] },
    userMessage: 'Something I can answer without tools',
  });
  assert.equal(answered.status, 'completed');
  assert.equal(answered.messages.at(-1)?.content, 'answered outright');

  // What 1 does stop is the turn that would read a tool's result.
  const tools = new ToolRegistry();
  tools.register({
    name: 'loop',
    async execute() {
      return { again: true };
    },
  });
  const calling: ModelProvider = {
    name: 'calling-provider',
    async generate() {
      return { parts: [{ type: 'tool-call', call: { id: 'call-1', toolName: 'loop', input: {} } }] };
    },
  };

  await assert.rejects(
    () => new AgentRunner({ provider: calling, tools, maxTurns: 1 }).run({
      sessionId: 'session-max-turns-1-tool',
      agent: { id: 'agent-max-turns-1-tool', name: 'Tool Agent', tools: ['*'] },
      userMessage: 'Something that needs a tool',
    }),
    /maximum of 1 provider turns/,
  );
});

test('sessions fail when the provider never stops requesting tools', async () => {
  const tools = new ToolRegistry();
  tools.register({
    name: 'loop',
    async execute() {
      return { again: true };
    },
  });

  let calls = 0;
  const choices: Array<string | undefined> = [];
  const provider: ModelProvider = {
    name: 'looping-provider',
    async generate(request) {
      calls += 1;
      choices.push(request.toolChoice);
      return {
        parts: [
          { type: 'tool-call', call: { id: `call-${calls}`, toolName: 'loop', input: {} } },
        ],
      };
    },
  };

  const runner = new AgentRunner({ provider, tools, maxTurns: 3, approvals: new AllowAllApprovalPolicy() });

  await assert.rejects(
    () => runner.run({
      sessionId: 'session-5',
      agent: { id: 'agent-5', name: 'Loop Agent', tools: ['*'] },
      userMessage: 'Loop forever',
    }),
    /maximum of 3 provider turns/,
  );

  // Three tool turns, then the wrap-up: a provider that ignores `toolChoice`
  // and calls a tool anyway fails the turn, and the call is never run.
  assert.equal(calls, 4);
  assert.deepEqual(choices, [undefined, undefined, undefined, 'none']);
  const session = await runner.store.get('session-5');
  assert.equal(session?.status, 'failed');
  assert.match(session?.lastError ?? '', /maximum of 3 provider turns/);
  assert.equal(session?.messages.some((message) => message.toolCalls?.[0]?.id === 'call-4'), false);
});

test('a message that uses every turn wraps up with where it got to instead of failing', async () => {
  const tools = new ToolRegistry();
  const ran: string[] = [];
  tools.register({
    name: 'step',
    async execute(input) {
      ran.push(String((input as { n?: number }).n));
      return { done: true };
    },
  });

  const requests: ProviderRequest[] = [];
  const provider: ModelProvider = {
    name: 'long-task',
    async generate(request) {
      requests.push(request);
      // Would keep working forever; only the wrap-up's `toolChoice` stops it.
      if (request.toolChoice === 'none') {
        return { parts: [{ type: 'text', text: 'Did three steps; two are left. Reply "continue" to carry on.' }] };
      }
      return { parts: [{ type: 'tool-call', call: { id: `s${requests.length}`, toolName: 'step', input: { n: requests.length } } }] };
    },
  };

  const runner = new AgentRunner({ provider, tools, maxTurns: 3, approvals: new AllowAllApprovalPolicy() });
  const session = await runner.run({
    sessionId: 'wrap-up',
    agent: { id: 'ava', name: 'Ava', tools: ['*'] },
    userMessage: 'Do the whole migration',
  });

  // The reported shape: an agent that used its budget used to fail with
  // "exceeded the maximum", every step it took left unsummarized.
  assert.equal(session.status, 'completed');
  assert.deepEqual(ran, ['1', '2', '3']);
  assert.equal(session.messages.at(-1)?.content, 'Did three steps; two are left. Reply "continue" to carry on.');

  const wrapUp = requests.at(-1);
  assert.equal(requests.length, 4);
  // Still declared — history holds calls to them — but not to be called.
  assert.equal(wrapUp?.tools?.some((tool) => tool.name === 'step'), true);
  assert.equal(wrapUp?.toolChoice, 'none');
  assert.equal(transcriptOf(wrapUp!).at(-1)?.content, TURN_LIMIT_NOTE);
  // The runtime's note for one call, never something the person said.
  assert.equal(session.messages.some((message) => message.content === TURN_LIMIT_NOTE), false);
});

test('with auto-continue on, a message out of budget gets another and works until it is done', async () => {
  const tools = new ToolRegistry();
  const ran: number[] = [];
  tools.register({
    name: 'step',
    async execute(input) {
      ran.push((input as { n: number }).n);
      return { done: true };
    },
  });
  const requests: ProviderRequest[] = [];
  const provider: ModelProvider = {
    name: 'long-task',
    async generate(request) {
      requests.push(request);
      // Seven steps of work, then the answer.
      if (requests.length <= 7) {
        return { parts: [{ type: 'tool-call', call: { id: `s${requests.length}`, toolName: 'step', input: { n: requests.length } } }] };
      }
      return { parts: [{ type: 'text', text: 'All seven steps are done.' }] };
    },
  };
  const runner = new AgentRunner({ provider, tools, maxTurns: 3, autoContinue: true, approvals: new AllowAllApprovalPolicy() });
  const continued: number[] = [];
  runner.bus.subscribe((event) => {
    if (event.type === 'session.continued') {
      continued.push(event.continuation);
    }
  });
  const session = await runner.run({ sessionId: 'auto', agent: { id: 'ava', name: 'Ava', tools: ['*'] }, userMessage: 'Do the whole migration' });

  assert.equal(session.status, 'completed');
  assert.deepEqual(ran, [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(session.messages.at(-1)?.content, 'All seven steps are done.');
  // No wrap-up along the way: nothing was told it was out of steps.
  assert.ok(requests.every((request) => request.toolChoice === undefined));
  assert.deepEqual(continued, [1, 2]);
});

test('auto-continue stops at its cap, and wraps up there as it always did', async () => {
  const tools = new ToolRegistry();
  tools.register({ name: 'step', async execute() { return { done: true }; } });
  const requests: ProviderRequest[] = [];
  const provider: ModelProvider = {
    name: 'endless',
    async generate(request) {
      requests.push(request);
      if (request.toolChoice === 'none') {
        return { parts: [{ type: 'text', text: 'Still going; reply "continue".' }] };
      }
      return { parts: [{ type: 'tool-call', call: { id: `s${requests.length}`, toolName: 'step', input: { n: requests.length } } }] };
    },
  };
  const runner = new AgentRunner({ provider, tools, maxTurns: 2, autoContinue: 2 });
  const session = await runner.run({ sessionId: 'capped', agent: { id: 'ava', name: 'Ava', tools: ['*'] }, userMessage: 'Go' });

  // Two of its own, two more twice over, then the wrap-up.
  assert.equal(requests.length, 7);
  assert.equal(requests.at(-1)?.toolChoice, 'none');
  assert.equal(session.status, 'completed');
  assert.equal(session.messages.at(-1)?.content, 'Still going; reply "continue".');
});

test('auto-continue wraps up instead when somebody has written to the session meanwhile', async () => {
  const tools = new ToolRegistry();
  tools.register({ name: 'step', async execute() { return { done: true }; } });
  const requests: ProviderRequest[] = [];
  const provider: ModelProvider = {
    name: 'endless',
    async generate(request) {
      requests.push(request);
      if (request.toolChoice === 'none') {
        return { parts: [{ type: 'text', text: 'Stopping here for your message.' }] };
      }
      return { parts: [{ type: 'tool-call', call: { id: `s${requests.length}`, toolName: 'step', input: {} } }] };
    },
  };
  let waiting = false;
  const runner = new AgentRunner({ provider, tools, maxTurns: 2, autoContinue: true, waitingInput: () => waiting, approvals: new AllowAllApprovalPolicy() });
  runner.bus.subscribe((event) => {
    // A person writes during the second allowance.
    if (event.type === 'session.continued') {
      waiting = true;
    }
  });
  const session = await runner.run({ sessionId: 'yield', agent: { id: 'ava', name: 'Ava', tools: ['*'] }, userMessage: 'Go' });

  assert.equal(requests.length, 5);
  assert.equal(requests.at(-1)?.toolChoice, 'none');
  assert.equal(session.messages.at(-1)?.content, 'Stopping here for your message.');
});

test('auto-continue never renews a budget of nothing', async () => {
  const tools = new ToolRegistry();
  tools.register({ name: 'step', async execute() { return { done: true }; } });
  const provider: ModelProvider = {
    name: 'zero',
    async generate(request) {
      return request.toolChoice === 'none'
        ? { parts: [{ type: 'text', text: 'No steps to spend.' }] }
        : { parts: [{ type: 'tool-call', call: { id: 'c1', toolName: 'step', input: {} } }] };
    },
  };
  const runner = new AgentRunner({ provider, tools, maxTurns: 0, autoContinue: true });
  const session = await runner.run({ sessionId: 'zero', agent: { id: 'ava', name: 'Ava', tools: ['*'] }, userMessage: 'Go' });
  assert.equal(session.messages.at(-1)?.content, 'No steps to spend.');
});

test('a provider with its own loop is offered the same grants, cap and yield included', async () => {
  const grantsFor = async (options: { autoContinue?: true | number; waiting?: boolean }): Promise<{ grants: number; offered: boolean; events: number }> => {
    let grants = 0;
    let offered = false;
    const provider: ModelProvider = {
      name: 'harness',
      async generate(request) {
        offered = request.mayContinue !== undefined;
        // A harness asking at each inner budget, up to five times.
        for (let index = 0; index < 5 && request.mayContinue?.() === true; index += 1) {
          grants += 1;
        }
        return { parts: [{ type: 'text', text: 'done' }] };
      },
    };
    const runner = new AgentRunner({
      provider,
      maxTurns: 3,
      ...(options.autoContinue !== undefined ? { autoContinue: options.autoContinue } : {}),
      ...(options.waiting !== undefined ? { waitingInput: () => options.waiting! } : {}),
    });
    let events = 0;
    runner.bus.subscribe((event) => {
      if (event.type === 'session.continued') {
        events += 1;
      }
    });
    await runner.run({ sessionId: `h-${Math.random()}`, agent: { id: 'ava', name: 'Ava', tools: ['*'] }, userMessage: 'Go' });
    await new Promise((resolve) => setImmediate(resolve));
    return { grants, offered, events };
  };
  assert.deepEqual(await grantsFor({}), { grants: 0, offered: false, events: 0 });
  assert.deepEqual(await grantsFor({ autoContinue: true }), { grants: 5, offered: true, events: 5 });
  assert.deepEqual(await grantsFor({ autoContinue: 2 }), { grants: 2, offered: true, events: 2 });
  assert.deepEqual(await grantsFor({ autoContinue: true, waiting: true }), { grants: 0, offered: true, events: 0 });
});

test('auto-continue never extends a message stuck repeating a failure', async () => {
  const tools = new ToolRegistry();
  tools.register({ name: 'shell.run', async execute() { throw new Error('cwd /work/missing does not exist'); } });
  const requests: ProviderRequest[] = [];
  const provider: ModelProvider = {
    name: 'stuck',
    async generate(request) {
      requests.push(request);
      if (request.toolChoice === 'none') {
        return { parts: [{ type: 'text', text: 'The directory is missing.' }] };
      }
      return { parts: [{ type: 'tool-call', call: { id: `c${requests.length}`, toolName: 'shell.run', input: { command: 'ls' } } }] };
    },
  };
  // Renewed once at turn 3 (two failures so far), then stuck at the third.
  const runner = new AgentRunner({ provider, tools, maxTurns: 2, autoContinue: true });
  const session = await runner.run({ sessionId: 'stuck-auto', agent: { id: 'ava', name: 'Ava', tools: ['*'] }, userMessage: 'List' });

  assert.equal(requests.length, 4);
  assert.equal(requests.at(-1)?.toolChoice, 'none');
  assert.equal(session.messages.at(-1)?.content, 'The directory is missing.');
});

test('a message that makes the same failing call three times running wraps up and says what is stuck', async () => {
  // The turn limit was the only thing that stopped this, so a missing cwd
  // or a gated tool refused in headless mode burned the whole allowance
  // repeating one error (#208).
  const tools = new ToolRegistry();
  let ran = 0;
  tools.register({
    name: 'shell.run',
    async execute() {
      ran += 1;
      throw new Error('cwd /work/missing does not exist');
    },
  });

  const requests: ProviderRequest[] = [];
  const provider: ModelProvider = {
    name: 'stuck',
    async generate(request) {
      requests.push(request);
      if (request.toolChoice === 'none') {
        return { parts: [{ type: 'text', text: 'The working directory is missing, so every command fails.' }] };
      }
      // The same input in a different key order is still the same call.
      const input = requests.length % 2 === 0 ? { command: 'ls', cwd: '/work/missing' } : { cwd: '/work/missing', command: 'ls' };
      return { parts: [{ type: 'tool-call', call: { id: `c${requests.length}`, toolName: 'shell.run', input } }] };
    },
  };

  const runner = new AgentRunner({ provider, tools, approvals: new AllowAllApprovalPolicy() });
  const session = await runner.run({
    sessionId: 'stuck-loop',
    agent: { id: 'ava', name: 'Ava', tools: ['*'] },
    userMessage: 'List the files',
  });

  assert.equal(ran, 3, 'stopped after three identical failures, not at maxTurns');
  assert.equal(session.status, 'completed');
  assert.equal(session.messages.at(-1)?.content, 'The working directory is missing, so every command fails.');
  const wrapUp = requests.at(-1)!;
  assert.equal(wrapUp.toolChoice, 'none');
  assert.match(transcriptOf(wrapUp).at(-1)?.content ?? '', /called shell\.run 3 times in a row/);
  // The runtime's note for one call, never something the person said.
  assert.equal(session.messages.some((message) => /called shell\.run 3 times/.test(message.content)), false);
});

test('failures that change between turns are not a loop', async () => {
  // A different input, or the same input failing differently, is the agent
  // trying something or learning something; only the identical repeat is
  // stopped early.
  const tools = new ToolRegistry();
  let ran = 0;
  tools.register({
    name: 'shell.run',
    async execute(input) {
      ran += 1;
      throw new Error(`no such file: ${String((input as { path?: string }).path)}`);
    },
  });

  let calls = 0;
  const provider: ModelProvider = {
    name: 'searching',
    async generate() {
      calls += 1;
      if (calls > 5) {
        return { parts: [{ type: 'text', text: 'None of those exist.' }] };
      }
      return { parts: [{ type: 'tool-call', call: { id: `c${calls}`, toolName: 'shell.run', input: { path: `/try/${calls}` } } }] };
    },
  };

  const runner = new AgentRunner({ provider, tools, approvals: new AllowAllApprovalPolicy() });
  const session = await runner.run({
    sessionId: 'searching',
    agent: { id: 'ava', name: 'Ava', tools: ['*'] },
    userMessage: 'Find the config',
  });

  assert.equal(ran, 5);
  assert.equal(session.status, 'completed');
  assert.equal(session.messages.at(-1)?.content, 'None of those exist.');
});

test('resume continues an existing session with new user input', async () => {
  const store = new InMemorySessionStore();
  const provider: ModelProvider = {
    name: 'chatty-provider',
    async generate({ session }) {
      const userTurns = session.messages.filter((message) => message.role === 'user').length;
      return { parts: [{ type: 'text', text: `Reply ${userTurns}` }] };
    },
  };

  const runner = new AgentRunner({ provider, store });

  await runner.run({
    sessionId: 'session-6',
    agent: { id: 'agent-6', name: 'Chat Agent', tools: ['*'] },
    userMessage: 'First message',
  });

  const resumed = await runner.resume({
    sessionId: 'session-6',
    userMessage: 'Second message',
  });

  assert.equal(resumed.status, 'completed');
  const contents = resumed.messages.map((message) => message.content);
  assert.deepEqual(contents, ['First message', 'Reply 1', 'Second message', 'Reply 2']);

  await assert.rejects(
    () => runner.resume({ sessionId: 'missing', userMessage: 'Hello?' }),
    /Session not found: missing/,
  );
});

test('tool allowlists apply to unregistered agents passed directly to run', async () => {
  const tools = new ToolRegistry();
  let toolRan = false;
  tools.register({
    name: 'secret-tool',
    async execute() {
      toolRan = true;
      return { ok: true };
    },
  });

  const provider: ModelProvider = {
    name: 'direct-agent-provider',
    async generate({ session, tools: offered }) {
      assert.equal(offered, undefined, 'unregistered restricted agent should be offered no tools');
      if (session.messages.at(-1)?.role === 'tool') {
        assert.match(session.messages.at(-1)?.toolResult?.error ?? '', /not permitted for agent direct-1/);
        return { parts: [{ type: 'text', text: 'Blocked, as expected.' }] };
      }
      return {
        parts: [
          { type: 'tool-call', call: { id: 'call-5', toolName: 'secret-tool', input: {} } },
        ],
      };
    },
  };

  // No AgentRegistry at all — the allowlist rides on the definition itself.
  const runner = new AgentRunner({ provider, tools });
  const session = await runner.run({
    sessionId: 'session-direct',
    agent: { id: 'direct-1', name: 'Direct Agent', tools: [] },
    userMessage: 'try the secret tool',
  });

  assert.equal(session.status, 'completed');
  assert.equal(toolRan, false);
});

test('credentials are scoped per agent and denied outside the allowlist', async () => {
  const { EnvCredentialResolver, scopeCredentials } = await import('../src/index.ts');

  const resolver = new EnvCredentialResolver({
    SLACK_TOKEN: 'xoxb-secret',
    ADMIN_KEY: 'root-secret',
  });

  const supportAgent = {
    id: 'support',
    name: 'Support',
    credentials: ['SLACK_TOKEN'],
  };

  const scoped = scopeCredentials(supportAgent, resolver);
  assert.equal(await scoped.get('SLACK_TOKEN'), 'xoxb-secret');
  await assert.rejects(() => scoped.get('ADMIN_KEY'), /not allowed to access credential: ADMIN_KEY/);

  const noCredsAgent = { id: 'bare', name: 'Bare', tools: ['*'] };
  const bare = scopeCredentials(noCredsAgent, resolver);
  await assert.rejects(() => bare.get('SLACK_TOKEN'), /not allowed to access credential/);
});

test('event handler errors are isolated and never fail the run', async () => {
  const captured: unknown[] = [];
  const bus = new EventBus({
    onError: (error) => {
      captured.push(error);
    },
  });
  bus.subscribe(() => {
    throw new Error('subscriber exploded');
  });

  const provider: ModelProvider = {
    name: 'quiet-provider',
    async generate() {
      return { parts: [{ type: 'text', text: 'Done.' }] };
    },
  };

  const runner = new AgentRunner({ provider, bus });
  const session = await runner.run({
    sessionId: 'session-7',
    agent: { id: 'agent-7', name: 'Stable Agent', tools: ['*'] },
    userMessage: 'Hello',
  });

  assert.equal(session.status, 'completed');
  assert.ok(captured.length > 0);
  assert.match(String(captured[0]), /subscriber exploded/);
});

test('executeHostedToolCall runs a tool with approvals, allowlists, and events', async () => {
  const events: string[] = [];
  const bus = new EventBus();
  bus.subscribe((event) => {
    events.push(event.type);
  });

  const tools = new ToolRegistry();
  tools.register({
    name: 'echo',
    async execute(input) {
      return { echoed: String(input.text).toUpperCase() };
    },
  });

  const provider: ModelProvider = {
    name: 'unused',
    async generate() {
      return { parts: [{ type: 'text', text: 'unused' }] };
    },
  };

  let deny = false;
  const runner = new AgentRunner({
    provider,
    tools,
    bus,
    approvals: {
      async approve() {
        return !deny;
      },
    },
  });
  await runner.initialize();

  const session: Session = {
    id: 'hosted-1',
    agent: { id: 'ava', name: 'Ava', tools: ['*'] },
    status: 'running',
    messages: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  // Approved call: executes and emits tool.called/tool.completed.
  const ok = await runner.executeHostedToolCall(session, { id: 'c1', toolName: 'echo', input: { text: 'hi' } });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.output, { echoed: 'HI' });

  // Denied call: the approval policy still gates hosted execution.
  deny = true;
  const denied = await runner.executeHostedToolCall(session, { id: 'c2', toolName: 'echo', input: { text: 'no' } });
  assert.equal(denied.ok, false);
  assert.match(denied.error ?? '', /denied by approval policy/);

  // Allowlisted agents stay scoped even when the provider drives the loop.
  const scoped: Session = { ...session, agent: { id: 'rex', name: 'Rex', tools: ['other.tool'] } };
  deny = false;
  const blocked = await runner.executeHostedToolCall(scoped, { id: 'c3', toolName: 'echo', input: { text: 'x' } });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error ?? '', /not permitted/);

  // The blocked call settles with tool.completed too (carrying the failed
  // result): every tool call emits exactly one settling event.
  assert.deepEqual(events, ['tool.called', 'tool.completed', 'tool.denied', 'tool.completed']);
});

test('streaming runners drain every provider.delta before the final provider.response', async () => {
  const order: string[] = [];
  const bus = new EventBus();
  bus.subscribe(async (event: StratusEvent) => {
    if (event.type === 'provider.delta') {
      // A deliberately slow subscriber: draining must still finish before
      // the final response is delivered.
      await new Promise((resolve) => setTimeout(resolve, 5));
      // Narrowed properly: only a tool-call delta carries a name, and
      // thinking/reset deltas carry nothing at all.
      const { delta } = event;
      const label = delta.type === 'text'
        ? delta.text
        : delta.type === 'tool-call' ? delta.toolName : delta.type;
      order.push(`delta:${label}`);
      return;
    }
    if (event.type === 'provider.response') {
      order.push('response');
    }
  });

  const provider: ModelProvider = {
    name: 'streaming-scripted',
    async generate({ onDelta }) {
      assert.ok(onDelta, 'streaming runner must hand providers a delta sink');
      await onDelta({ type: 'text', text: 'Hel' });
      await onDelta({ type: 'text', text: 'lo' });
      await onDelta({ type: 'tool-call', toolName: 'demo.echo' });
      return { parts: [{ type: 'text', text: 'Hello' }] };
    },
  };

  const runner = new AgentRunner({ provider, bus, streaming: true });
  await runner.initialize();
  await runner.run({
    sessionId: 'stream-1',
    agent: { id: 'streamer', name: 'Streamer', tools: ['*'] },
    userMessage: 'hi',
  });

  assert.deepEqual(order, ['delta:Hel', 'delta:lo', 'delta:demo.echo', 'response']);
});

test('non-streaming runners never hand providers a delta sink', async () => {
  const provider: ModelProvider = {
    name: 'plain',
    async generate({ onDelta }) {
      assert.equal(onDelta, undefined);
      return { parts: [{ type: 'text', text: 'ok' }] };
    },
  };

  const runner = new AgentRunner({ provider });
  await runner.initialize();
  const session = await runner.run({
    sessionId: 'plain-1',
    agent: { id: 'plain', name: 'Plain', tools: ['*'] },
    userMessage: 'hi',
  });
  assert.equal(session.status, 'completed');
});

test('aborting a run fails the session with a distinguishable reason', async () => {
  const controller = new AbortController();
  const tools = new ToolRegistry();
  tools.register({
    name: 'slow',
    async execute(_input, _session, context) {
      // The tool observes the turn's signal arriving through the executor.
      assert.equal(context?.signal, controller.signal);
      controller.abort();
      return { done: true };
    },
  });

  const provider: ModelProvider = {
    name: 'tool-then-text',
    async generate({ session, signal }) {
      assert.equal(signal, controller.signal, 'provider must receive the turn signal');
      if (session.messages.at(-1)?.role === 'tool') {
        return { parts: [{ type: 'text', text: 'never reached' }] };
      }
      return {
        parts: [
          { type: 'tool-call', call: { id: 'call-abort', toolName: 'slow', input: {} } },
        ],
      };
    },
  };

  const store = new InMemorySessionStore();
  const runner = new AgentRunner({ provider, tools, store, approvals: new AllowAllApprovalPolicy() });
  await runner.initialize();

  await assert.rejects(
    () =>
      runner.run({
        sessionId: 'abort-1',
        agent: { id: 'aborter', name: 'Aborter', tools: ['*'] },
        userMessage: 'go',
        signal: controller.signal,
      }),
    (error: Error) => error.name === 'RunAbortedError',
  );

  const session = await store.get('abort-1');
  assert.equal(session?.status, 'failed');
  assert.equal(session?.lastError, 'Run aborted');
});

test('an abort that names its reason fails the session with that reason', async () => {
  const controller = new AbortController();
  const reason = new RunAbortedError('Run aborted: the host said why');
  const provider: ModelProvider = {
    name: 'stalls',
    generate: ({ signal }) =>
      new Promise((_resolve, reject) => {
        // A provider that only notices the signal — with its own error, the
        // way an HTTP client rejects — never the host's reason.
        signal?.addEventListener('abort', () => reject(new Error('fetch aborted')), { once: true });
        controller.abort(reason);
      }),
  };

  const store = new InMemorySessionStore();
  const runner = new AgentRunner({ provider, store });
  await runner.initialize();
  const failed = new Promise<string>((resolve) => {
    runner.bus.subscribe((event) => {
      if (event.type === 'session.failed') {
        resolve(event.error);
      }
    });
  });

  await assert.rejects(
    () =>
      runner.run({
        sessionId: 'abort-reason-1',
        agent: { id: 'aborter', name: 'Aborter', tools: ['*'] },
        userMessage: 'go',
        signal: controller.signal,
      }),
    (error: unknown) => error === reason,
  );

  // The reason is what the record and the event carry — not the default,
  // and not the provider's own wording of having been cancelled.
  const session = await store.get('abort-reason-1');
  assert.equal(session?.status, 'failed');
  assert.equal(session?.lastError, 'Run aborted: the host said why');
  assert.equal(await failed, 'Run aborted: the host said why');
});

test('approval policies receive the turn signal in their context', async () => {
  const controller = new AbortController();
  const tools = new ToolRegistry();
  tools.register({ name: 'gated', async execute() { return null; } });

  let sawSignal: AbortSignal | undefined;
  const provider: ModelProvider = {
    name: 'one-call',
    async generate({ session }) {
      if (session.messages.at(-1)?.role === 'tool') {
        return { parts: [{ type: 'text', text: 'done' }] };
      }
      return { parts: [{ type: 'tool-call', call: { id: 'c1', toolName: 'gated', input: {} } }] };
    },
  };

  const runner = new AgentRunner({
    provider,
    tools,
    approvals: {
      async approve({ signal }) {
        sawSignal = signal;
        return true;
      },
    },
  });
  await runner.initialize();
  await runner.run({
    sessionId: 'approval-signal-1',
    agent: { id: 'gatee', name: 'Gatee', tools: ['*'] },
    userMessage: 'go',
    signal: controller.signal,
  });

  assert.equal(sawSignal, controller.signal);
});

test('resumed input is durable before any provider work begins', async () => {
  const store = new InMemorySessionStore();
  let storedAtGenerate: string[] = [];

  const provider: ModelProvider = {
    name: 'inspector',
    async generate({ session }) {
      const stored = await store.get(session.id);
      storedAtGenerate = (stored?.messages ?? []).filter((m) => m.role === 'user').map((m) => m.content);
      if (storedAtGenerate.length > 1) {
        throw new Error('provider crashed mid-turn');
      }
      return { parts: [{ type: 'text', text: 'first reply' }] };
    },
  };

  const runner = new AgentRunner({ provider, store });
  await runner.initialize();
  await runner.run({ sessionId: 'durable-1', agent: { id: 'a', name: 'A', tools: ['*'] }, userMessage: 'first' });

  await assert.rejects(() => runner.resume({ sessionId: 'durable-1', userMessage: 'second' }));
  // The resumed message was already saved when the provider started —
  // a crash after this point cannot lose accepted input.
  assert.deepEqual(storedAtGenerate, ['first', 'second']);
  const after = await store.get('durable-1');
  assert.deepEqual(after?.messages.filter((m) => m.role === 'user').map((m) => m.content), ['first', 'second']);
});

test('hosted tool calls persist their paired messages to the stored session', async () => {
  const store = new InMemorySessionStore();
  const tools = new ToolRegistry();
  // The call must be durable before the tool runs — a daemon killed
  // mid-tool must never hold a session whose side effects have no
  // recorded attempt (a recovery would replay them).
  let callDurableAtExecution = false;
  tools.register({
    name: 'demo.echo',
    async execute(input) {
      const mid = await store.get('hosted-1');
      callDurableAtExecution = Boolean(mid?.messages.some((m) => m.toolCalls?.[0]?.id === 'hc-1'));
      return { echoed: input };
    },
  });

  const provider: ModelProvider = {
    name: 'unused',
    async generate() {
      return { parts: [{ type: 'text', text: 'unused' }] };
    },
  };

  const runner = new AgentRunner({ provider, tools, store, approvals: new AllowAllApprovalPolicy() });
  await runner.initialize();

  const session = await store.create({
    id: 'hosted-1',
    agent: { id: 'a', name: 'A', tools: ['*'] },
    status: 'running',
    messages: [],
  });

  await runner.executeHostedToolCall(session, { id: 'hc-1', toolName: 'demo.echo', input: { text: 'hi' } });

  const stored = await store.get('hosted-1');
  const callMessage = stored?.messages.find((m) => m.toolCalls?.[0]?.id === 'hc-1');
  const resultMessage = stored?.messages.find((m) => m.toolResult?.callId === 'hc-1');
  assert.ok(callMessage, 'the tool call must be recorded in durable history');
  assert.ok(resultMessage, 'the tool result must be recorded in durable history');
  assert.equal(resultMessage.toolResult?.ok, true);
  assert.ok(callDurableAtExecution, 'the tool call must be saved before the tool executes');
});

test('kernel tool activity is saved as it happens, not only at turn end', async () => {
  const inner = new InMemorySessionStore();
  const snapshots: Session[] = [];
  const store = {
    create: (input: Omit<Session, 'createdAt' | 'updatedAt'>) => inner.create(input),
    get: (id: string) => inner.get(id),
    save: async (session: Session) => {
      snapshots.push(JSON.parse(JSON.stringify(session)) as Session);
      await inner.save(session);
    },
  };

  const tools = new ToolRegistry();
  tools.register({
    name: 'remember',
    parameters: { type: 'object', properties: {} },
    async execute() {
      return { remembered: true };
    },
  });

  const provider: ModelProvider = {
    name: 'p',
    async generate({ session }) {
      if (session.messages.at(-1)?.role === 'tool') {
        return { parts: [{ type: 'text', text: 'noted' }] };
      }
      return { parts: [{ type: 'tool-call', call: { id: 'call-9', toolName: 'remember', input: {} } }] };
    },
  };

  const runner = new AgentRunner({ provider, tools, store, approvals: new AllowAllApprovalPolicy() });
  await runner.run({
    sessionId: 'durable-tools-1',
    agent: { id: 'a', name: 'A', tools: ['*'] },
    userMessage: 'remember this',
  });

  // A save landed with the call recorded but not yet executed: a daemon
  // killed mid-tool leaves a session that shows the attempt, so a resume
  // does not replay the request and repeat the side effect.
  const callSaved = snapshots.find((snapshot) => {
    const last = snapshot.messages.at(-1);
    return last?.role === 'assistant' && (last.toolCalls?.length ?? 0) > 0;
  });
  assert.ok(callSaved, 'the tool call must be saved before execution');
  assert.equal(callSaved.status, 'running');

  // And a save landed with the result, before the final provider turn.
  const resultSaved = snapshots.find((snapshot) => {
    const last = snapshot.messages.at(-1);
    return last?.role === 'tool' && last.toolResult?.ok === true;
  });
  assert.ok(resultSaved, 'the tool result must be saved right after execution');
  assert.equal(resultSaved.status, 'running');

  assert.equal(snapshots.at(-1)?.status, 'completed');
});

test('rejected tool calls settle with a tool.completed event', async () => {
  const events: StratusEvent[] = [];
  const bus = new EventBus();
  bus.subscribe((event) => {
    events.push(event);
  });

  const provider: ModelProvider = {
    name: 'p',
    async generate({ session }) {
      if (session.messages.at(-1)?.role === 'tool') {
        return { parts: [{ type: 'text', text: 'fine' }] };
      }
      return { parts: [{ type: 'tool-call', call: { id: 'call-10', toolName: 'ghost', input: {} } }] };
    },
  };

  // Event consumers pairing a response's tool calls with settling events
  // (the gateway's phase-aware watchdog) rely on rejections settling too.
  const runner = new AgentRunner({ provider, bus });
  const session = await runner.run({
    sessionId: 'rejected-1',
    agent: { id: 'a', name: 'A', tools: ['*'] },
    userMessage: 'call a ghost',
  });

  assert.equal(session.status, 'completed');
  const settled = events.find(
    (event) => event.type === 'tool.completed' && event.result.callId === 'call-10',
  );
  assert.ok(settled, 'a rejected call must emit tool.completed');
  assert.equal(settled.type === 'tool.completed' && settled.result.ok, false);
  assert.match(settled.type === 'tool.completed' ? settled.result.error ?? '' : '', /Tool not found: ghost/);
});

test('resume reconciles a tool call whose result was never recorded', async () => {
  const store = new InMemorySessionStore();
  const now = new Date().toISOString();
  // The durable shape a daemon crash leaves behind: the call was saved
  // before execution, the result never landed.
  await store.create({
    id: 'dangling-1',
    agent: { id: 'a', name: 'A', tools: ['*'] },
    status: 'running',
    messages: [
      { id: 'u1', role: 'user', content: 'remember it', createdAt: now },
      {
        id: 'a1',
        role: 'assistant',
        content: '',
        createdAt: now,
        toolCalls: [{ id: 'c-lost', toolName: 'remember', input: { fact: 'x' } }],
      },
    ],
  });

  let sawInterruptedResult = false;
  const provider: ModelProvider = {
    name: 'p',
    async generate({ session }) {
      // The provider must see a well-formed history: every call answered.
      sawInterruptedResult = session.messages.some(
        (m) => m.role === 'tool' && m.toolResult?.callId === 'c-lost' && m.toolResult.ok === false,
      );
      return { parts: [{ type: 'text', text: 'recovered' }] };
    },
  };

  const runner = new AgentRunner({ provider, store });
  const session = await runner.resume({ sessionId: 'dangling-1', userMessage: 'continue' });

  assert.equal(session.status, 'completed');
  assert.ok(sawInterruptedResult, 'the dangling call must be answered before provider work');
  const callIndex = session.messages.findIndex((m) => m.toolCalls?.[0]?.id === 'c-lost');
  const synthetic = session.messages[callIndex + 1];
  assert.equal(synthetic?.role, 'tool');
  assert.equal(synthetic?.toolResult?.callId, 'c-lost');
  assert.equal(synthetic?.toolResult?.ok, false);
  assert.match(synthetic?.toolResult?.error ?? '', /interrupted/i);
  assert.equal(session.messages.at(-1)?.content, 'recovered');
});

test('every tool call in a response is durable before the first executes', async () => {
  const inner = new InMemorySessionStore();
  const snapshots: Session[] = [];
  const store = {
    create: (input: Omit<Session, 'createdAt' | 'updatedAt'>) => inner.create(input),
    get: (id: string) => inner.get(id),
    save: async (session: Session) => {
      snapshots.push(JSON.parse(JSON.stringify(session)) as Session);
      await inner.save(session);
    },
  };

  const tools = new ToolRegistry();
  let callSetDurableAtFirstExecution = false;
  tools.register({
    name: 'step',
    parameters: { type: 'object', properties: {} },
    async execute() {
      // At the FIRST execution, both calls must already be saved —
      // provider replay state carries the whole response, so a partially
      // persisted call set replays tool uses that reconciliation could
      // never answer.
      if (!callSetDurableAtFirstExecution) {
        const stored = await inner.get('multi-call-1');
        const persistedCallIds = (stored?.messages ?? [])
          .flatMap((m) => m.toolCalls ?? [])
          .map((c) => c.id);
        callSetDurableAtFirstExecution =
          persistedCallIds.includes('mc-1') && persistedCallIds.includes('mc-2');
      }
      return { done: true };
    },
  });

  const provider: ModelProvider = {
    name: 'p',
    async generate({ session }) {
      if (session.messages.at(-1)?.role === 'tool') {
        return { parts: [{ type: 'text', text: 'both ran' }] };
      }
      return {
        parts: [
          { type: 'tool-call', call: { id: 'mc-1', toolName: 'step', input: {} } },
          { type: 'tool-call', call: { id: 'mc-2', toolName: 'step', input: {} } },
        ],
      };
    },
  };

  const runner = new AgentRunner({ provider, tools, store, approvals: new AllowAllApprovalPolicy() });
  const session = await runner.run({
    sessionId: 'multi-call-1',
    agent: { id: 'a', name: 'A', tools: ['*'] },
    userMessage: 'do two things',
  });

  assert.equal(session.status, 'completed');
  assert.ok(callSetDurableAtFirstExecution, 'both calls must be saved before the first runs');
  const resultIds = session.messages.filter((m) => m.role === 'tool').map((m) => m.toolResult?.callId);
  assert.deepEqual(resultIds, ['mc-1', 'mc-2']);
});

test('reconciliation matches repeated tool-call ids by occurrence', async () => {
  const store = new InMemorySessionStore();
  const now = new Date().toISOString();
  // Endpoints that omit ids get a synthesized one per response — the same
  // id twice. The first occurrence was answered; the second is dangling.
  await store.create({
    id: 'dup-id-1',
    agent: { id: 'a', name: 'A', tools: ['*'] },
    status: 'running',
    messages: [
      { id: 'u1', role: 'user', content: 'step one', createdAt: now },
      {
        id: 'a1', role: 'assistant', content: '', createdAt: now,
        toolCalls: [{ id: 'tool-call-1', toolName: 'step', input: { n: 1 } }],
      },
      {
        id: 't1', role: 'tool', name: 'step', content: '{"ok":true}', createdAt: now,
        toolResult: { callId: 'tool-call-1', toolName: 'step', ok: true, output: { n: 1 } },
      },
      {
        id: 'a2', role: 'assistant', content: '', createdAt: now,
        toolCalls: [{ id: 'tool-call-1', toolName: 'step', input: { n: 2 } }],
      },
    ],
  });

  let historyWellFormed = false;
  const provider: ModelProvider = {
    name: 'p',
    async generate({ session }) {
      // Every call occurrence must be directly followed by a result.
      const dangling = session.messages.some((message, index) => {
        if (message.role !== 'assistant' || !message.toolCalls?.length) {
          return false;
        }
        return session.messages[index + 1]?.role !== 'tool';
      });
      historyWellFormed = !dangling;
      return { parts: [{ type: 'text', text: 'resumed' }] };
    },
  };

  const runner = new AgentRunner({ provider, store });
  const session = await runner.resume({ sessionId: 'dup-id-1', userMessage: 'continue' });

  assert.equal(session.status, 'completed');
  assert.ok(historyWellFormed, 'every call occurrence must be answered before provider work');
  const results = session.messages.filter((m) => m.role === 'tool' && m.toolResult?.callId === 'tool-call-1');
  assert.equal(results.length, 2, 'the second occurrence needs its own result');
  assert.equal(results[0]?.toolResult?.ok, true);
  assert.equal(results[1]?.toolResult?.ok, false);
  assert.match(results[1]?.toolResult?.error ?? '', /interrupted/i);
});

test('the response is durable before provider.response reaches subscribers', async () => {
  const inner = new InMemorySessionStore();
  const order: string[] = [];
  const store = {
    create: (input: Omit<Session, 'createdAt' | 'updatedAt'>) => inner.create(input),
    get: (id: string) => inner.get(id),
    save: async (session: Session) => {
      const last = session.messages.at(-1);
      order.push(`save:${last?.role}:${last?.content ?? ''}`);
      await inner.save(session);
    },
  };

  const bus = new EventBus();
  bus.subscribe((event) => {
    if (event.type === 'provider.response') {
      // A channel could publish the answer the instant this fires — the
      // store must already hold it.
      order.push('response-event');
    }
  });

  const provider: ModelProvider = {
    name: 'p',
    async generate() {
      return { parts: [{ type: 'text', text: 'the answer' }] };
    },
  };

  const runner = new AgentRunner({ provider, store, bus });
  await runner.run({
    sessionId: 'durable-response-1',
    agent: { id: 'a', name: 'A', tools: ['*'] },
    userMessage: 'ask',
  });

  const saveIndex = order.indexOf('save:assistant:the answer');
  const eventIndex = order.indexOf('response-event');
  assert.ok(saveIndex >= 0, 'the text-only response must be saved');
  assert.ok(eventIndex >= 0, 'provider.response must fire');
  assert.ok(saveIndex < eventIndex, `the save must precede the event: ${JSON.stringify(order)}`);
});

// ---- restart recovery ------------------------------------------------------

/**
 * A three-call response with a gated tool, and a policy that never answers
 * — the shape a daemon dies in when someone was still deciding.
 *
 * `ran` records real executions across BOTH halves of the test, which is
 * how re-execution would show up: a recovered turn that replayed the
 * response would run `first` a second time.
 */
const parkedTurnHarness = () => {
  const ran: string[] = [];
  const store = new InMemorySessionStore();
  const tools = new ToolRegistry();

  for (const name of ['first', 'gated', 'third']) {
    tools.register({
      name,
      // `first` and `third` run unattended; only `gated` reaches a human.
      risk: name === 'gated' ? 'gated' : 'safe',
      async execute() {
        ran.push(name);
        return { name };
      },
    });
  }

  const response = {
    parts: [
      { type: 'tool-call' as const, call: { id: 'c1', toolName: 'first', input: {} } },
      { type: 'tool-call' as const, call: { id: 'c2', toolName: 'gated', input: {} } },
      { type: 'tool-call' as const, call: { id: 'c3', toolName: 'third', input: {} } },
    ],
  };

  let turns = 0;
  const provider: ModelProvider = {
    name: 'fake',
    async generate() {
      turns += 1;
      return turns === 1 ? response : { parts: [{ type: 'text', text: 'done' }] };
    },
  };

  return { ran, store, tools, provider, providerTurns: () => turns };
};

/**
 * Runs until the turn parks, then walks away from it — the honest
 * simulation of `kill -9` mid-approval. The run is deliberately never
 * awaited and never aborted: an abort is a *decision* the policy would
 * observe and the turn would continue from, which is the opposite of a
 * process that stopped existing. The promise simply never settles, which
 * keeps nothing alive.
 *
 * Returns once the checkpoint is durable, since that is exactly what a
 * restarting daemon would find — gated on the record itself, never on a
 * delay.
 */
const parkAndAbandon = async (
  store: InMemorySessionStore,
  tools: ToolRegistry,
  provider: ModelProvider,
  sessionId: string,
  // How many gated calls are refused before one parks: the turns a message
  // had already failed when the process died.
  deniedFirst = 0,
): Promise<void> => {
  let denied = 0;
  const dying = new AgentRunner({
    provider,
    tools,
    store,
    approvals: {
      // Waves safe calls through and hangs on the gated one, as a real
      // policy does — the runner asks about every call, so a policy that
      // blocked on all of them would stall before the turn ever parked.
      approve: ({ risk }) => {
        if (risk === 'safe') {
          return Promise.resolve(true);
        }
        if (denied < deniedFirst) {
          denied += 1;
          return Promise.resolve(false);
        }
        return new Promise<boolean>(() => {});
      },
    },
  });
  void dying.run({
    sessionId,
    agent: { id: 'ava', name: 'Ava', tools: ['*'] },
    userMessage: 'go',
  }).catch(() => undefined);

  await new Promise<void>((resolve, reject) => {
    // Bounded so a regression fails this assertion instead of hanging a
    // suite that has no timeout of its own. `polling` stops the loop as
    // well as settling the promise: a setImmediate chain keeps the event
    // loop alive by itself, so one left running past the deadline would
    // hang the suite anyway — the exact failure the bound exists to avoid.
    let polling = true;
    const giveUp = setTimeout(() => {
      polling = false;
      reject(new Error(`${sessionId} never parked`));
    }, 5_000);
    const wait = async (): Promise<void> => {
      if (!polling) {
        return;
      }
      const stored = await store.get(sessionId);
      if (stored && readPendingApproval(stored)) {
        polling = false;
        clearTimeout(giveUp);
        resolve();
        return;
      }
      setImmediate(() => void wait());
    };
    void wait();
  });
};

const pairing = (session: Session): { calls: string[]; results: string[] } => {
  const calls: string[] = [];
  const results: string[] = [];
  for (const message of session.messages) {
    for (const call of message.toolCalls ?? []) {
      calls.push(call.id);
    }
    if (message.toolResult) {
      results.push(message.toolResult.callId);
    }
  }
  return { calls, results };
};

test('a turn parked on approval checkpoints what has not run, and clears it on a decision', async () => {
  const { store, tools, provider } = parkedTurnHarness();
  let parked: Session | undefined;

  const runner = new AgentRunner({
    provider,
    tools,
    store,
    approvals: {
      async approve({ session, call }) {
        // Captured only for the gated call. The policy is consulted for
        // every call — it is the policy, not the runner, that waves safe
        // ones through — so the two safe calls around this one would
        // otherwise overwrite the snapshot with an unparked session.
        if (call.toolName === 'gated') {
          // Read from the store rather than the in-memory session: the
          // point is that a separate process could see this.
          parked = await store.get(session.id);
        }
        return true;
      },
    },
  });

  const session = await runner.run({
    sessionId: 'parked-1',
    agent: { id: 'ava', name: 'Ava', tools: ['*'] },
    userMessage: 'go',
  });

  assert.equal(parked?.status, 'pending_approval');
  const record = readPendingApproval(parked!);
  // The call itself, not a reference to it: ids repeat across turns when a
  // provider omits them, so looking one up could find an earlier turn's.
  assert.deepEqual(record?.call, { id: 'c2', toolName: 'gated', input: {} });
  // The queue behind it, so recovery can finish the response.
  assert.deepEqual(record?.remaining.map((call) => call.id), ['c3']);
  assert.ok(record?.parkedAt, 'the wait is timestamped, so its window can be honoured later');

  // And it is gone the moment the decision lands — the record describes a
  // window in which nothing has happened, so it must not outlive one.
  assert.equal(readPendingApproval(session), undefined);
  assert.equal(session.status, 'completed');
});

test('a recovered turn resumes the exact parked call without replaying what already ran', async () => {
  const { ran, store, tools, provider, providerTurns } = parkedTurnHarness();

  // First half: the daemon dies while the approver is deciding.
  await parkAndAbandon(store, tools, provider, 'recover-1');

  assert.deepEqual(ran, ['first'], 'only the call before the parked one ran');

  // Second half: a fresh runner over the same store, as a restarted daemon
  // is. Its approver says yes.
  const revived = new AgentRunner({
    provider,
    tools,
    store,
    approvals: { async approve() { return true; } },
  });
  const recovered = await revived.recoverPendingApproval('recover-1');

  assert.ok(recovered, 'the parked turn was recoverable');
  // Idempotency: `first` ran once, before the crash, and its result was
  // already durable. Replaying the response would show up as a second one.
  assert.deepEqual(ran, ['first', 'gated', 'third']);
  // Pairing: every tool_use in the response has its tool_result, including
  // the call queued behind the parked one.
  const { calls, results } = pairing(recovered);
  assert.deepEqual(calls, ['c1', 'c2', 'c3']);
  assert.deepEqual(results, ['c1', 'c2', 'c3']);
  assert.equal(recovered.status, 'completed');
  assert.equal(readPendingApproval(recovered), undefined);
  // The turn continued to the provider after draining, rather than stopping
  // at the recovered calls.
  assert.ok(providerTurns() >= 2, `expected the loop to continue, saw ${providerTurns()} provider turn(s)`);
});

/**
 * Runs until the gated call parks, then stops the run with `reason` while
 * it waits, the way a daemon's stop does. The policy answers as the
 * remote one does when its turn is aborted mid-wait: a "no" it never got
 * from a person.
 */
const parkThenStop = async (reason: RunAbortedError, sessionId: string) => {
  const harness = parkedTurnHarness();
  const events: string[] = [];
  const bus = new EventBus();
  bus.subscribe((event) => {
    events.push(event.type);
  });
  let parked!: () => void;
  const parkedNow = new Promise<void>((resolve) => { parked = resolve; });
  const controller = new AbortController();
  const runner = new AgentRunner({
    provider: harness.provider,
    tools: harness.tools,
    store: harness.store,
    bus,
    approvals: {
      approve: ({ risk, signal }) => {
        if (risk === 'safe') {
          return Promise.resolve(true);
        }
        parked();
        return new Promise<boolean>((resolve) => {
          signal?.addEventListener('abort', () => resolve(false), { once: true });
        });
      },
    },
  });
  const ended = runner.run({
    sessionId,
    agent: { id: 'ava', name: 'Ava', tools: ['*'] },
    userMessage: 'go',
    signal: controller.signal,
  }).then(() => undefined, (error: unknown) => error);
  await parkedNow;
  controller.abort(reason);
  return { ...harness, events, error: await ended };
};

test('a planned stop while a call waits on a person leaves it parked, and the next start asks again', async () => {
  const stopped = await parkThenStop(new RunAbortedError('stratusd is restarting', { resumable: true }), 'planned-stop');

  assert.ok(stopped.error instanceof RunAbortedError && stopped.error.resumable, String(stopped.error));
  const left = await stopped.store.get('planned-stop');
  // Exactly what a crash mid-wait leaves: still parked, the checkpoint
  // whole, and no answer recorded for the call. Unkeyed, too: a crash's
  // parked turn is recovered either way.
  assert.equal(left?.status, 'pending_approval');
  assert.deepEqual(readPendingApproval(left!)?.call, { id: 'c2', toolName: 'gated', input: {} });
  assert.deepEqual(readPendingApproval(left!)?.remaining.map((call) => call.id), ['c3']);
  assert.deepEqual(pairing(left!).results, ['c1'], 'the parked call has no result, not a denial');
  assert.equal(left?.lastError, undefined);
  assert.deepEqual(stopped.ran, ['first']);
  assert.ok(!stopped.events.includes('tool.denied'), stopped.events.join(','));
  assert.ok(!stopped.events.includes('session.failed'), stopped.events.join(','));

  // The next start asks about the same call, and a yes runs it once.
  const asked: string[] = [];
  const revived = new AgentRunner({
    provider: stopped.provider,
    tools: stopped.tools,
    store: stopped.store,
    approvals: {
      async approve({ call, risk }) {
        if (risk !== 'safe') {
          asked.push(call.id);
        }
        return true;
      },
    },
  });
  const recovered = await revived.recoverPendingApproval('planned-stop');
  assert.deepEqual(asked, ['c2']);
  assert.deepEqual(stopped.ran, ['first', 'gated', 'third']);
  assert.equal(recovered?.status, 'completed');
  assert.deepEqual(pairing(recovered!).results, ['c1', 'c2', 'c3']);
});

test('a stop that is not a planned one still ends a waiting call and fails the turn', async () => {
  const stopped = await parkThenStop(new RunAbortedError('Stopped from Slack by U1'), 'person-stop');

  assert.ok(stopped.error instanceof RunAbortedError && !stopped.error.resumable, String(stopped.error));
  const left = await stopped.store.get('person-stop');
  assert.equal(left?.status, 'failed');
  assert.equal(left?.lastError, 'Stopped from Slack by U1');
  assert.equal(readPendingApproval(left!), undefined, 'nothing is left for a restart to ask again');
  assert.deepEqual(stopped.ran, ['first']);
});

test('a recovered turn\'s failure counts toward the repeated-failure stop', async () => {
  // A recovered turn is one the provider already took. Leaving its result
  // out of the count let a call denied after a restart be asked about a
  // fourth time before the message stopped.
  const store = new InMemorySessionStore();
  const tools = new ToolRegistry();
  tools.register({ name: 'gated', risk: 'gated', async execute() { return { ran: true }; } });
  let requests = 0;
  const provider: ModelProvider = {
    name: 'insistent',
    async generate(request) {
      requests += 1;
      if (request.toolChoice === 'none') {
        return { parts: [{ type: 'text', text: 'It keeps being refused.' }] };
      }
      return { parts: [{ type: 'tool-call', call: { id: `g${requests}`, toolName: 'gated', input: { x: 1 } } }] };
    },
  };

  await parkAndAbandon(store, tools, provider, 'recover-count');

  let asked = 0;
  const revived = new AgentRunner({
    provider,
    tools,
    store,
    approvals: {
      async approve() {
        asked += 1;
        return false;
      },
    },
  });
  const recovered = await revived.recoverPendingApproval('recover-count');

  assert.equal(recovered?.status, 'completed');
  assert.equal(asked, 3, 'the recovered denial is the first of the three');
  assert.equal(recovered?.messages.at(-1)?.content, 'It keeps being refused.');

  // The same when the parked call's deadline passed while the daemon was
  // down: recovery refuses it without asking, and that refusal counts too,
  // so only two more are asked about.
  await parkAndAbandon(store, tools, provider, 'recover-expired');
  asked = 0;
  const expired = await revived.recoverPendingApproval('recover-expired', { denyPending: true });
  assert.equal(expired?.status, 'completed');
  assert.equal(asked, 2, 'the expired denial is the first of the three');
});

test('failures before the restart still count toward the repeated-failure stop', async () => {
  // Refused once, then parked on the same call, then the daemon died. The
  // counter died with it, so counting from the recovered turn alone let the
  // message fail four times running instead of three.
  const store = new InMemorySessionStore();
  const tools = new ToolRegistry();
  tools.register({ name: 'gated', risk: 'gated', async execute() { return { ran: true }; } });
  let requests = 0;
  const provider: ModelProvider = {
    name: 'insistent',
    async generate(request) {
      requests += 1;
      if (request.toolChoice === 'none') {
        return { parts: [{ type: 'text', text: 'It keeps being refused.' }] };
      }
      return { parts: [{ type: 'tool-call', call: { id: `g${requests}`, toolName: 'gated', input: { x: 1 } } }] };
    },
  };

  await parkAndAbandon(store, tools, provider, 'recover-earlier', 1);

  let asked = 0;
  const revived = new AgentRunner({
    provider,
    tools,
    store,
    approvals: {
      async approve() {
        asked += 1;
        return false;
      },
    },
  });
  const recovered = await revived.recoverPendingApproval('recover-earlier');

  assert.equal(recovered?.status, 'completed');
  assert.equal(asked, 2, 'the denial before the restart and the recovered one are the first two of three');
  assert.equal(recovered?.messages.at(-1)?.content, 'It keeps being refused.');
});

test('a streak that a later response broke does not stop a recovered message', async () => {
  // An older build let a message fail the same way more than three times;
  // a response after that succeeded, and the next one parked. Recovery
  // replays the whole message, and a stop latched at the third failure
  // wrapped it up although the streak had ended two responses ago.
  const store = new InMemorySessionStore();
  const tools = new ToolRegistry();
  tools.register({ name: 'ok', risk: 'safe', async execute() { return { fine: true }; } });
  tools.register({ name: 'gated', risk: 'gated', async execute() { return { ran: true }; } });
  let requests = 0;
  const provider: ModelProvider = {
    name: 'insistent',
    async generate(request) {
      requests += 1;
      if (request.toolChoice === 'none') {
        return { parts: [{ type: 'text', text: 'It keeps being refused.' }] };
      }
      return { parts: [{ type: 'tool-call', call: { id: `g${requests}`, toolName: 'gated', input: { x: 1 } } }] };
    },
  };

  await parkAndAbandon(store, tools, provider, 'recover-broken-streak', 1);

  // The history the older build left: two more of the same refusal, then a
  // response that succeeded, all ahead of the parked one.
  const stored = (await store.get('recover-broken-streak'))!;
  const parkedAt = stored.messages.findLastIndex((message) => message.role === 'assistant');
  const [refused, refusal] = stored.messages.slice(parkedAt - 2, parkedAt);
  const copy = (suffix: string) => [
    { ...refused!, id: `${refused!.id}-${suffix}`, toolCalls: refused!.toolCalls!.map((call) => ({ ...call, id: `${call.id}-${suffix}` })) },
    { ...refusal!, id: `${refusal!.id}-${suffix}`, toolResult: { ...refusal!.toolResult!, callId: `${refusal!.toolResult!.callId}-${suffix}` } },
  ];
  const succeeded = [
    { ...refused!, id: 'ok-call', toolCalls: [{ id: 'o1', toolName: 'ok', input: {} }] },
    { ...refusal!, id: 'ok-result', toolResult: { callId: 'o1', toolName: 'ok', ok: true, output: { fine: true } } },
  ];
  stored.messages.splice(parkedAt, 0, ...copy('a'), ...copy('b'), ...succeeded);
  await store.save(stored);

  let asked = 0;
  const revived = new AgentRunner({
    provider,
    tools,
    store,
    approvals: {
      async approve() {
        asked += 1;
        return false;
      },
    },
  });
  const recovered = await revived.recoverPendingApproval('recover-broken-streak');

  assert.equal(recovered?.status, 'completed');
  assert.equal(asked, 3, 'the recovered denial starts a new streak of three');
});

test('a recovered turn is counted as its whole response, so a call that succeeded before the park resets the count', async () => {
  // The checkpoint holds the parked call and what queued behind it, not the
  // calls that ran before it. Counting only those read a turn with a
  // success in it as entirely failed.
  const store = new InMemorySessionStore();
  const tools = new ToolRegistry();
  tools.register({ name: 'ok', risk: 'safe', async execute() { return { fine: true }; } });
  tools.register({ name: 'gated', risk: 'gated', async execute() { return { ran: true }; } });
  let requests = 0;
  const provider: ModelProvider = {
    name: 'mixed-then-insistent',
    async generate(request) {
      requests += 1;
      if (request.toolChoice === 'none') {
        return { parts: [{ type: 'text', text: 'Still refused.' }] };
      }
      const gated = { type: 'tool-call' as const, call: { id: `g${requests}`, toolName: 'gated', input: { x: 1 } } };
      return requests === 1
        ? { parts: [{ type: 'tool-call', call: { id: 'o1', toolName: 'ok', input: {} } }, gated] }
        : { parts: [gated] };
    },
  };

  await parkAndAbandon(store, tools, provider, 'recover-mixed');

  let asked = 0;
  const revived = new AgentRunner({
    provider,
    tools,
    store,
    approvals: {
      async approve({ risk }) {
        if (risk === 'safe') {
          return true;
        }
        asked += 1;
        return false;
      },
    },
  });
  const recovered = await revived.recoverPendingApproval('recover-mixed');

  assert.equal(recovered?.status, 'completed');
  // The recovered turn held a success, so it is not the first of three:
  // three more identical failures are needed after it.
  assert.equal(asked, 4);
});

test('a recovery that denies the parked call still drains the queue behind it', async () => {
  const { ran, store, tools, provider } = parkedTurnHarness();

  await parkAndAbandon(store, tools, provider, 'recover-deny');

  let asked = 0;
  const revived = new AgentRunner({
    provider,
    tools,
    store,
    approvals: {
      async approve() {
        asked += 1;
        return true;
      },
    },
  });
  // What an outlived window does: refuse the parked call without asking.
  const recovered = await revived.recoverPendingApproval('recover-deny', { denyPending: true });

  assert.ok(recovered);
  // The parked call never ran and nobody was asked about it…
  assert.equal(ran.includes('gated'), false);
  // …but the calls behind it were never asked about either, so they still
  // face the policy normally rather than inheriting the refusal.
  assert.deepEqual(ran, ['first', 'third']);
  // Exactly one call reached the policy: `third`. `first` had already run
  // before the crash, and `gated` was refused without asking. (The runner
  // consults the policy for every call it executes — it is the policy that
  // waves `safe` through, not the runner.)
  assert.equal(asked, 1);

  // Pairing survives a denial: the refusal is a tool_result like any other.
  const { calls, results } = pairing(recovered);
  assert.deepEqual(calls, ['c1', 'c2', 'c3']);
  assert.deepEqual(results, ['c1', 'c2', 'c3']);
  const denied = recovered.messages.find((message) => message.toolResult?.callId === 'c2');
  assert.equal(denied?.toolResult?.ok, false);
  assert.match(denied?.toolResult?.error ?? '', /denied by approval policy/);
});

test('a call interrupted mid-execution is not recoverable, only a parked one is', async () => {
  // The distinction the checkpoint exists to draw. A tool that started and
  // died leaves the same trace as one that never started — a call with no
  // result — and only the record can tell them apart. Without it, recovery
  // would re-run side effects that already happened.
  const store = new InMemorySessionStore();
  const now = new Date().toISOString();
  await store.create({
    id: 'mid-flight',
    agent: { id: 'ava', name: 'Ava', tools: ['*'] },
    status: 'running',
    messages: [
      { id: 'm1', role: 'user', content: 'go', createdAt: now },
      {
        id: 'm2',
        role: 'assistant',
        content: '',
        createdAt: now,
        toolCalls: [{ id: 'c9', toolName: 'gated', input: {} }],
      },
    ],
  });

  const { tools } = parkedTurnHarness();
  const talker: ModelProvider = {
    name: 'fake',
    async generate() {
      return { parts: [{ type: 'text', text: 'ok' }] };
    },
  };
  const runner = new AgentRunner({
    provider: talker,
    tools,
    store,
    approvals: { async approve() { return true; } },
  });

  assert.equal(
    await runner.recoverPendingApproval('mid-flight'),
    undefined,
    'a dangling call with no checkpoint must not be re-entered',
  );

  // resume() still closes it the conservative way, unchanged by any of this.
  const resumed = await runner.resume({ sessionId: 'mid-flight', userMessage: 'still there?' });
  const closed = resumed.messages.find((message) => message.toolResult?.callId === 'c9');
  assert.match(closed?.toolResult?.error ?? '', /may not have run to completion/);
});

test('a parked call is recovered by identity, not by an id an earlier turn also used', async () => {
  // The OpenAI-compatible adapter synthesizes `tool-call-1`, `tool-call-2`
  // per response whenever an endpoint omits ids, so the same id recurs
  // every turn — which is why reconcileInterruptedToolCalls already matches
  // by occurrence. A checkpoint that named its call by id would let
  // recovery find turn one's call and execute it with turn one's input:
  // replaying a side effect while appearing to recover a different one.
  const ran: Array<Record<string, unknown>> = [];
  const store = new InMemorySessionStore();
  const tools = new ToolRegistry();
  tools.register({
    name: 'write',
    risk: 'gated',
    async execute(input) {
      ran.push(input);
      return { ok: true };
    },
  });

  let turns = 0;
  const provider: ModelProvider = {
    name: 'fake',
    async generate() {
      turns += 1;
      // Both turns reuse `tool-call-1`, with different arguments.
      if (turns <= 2) {
        return {
          parts: [{
            type: 'tool-call' as const,
            call: { id: 'tool-call-1', toolName: 'write', input: { target: turns === 1 ? 'first' : 'second' } },
          }],
        };
      }
      return { parts: [{ type: 'text', text: 'done' }] };
    },
  };

  // Turn one approves and runs; turn two parks.
  let approvals = 0;
  const dying = new AgentRunner({
    provider,
    tools,
    store,
    approvals: {
      approve: () => {
        approvals += 1;
        return approvals === 1 ? Promise.resolve(true) : new Promise<boolean>(() => {});
      },
    },
  });
  void dying.run({
    sessionId: 'reused-ids',
    agent: { id: 'ava', name: 'Ava', tools: ['*'] },
    userMessage: 'go',
  }).catch(() => undefined);

  await new Promise<void>((resolve, reject) => {
    let polling = true;
    const giveUp = setTimeout(() => {
      polling = false;
      reject(new Error('never parked'));
    }, 5_000);
    const wait = async (): Promise<void> => {
      if (!polling) {
        return;
      }
      const stored = await store.get('reused-ids');
      if (stored && readPendingApproval(stored)) {
        polling = false;
        clearTimeout(giveUp);
        resolve();
        return;
      }
      setImmediate(() => void wait());
    };
    void wait();
  });

  assert.deepEqual(ran, [{ target: 'first' }], 'only turn one ran before the crash');

  const revived = new AgentRunner({
    provider,
    tools,
    store,
    approvals: { async approve() { return true; } },
  });
  await revived.recoverPendingApproval('reused-ids');

  // The recovered call is turn TWO's, with turn two's input. Resolving the
  // id against the transcript would have re-run `first`.
  assert.deepEqual(ran, [{ target: 'first' }, { target: 'second' }]);
});

test('a hosted tool call is never checkpointed, so a restart fails it cleanly', async () => {
  // 04 excludes the SDK path from the resume-the-exact-call guarantee on
  // purpose: recovery re-enters the KERNEL loop, and it cannot rebuild an
  // SDK inner loop or the handler waiting to consume this result. A
  // checkpoint here would have a restart execute the call and then continue
  // from a state the hosting provider never produced. No checkpoint is the
  // clean failure that doc asks for.
  const store = new InMemorySessionStore();
  const tools = new ToolRegistry();
  tools.register({
    name: 'gated',
    risk: 'gated',
    async execute() {
      return { ok: true };
    },
  });

  let parked: Session | undefined;
  const runner = new AgentRunner({
    provider: { name: 'fake', async generate() { return { parts: [{ type: 'text', text: 'ok' }] }; } },
    tools,
    store,
    approvals: {
      async approve({ session }) {
        parked = await store.get(session.id);
        return true;
      },
    },
  });

  const session = await runner.run({
    sessionId: 'hosted-1',
    agent: { id: 'ava', name: 'Ava', tools: ['*'] },
    userMessage: 'go',
  });
  await runner.executeHostedToolCall(session, { id: 'h1', toolName: 'gated', input: {} });

  // Asked about — the gate still applies on the hosted path…
  assert.ok(parked, 'the policy was consulted');
  // …but nothing durable claims the call is re-enterable.
  assert.equal(readPendingApproval(parked!), undefined);
  assert.notEqual(parked!.status, 'pending_approval');

  const stored = await store.get('hosted-1');
  assert.equal(readPendingApproval(stored!), undefined);
  assert.equal(await runner.recoverPendingApproval('hosted-1'), undefined);
});

test('a recovered call is re-asked with the time it originally parked', async () => {
  // Otherwise every restart hands the request a fresh full window, and a
  // crash-looping daemon keeps one alive forever — the opposite of
  // honouring the deadline it was given.
  const parkedAt = new Date(Date.now() - 3_600_000).toISOString();
  const store = new InMemorySessionStore();
  const tools = new ToolRegistry();
  tools.register({
    name: 'gated',
    risk: 'gated',
    async execute() {
      return { ok: true };
    },
  });

  const now = new Date().toISOString();
  const call = { id: 'c1', toolName: 'gated', input: {} };
  await store.create({
    id: 'carried-park',
    agent: { id: 'ava', name: 'Ava', tools: ['*'] },
    status: 'pending_approval',
    messages: [
      { id: 'm1', role: 'user', content: 'go', createdAt: now },
      { id: 'm2', role: 'assistant', content: '', createdAt: now, toolCalls: [call] },
    ],
    metadata: { [PENDING_APPROVAL_METADATA_KEY]: { call, remaining: [], parkedAt } },
  });

  const seen: Array<string | undefined> = [];
  const runner = new AgentRunner({
    provider: { name: 'fake', async generate() { return { parts: [{ type: 'text', text: 'ok' }] }; } },
    tools,
    store,
    approvals: {
      async approve(context) {
        seen.push(context.parkedAt);
        return true;
      },
    },
  });

  await runner.recoverPendingApproval('carried-park');

  // The transport is told when the wait began, so it can arm what is left
  // of the window rather than a whole new one.
  assert.deepEqual(seen, [parkedAt]);
});

test('recovery holds the checkpoint until the wait is re-established or answered', async () => {
  // Clearing it up front leaves a window where the session reads `running`
  // with the approval still unanswered. A daemon that dies inside that
  // window is skipped by the next sweep, and the call is later closed as
  // interrupted — a recoverable turn quietly lost.
  const store = new InMemorySessionStore();
  const tools = new ToolRegistry();
  tools.register({
    name: 'gated',
    risk: 'gated',
    async execute() {
      return { ok: true };
    },
  });

  const now = new Date().toISOString();
  const call = { id: 'c1', toolName: 'gated', input: {} };
  const seed = async (id: string): Promise<void> => {
    await store.create({
      id,
      agent: { id: 'ava', name: 'Ava', tools: ['*'] },
      status: 'pending_approval',
      messages: [
        { id: 'm1', role: 'user', content: 'go', createdAt: now },
        { id: 'm2', role: 'assistant', content: '', createdAt: now, toolCalls: [call] },
      ],
      metadata: { [PENDING_APPROVAL_METADATA_KEY]: { call, remaining: [], turn: 1, parkedAt: now } },
    });
  };

  // Every persisted state is inspected, not just the one after recovery
  // settles: the defect is a *window*, and sampling either side of it
  // passes whether the window exists or not. The invariant is that while
  // the parked call has no result, nothing durable ever says otherwise.
  await seed('held');
  const snapshots: Array<{ status: string; parked: boolean }> = [];
  const watched: InMemorySessionStore = Object.assign(Object.create(store) as InMemorySessionStore, {
    async save(session: Session) {
      if (session.id === 'held') {
        snapshots.push({ status: session.status, parked: Boolean(readPendingApproval(session)) });
      }
      return store.save(session);
    },
    get: (id: string) => store.get(id),
    create: (input: Parameters<InMemorySessionStore['create']>[0]) => store.create(input),
  });

  const stalled = new AgentRunner({
    provider: { name: 'fake', async generate() { return { parts: [{ type: 'text', text: 'ok' }] }; } },
    tools,
    store: watched,
    approvals: { approve: () => new Promise<boolean>(() => {}) },
  });
  void stalled.recoverPendingApproval('held').catch(() => undefined);
  for (let tick = 0; tick < 20; tick += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }

  assert.ok(snapshots.length > 0, 'recovery persisted something');
  const unfindable = snapshots.filter((snapshot) => !snapshot.parked);
  assert.deepEqual(
    unfindable,
    [],
    `every state saved while the approval was unanswered must stay findable by a sweep, saw ${JSON.stringify(snapshots)}`,
  );

  // And once a decision lands, the record retires with the result rather
  // than in a separate write.
  await seed('answered');
  const revived = new AgentRunner({
    provider: { name: 'fake', async generate() { return { parts: [{ type: 'text', text: 'ok' }] }; } },
    tools,
    store,
    approvals: { async approve() { return true; } },
  });
  const done = await revived.recoverPendingApproval('answered');
  assert.equal(readPendingApproval(done!), undefined);
  assert.ok(done!.messages.some((message) => message.toolResult?.callId === 'c1'));
});

test('a call parked past a lowered ceiling is refused, not run on the wrap-up turn', async () => {
  // Parked on turn 4 of what was a larger allowance; the daemon came back
  // with maxTurns 3. Turn 4 is now the wrap-up, which may not act.
  const store = new InMemorySessionStore();
  const tools = new ToolRegistry();
  const executed: string[] = [];
  tools.register({
    name: 'gated',
    risk: 'gated',
    async execute() {
      executed.push('gated');
      return { ok: true };
    },
  });
  const now = new Date().toISOString();
  const call = { id: 'c1', toolName: 'gated', input: {} };
  await store.create({
    id: 'lowered',
    agent: { id: 'ava', name: 'Ava', tools: ['*'] },
    status: 'pending_approval',
    messages: [
      { id: 'm1', role: 'user', content: 'go', createdAt: now },
      { id: 'm2', role: 'assistant', content: '', createdAt: now, toolCalls: [call] },
    ],
    metadata: { [PENDING_APPROVAL_METADATA_KEY]: { call, remaining: [], turn: 4, parkedAt: now } },
  });
  let generates = 0;
  const runner = new AgentRunner({
    provider: { name: 'fake', async generate() { generates += 1; return { parts: [{ type: 'text' as const, text: 'x' }] }; } },
    tools,
    store,
    maxTurns: 3,
    approvals: { async approve() { return true; } },
  });

  await assert.rejects(runner.recoverPendingApproval('lowered'), /maximum of 3 provider turns/);
  assert.deepEqual(executed, []);
  assert.equal(generates, 0);
});

test('a recovered turn spends the provider budget it was already on', async () => {
  // maxTurns is a runaway and cost guard. Restarting the counter would let
  // a call parked on the last permitted turn buy the whole allowance again,
  // and every crash-and-recover cycle would extend it further.
  const store = new InMemorySessionStore();
  const tools = new ToolRegistry();
  tools.register({
    name: 'gated',
    risk: 'gated',
    async execute() {
      return { ok: true };
    },
  });

  let generates = 0;
  const choices: Array<string | undefined> = [];
  const now = new Date().toISOString();
  const call = { id: 'c1', toolName: 'gated', input: {} };
  await store.create({
    id: 'budgeted',
    agent: { id: 'ava', name: 'Ava', tools: ['*'] },
    status: 'pending_approval',
    messages: [
      { id: 'm1', role: 'user', content: 'go', createdAt: now },
      { id: 'm2', role: 'assistant', content: '', createdAt: now, toolCalls: [call] },
    ],
    // Parked on the third and last permitted turn.
    metadata: { [PENDING_APPROVAL_METADATA_KEY]: { call, remaining: [], turn: 3, parkedAt: now } },
  });

  const runner = new AgentRunner({
    provider: {
      name: 'fake',
      async generate(request) {
        generates += 1;
        choices.push(request.toolChoice);
        // Always asks for another tool, so only the budget can stop it.
        return { parts: [{ type: 'tool-call' as const, call: { id: `c${generates + 1}`, toolName: 'gated', input: {} } }] };
      },
    },
    tools,
    store,
    maxTurns: 3,
    approvals: { async approve() { return true; } },
  });

  await assert.rejects(
    runner.recoverPendingApproval('budgeted'),
    /maximum of 3 provider turns/,
  );
  // The recovered calls drain, then the loop is out of budget immediately —
  // it does not get turns 1 through 3 over again. The one call it makes is
  // the wrap-up, which may not use a tool.
  assert.deepEqual(choices, ['none'], `expected only the wrap-up turn, saw ${generates}`);
});

test('resuming a parked session retires its checkpoint along with the interrupted call', async () => {
  // A daemon restart re-asks parked calls through recoverPendingApproval,
  // but its channels are up before that sweep starts — so a message for the
  // same session can resume() first. resume() closes the parked call as
  // interrupted; the checkpoint has to go with it, or the sweep that lands
  // behind the message finds a record for a call the transcript already
  // answered and executes it on a session that has since completed.
  const executed: string[] = [];
  const tools = new ToolRegistry();
  tools.register({
    name: 'gated',
    risk: 'gated',
    async execute(input) {
      executed.push(String((input as { text?: string }).text));
      return null;
    },
  });
  const provider: ModelProvider = {
    name: 'text-only',
    async generate() {
      return { parts: [{ type: 'text', text: 'done' }] };
    },
  };
  const store = new InMemorySessionStore();
  const now = new Date().toISOString();
  await store.create({
    id: 'parked-then-messaged',
    agent: { id: 'ava', name: 'Ava', tools: ['*'] },
    status: 'pending_approval',
    messages: [
      { id: 'm1', role: 'user', content: 'go', createdAt: now },
      { id: 'm2', role: 'assistant', content: '', createdAt: now, toolCalls: [{ id: 'c1', toolName: 'gated', input: { text: 'side effect' } }] },
    ],
    metadata: {
      [PENDING_APPROVAL_METADATA_KEY]: {
        call: { id: 'c1', toolName: 'gated', input: { text: 'side effect' } },
        remaining: [],
        parkedAt: now,
      },
    },
  });

  const runner = new AgentRunner({ provider, tools, store });
  await runner.initialize();

  const resumed = await runner.resume({ sessionId: 'parked-then-messaged', userMessage: 'hello?' });
  assert.equal(resumed.status, 'completed');
  assert.equal(readPendingApproval(resumed), undefined, 'the checkpoint went with the call it described');
  assert.deepEqual(executed, [], 'the interrupted call was closed, not run');

  // The sweep that lost the race finds nothing to recover.
  const recovered = await runner.recoverPendingApproval('parked-then-messaged');
  assert.equal(recovered, undefined);
  assert.deepEqual(executed, [], 'and nothing ran on the completed session');
  assert.equal((await store.get('parked-then-messaged'))?.status, 'completed');
});

test('images sent with a user message are stored on it, and only on it', async () => {
  const store = new InMemorySessionStore();
  const provider: ModelProvider = {
    name: 'looking-provider',
    async generate({ session }) {
      const latest = session.messages.findLast((message) => message.role === 'user');
      return { parts: [{ type: 'text', text: `saw ${latest?.images?.length ?? 0} images` }] };
    },
  };
  const runner = new AgentRunner({ provider, store });
  const shot = { mediaType: 'image/png' as const, data: 'iVBORw0KGgo=', name: 'shot.png' };

  const first = await runner.run({
    sessionId: 'session-images',
    agent: { id: 'agent-images', name: 'Looker', tools: ['*'] },
    userMessage: 'what is this?',
    images: [shot],
  });
  assert.deepEqual(first.messages[0]?.images, [shot]);
  assert.equal(first.messages.at(-1)?.content, 'saw 1 images');

  // A message without images has no field at all, so a transcript written
  // before images existed and one written after read the same.
  const second = await runner.resume({ sessionId: 'session-images', userMessage: 'and now?', images: [] });
  const asked = second.messages.filter((message) => message.role === 'user');
  assert.equal(asked.length, 2);
  assert.equal('images' in asked[1]!, false);
  assert.equal(second.messages.at(-1)?.content, 'saw 0 images');

  // The stored session carries the image for every later turn to replay.
  const stored = await store.get('session-images');
  assert.deepEqual(stored?.messages[0]?.images, [shot]);
});

test('a stored session keeps only the images inside its replay window', async () => {
  const store = new InMemorySessionStore();
  const provider: ModelProvider = {
    name: 'looking-provider',
    async generate() {
      return { parts: [{ type: 'text', text: 'ok' }] };
    },
  };
  // Each image is 6 decoded bytes; the window holds two.
  const runner = new AgentRunner({ provider, store, imageReplayBudget: { bytes: 12 } });
  const image = (data: string, name: string) => ({ mediaType: 'image/png' as const, data, name });

  await runner.run({ sessionId: 'session-window', agent: { id: 'a', name: 'A', tools: ['*'] }, userMessage: 'one', images: [image('AAAAAAAA', 'one.png')] });
  await runner.resume({ sessionId: 'session-window', userMessage: 'two', images: [image('BBBBBBBB', 'two.png')] });
  const third = await runner.resume({ sessionId: 'session-window', userMessage: 'three', images: [image('CCCCCCCC', 'three.png')] });

  const asked = third.messages.filter((message) => message.role === 'user');
  // The oldest image's bytes are gone from the row, its name is not.
  assert.deepEqual(asked[0]?.images, [{ mediaType: 'image/png', data: '', omitted: true, name: 'one.png' }]);
  assert.deepEqual(asked[1]?.images, [image('BBBBBBBB', 'two.png')]);
  assert.deepEqual(asked[2]?.images, [image('CCCCCCCC', 'three.png')]);
  const stored = await store.get('session-window');
  assert.equal(stored?.messages[0]?.images?.[0]?.omitted, true);
});

test('the first stored turn is held to the replay window too', async () => {
  const store = new InMemorySessionStore();
  const provider: ModelProvider = {
    name: 'looking-provider',
    async generate() {
      return { parts: [{ type: 'text', text: 'ok' }] };
    },
  };
  const runner = new AgentRunner({ provider, store, imageReplayBudget: { count: 1 } });
  const image = (data: string, name: string) => ({ mediaType: 'image/png' as const, data, name });

  const opened = await runner.run({
    sessionId: 'session-first-window',
    agent: { id: 'a', name: 'A', tools: ['*'] },
    userMessage: 'both',
    images: [image('AAAAAAAA', 'first.png'), image('BBBBBBBB', 'second.png')],
  });

  // Newest first inside the message: the second image is the one kept.
  assert.deepEqual(opened.messages[0]?.images, [
    { mediaType: 'image/png', data: '', omitted: true, name: 'first.png' },
    image('BBBBBBBB', 'second.png'),
  ]);
  const stored = await store.get('session-first-window');
  assert.equal(stored?.messages[0]?.images?.[0]?.omitted, true);
});


/**
 * Whether a request is the runner asking for a summary of what a floor rise
 * cut (see `CONTEXT_SUMMARY_REQUEST`), rather than a turn.
 */
const isSummaryRequest = (request: ProviderRequest): boolean => {
  const transcript = transcriptOf(request);
  return transcript.length === 1 && transcript[0]!.content.startsWith(CONTEXT_SUMMARY_REQUEST);
};

/**
 * A provider that refuses any request carrying more than `fits` messages,
 * the way an API refuses a transcript past the context window, and
 * otherwise answers. Records what it was actually sent each time.
 *
 * It fails every summary request, so these tests see the floor on its own:
 * the cut a failed summary falls back to, which is the cut before summaries
 * existed. `context-summary.test.ts` covers the summaries.
 */
const createOverflowingProvider = (fits: number) => {
  const sent: number[] = [];
  const firstMessages: string[] = [];
  // Reads the transcript the way an adapter must: `transcriptOf`, never
  // `session.messages`. The session is the live, persistable one and is
  // always whole — an adapter that read it directly would ignore the floor
  // and re-send the request that was just refused.
  const sessionSizes: number[] = [];
  const provider: ModelProvider = {
    name: 'overflowing-provider',
    async generate(request) {
      if (isSummaryRequest(request)) {
        throw new Error('overloaded_error: summaries are not this test\'s subject');
      }
      const transcript = transcriptOf(request);
      sent.push(transcript.length);
      sessionSizes.push(request.session.messages.length);
      if (transcript.length > fits) {
        throw new ContextOverflowError('prompt is too long: 900 tokens > 800 maximum');
      }
      firstMessages.push(transcript[0]?.content ?? '');
      return { parts: [{ type: 'text' as const, text: 'answered' }] };
    },
  };
  return { provider, sent, firstMessages, sessionSizes };
};

/** A session whose transcript is `turns` complete user/assistant pairs. */
const seedTranscript = async (runner: AgentRunner, sessionId: string, turns: number): Promise<Session> => {
  const now = new Date().toISOString();
  const messages = [];
  for (let turn = 1; turn <= turns; turn += 1) {
    messages.push({ id: `${sessionId}:user:${turn}`, role: 'user' as const, content: `question ${turn}`, createdAt: now });
    messages.push({ id: `${sessionId}:assistant:${turn}`, role: 'assistant' as const, content: `answer ${turn}`, createdAt: now });
  }
  return runner.store.create({
    id: sessionId,
    agent: { id: 'agent-ctx', name: 'Context Agent', tools: ['*'] },
    status: 'idle',
    messages,
  });
};

test('a conversation that outgrew the context window keeps going on a shorter window', async () => {
  // The bug this closes: the transcript is durable, so a request the model
  // refuses for length is refused identically on every later message. The
  // session is dead under an id its channel still routes to, and a Slack
  // DM is one session for the life of the install — "start a new one" is
  // not something the person typing has.
  const { provider, sent, firstMessages } = createOverflowingProvider(6);
  const events: StratusEvent[] = [];
  const bus = new EventBus();
  bus.subscribe((event) => {
    events.push(event);
  });
  const runner = new AgentRunner({ provider, bus });
  await seedTranscript(runner, 'session-ctx', 10);

  const session = await runner.resume({ sessionId: 'session-ctx', userMessage: 'and now?' });

  assert.equal(session.status, 'completed');
  // Halved until it fit rather than crept down one turn at a time: an
  // overflow says "too big", never "too big by this much", so each
  // rejected request has to buy a real reduction.
  assert.ok(sent.length >= 2 && sent.length <= 5, `converged in a few attempts: ${JSON.stringify(sent)}`);
  assert.ok(sent[sent.length - 1]! <= 6, `the attempt that succeeded fit: ${JSON.stringify(sent)}`);
  assert.ok(sent[0]! > sent[sent.length - 1]!, 'each attempt sent less than the last');

  // The model is told, rather than left to answer as though the earlier
  // turns never happened.
  assert.match(firstMessages[0]!, /earlier messages in this conversation are not shown/);

  // And it is on the bus, counts only — the log is a trace, not a second
  // transcript.
  const trimmed = events.filter((event) => event.type === 'session.context-trimmed');
  assert.ok(trimmed.length >= 1, 'announced the trim');
  assert.ok(trimmed.every((event) => 'floor' in event && event.floor > 0));
});

test('the shorter window is remembered, so the next turn does not buy it again', async () => {
  const { provider, sent } = createOverflowingProvider(6);
  const runner = new AgentRunner({ provider });
  await seedTranscript(runner, 'session-ctx-2', 10);

  await runner.resume({ sessionId: 'session-ctx-2', userMessage: 'first' });
  const attemptsToLearn = sent.length;
  assert.ok(attemptsToLearn > 1, 'the first turn paid rejected requests to find the window');

  // Durable on the session, and monotonic: a transcript only grows, so a
  // floor that had to rise once would have to rise again, and rediscovering
  // it costs a rejected request every turn.
  const stored = await runner.store.get('session-ctx-2');
  assert.ok(contextFloorOf(stored!) > 0);
  assert.equal(stored!.metadata?.[CONTEXT_FLOOR_METADATA_KEY], contextFloorOf(stored!));

  const floor = contextFloorOf(stored!);
  sent.length = 0;
  await runner.resume({ sessionId: 'session-ctx-2', userMessage: 'second' });

  // The next turn starts from the remembered floor rather than from the
  // whole transcript: its first attempt is the tail above that floor, not
  // the twenty-odd messages the first turn opened with.
  assert.ok(
    sent[0]! <= stored!.messages.length - floor + 2,
    `opened at the remembered window, not the whole transcript: ${JSON.stringify(sent)}`,
  );
  assert.ok(sent.length < attemptsToLearn, `fewer rejected requests than the first turn: ${JSON.stringify(sent)}`);

  // The floor is absolute, so it has to keep rising as the conversation
  // grows — holding back the same old messages while new ones pile on top
  // would drift back over the line. It only ever rises.
  const after = await runner.store.get('session-ctx-2');
  assert.ok(contextFloorOf(after!) >= floor, 'the floor never goes back down');
});

test('the transcript is only windowed on the way out, never shortened on disk', async () => {
  const { provider } = createOverflowingProvider(6);
  const runner = new AgentRunner({ provider });
  await seedTranscript(runner, 'session-ctx-3', 10);

  await runner.resume({ sessionId: 'session-ctx-3', userMessage: 'and now?' });

  // The record of what happened stays whole: this is a window onto the
  // tail, not a deletion. `stratus session rollover` is still the only
  // thing that leaves a conversation behind.
  const stored = await runner.store.get('session-ctx-3');
  assert.equal(stored!.messages[0]?.content, 'question 1');
  assert.ok(stored!.messages.length > 20, 'every message is still stored');
  // And the note lives only in the view — it is not written into history.
  assert.ok(
    stored!.messages.every((message) => !message.content.includes('are not shown')),
    'the note never lands in the transcript',
  );
});

test('a single turn too large for the model fails saying so, rather than retrying forever', async () => {
  // Nothing is left to drop once the window is the newest turn, and the
  // remedy is a different one — so the error says which problem this is.
  const provider: ModelProvider = {
    name: 'always-overflowing',
    async generate() {
      throw new ContextOverflowError('prompt is too long: 900 tokens > 800 maximum');
    },
  };
  const runner = new AgentRunner({ provider });
  await seedTranscript(runner, 'session-ctx-4', 3);

  await assert.rejects(
    () => runner.resume({ sessionId: 'session-ctx-4', userMessage: 'one enormous message' }),
    /newest turn on its own is already larger than this model can read/,
  );
  const stored = await runner.store.get('session-ctx-4');
  assert.equal(stored?.status, 'failed');
});

test('a provider failure that is not an overflow is never answered by dropping history', async () => {
  let calls = 0;
  const provider: ModelProvider = {
    name: 'failing-provider',
    async generate() {
      calls += 1;
      throw new Error('invalid_request_error: tools.0.name is not valid');
    },
  };
  const runner = new AgentRunner({ provider });
  await seedTranscript(runner, 'session-ctx-5', 10);

  await assert.rejects(
    () => runner.resume({ sessionId: 'session-ctx-5', userMessage: 'hello' }),
    /tools\.0\.name is not valid/,
  );
  assert.equal(calls, 1, 'tried once and stopped');
  const stored = await runner.store.get('session-ctx-5');
  assert.equal(contextFloorOf(stored!), 0, 'gave up no history over an unrelated rejection');
});

test('the session a provider is handed is always the whole one, because providers persist it', async () => {
  // The window rides beside the session, never replaces it. The harness
  // providers pass `request.session` to `executeHostedToolCall`, which
  // appends tool records and saves it, and the fallback wrapper saves it
  // to make its switch durable — so a session-shaped view would be written
  // back over the real transcript and lose everything below the floor.
  const { provider, sent, sessionSizes } = createOverflowingProvider(6);
  const runner = new AgentRunner({ provider });
  const seeded = await seedTranscript(runner, 'session-ctx-6', 10);
  const storedCount = seeded.messages.length + 1;

  await runner.resume({ sessionId: 'session-ctx-6', userMessage: 'and now?' });

  // Every attempt saw the whole session, including the ones that were
  // handed a shortened transcript.
  assert.ok(
    sessionSizes.every((size) => size === storedCount),
    `the session stayed whole on every attempt: ${JSON.stringify(sessionSizes)}`,
  );
  assert.ok(sent.some((size) => size < storedCount), 'and at least one attempt was windowed');

  // A provider that saved what it was handed would have saved the whole
  // transcript, which is what the store still holds.
  const stored = await runner.store.get('session-ctx-6');
  assert.equal(stored!.messages[0]?.content, 'question 1');
});

test('narrowing falls back to the newest boundary when the midpoint has none after it', async () => {
  // Reachable only on a provider turn AFTER tool calls have run: `resume`
  // appends a user message, so until tool results pile up behind it the
  // midpoint always has a boundary after it. Once they have, half of what
  // is left lands inside the turn in flight, and searching forward finds
  // nothing — so giving up there reports "the newest turn is too large"
  // without ever having tried dropping the turn before it.
  const tools = new ToolRegistry();
  tools.register({
    name: 'look',
    async execute() {
      return { seen: true };
    },
  });

  const sent: number[] = [];
  let turn = 0;
  const provider: ModelProvider = {
    name: 'overflow-after-tools',
    async generate(request) {
      turn += 1;
      const transcript = transcriptOf(request);
      sent.push(transcript.length);
      if (turn === 1) {
        return {
          parts: [
            { type: 'tool-call' as const, call: { id: 'c1', toolName: 'look', input: {} } },
            { type: 'tool-call' as const, call: { id: 'c2', toolName: 'look', input: {} } },
          ],
        };
      }
      if (transcript.length > 6) {
        throw new ContextOverflowError('prompt is too long: 900 tokens > 800 maximum');
      }
      return { parts: [{ type: 'text' as const, text: 'answered' }] };
    },
  };

  const runner = new AgentRunner({ provider, tools });
  const now = new Date().toISOString();
  await runner.store.create({
    id: 'session-ctx-7',
    agent: { id: 'agent-ctx', name: 'Context Agent', tools: ['*'] },
    status: 'idle',
    messages: [
      { id: 'm1', role: 'user', content: 'an older question', createdAt: now },
      { id: 'm2', role: 'assistant', content: 'an older answer', createdAt: now },
    ],
  });

  const session = await runner.resume({ sessionId: 'session-ctx-7', userMessage: 'and now?' });

  assert.equal(session.status, 'completed', `narrowed instead of giving up: ${JSON.stringify(sent)}`);
  assert.ok(sent[sent.length - 1]! <= 6, `the attempt that succeeded fit: ${JSON.stringify(sent)}`);
  // It dropped the older turn, which is the history the forward search
  // could not see.
  const stored = await runner.store.get('session-ctx-7');
  assert.equal(contextFloorOf(stored!), 2);
});

test('a retry after an overflow records the call that answered, not only the one that failed', async () => {
  // The usage sink's exclusivity is scoped to one `generate`, and a retry
  // is another one. Shared across attempts, a failed attempt that reported
  // its billed tokens through the sink would suppress the response field
  // of the shorter attempt that then succeeded — so the session would
  // record the call that failed and not the one that answered.
  const seen: string[] = [];
  let attempt = 0;
  const provider: ModelProvider = {
    name: 'billing-provider',
    async generate(request) {
      attempt += 1;
      if (attempt === 1) {
        // A billed attempt that reports on its way out, the way the
        // Anthropic adapter does when a stream dies after message_start.
        request.onUsage?.({ inputTokens: 900, outputTokens: 0 });
        throw new ContextOverflowError('prompt is too long: 900 tokens > 800 maximum');
      }
      seen.push(`attempt ${attempt}`);
      // And a one-call provider that answers with usage on the response
      // only — a documented, valid mode. The first answer after the
      // overflow is the summary of what the retry cut, billed like any call.
      return {
        parts: [{ type: 'text' as const, text: 'answered' }],
        usage: { inputTokens: isSummaryRequest(request) ? 100 : 400, outputTokens: 25 },
      };
    },
  };

  const runner = new AgentRunner({ provider });
  await seedTranscript(runner, 'session-ctx-8', 10);
  await runner.resume({ sessionId: 'session-ctx-8', userMessage: 'and now?' });

  const stored = await runner.store.get('session-ctx-8');
  const usage = stored?.usage ?? [];
  assert.deepEqual(seen, ['attempt 2', 'attempt 3']);
  // All are real spend and all are recorded: the refused request was
  // billed, so was the summary of what the retry cut, and so was the one
  // that answered.
  assert.equal(usage.length, 3, `every call recorded: ${JSON.stringify(usage)}`);
  assert.deepEqual(
    usage.map((record) => record.inputTokens),
    [900, 100, 400],
  );
  // Under one turn id — one Stratus turn, however many provider calls it
  // took to fit.
  assert.equal(new Set(usage.map((record) => record.turnId)).size, 1);
});
