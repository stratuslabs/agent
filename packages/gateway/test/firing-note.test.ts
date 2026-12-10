import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { AllowAllApprovalPolicy, FIRING_NOTE, PENDING_APPROVAL_METADATA_KEY } from '@stratusagent/core';
import { fleetDbIn, fleetDbPath } from '@stratusagent/state';
import { createGateway, isFiringSessionId, ShardedSessionStore, SqliteScheduleStore } from '../src/index.ts';

/*
 * A schedule's or event trigger's own firing is told so in its runtime
 * section (`FIRING_NOTE`), and nothing else is: not a person's turn, not
 * the work a firing starts beneath it. Driven through an OpenAI-compatible
 * fake, so each request shows the system prompt it was sent with.
 */

interface CapturedRequest {
  messages: Array<{ role: string; content: string | null }>;
}

const reply = (message: Record<string, unknown>): Response =>
  new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', ...message } }] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

const text = (content: string): Response => reply({ content });

const toolCall = (id: string, name: string, input: Record<string, unknown>): Response =>
  reply({ content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(input) } }] });

const systemOf = (request: CapturedRequest | undefined): string =>
  (request?.messages ?? []).filter((message) => message.role === 'system').map((message) => message.content).join('\n');

const rawLastUserOf = (request: CapturedRequest): string =>
  [...request.messages].reverse().find((message) => message.role === 'user')?.content ?? '';

/** What the newest user message said, without the time a turn's message opens on. */
const lastUserOf = (request: CapturedRequest): string => rawLastUserOf(request).replace(/^\(sent [^)\n]*\)\n/, '');

const AVA = ['---', 'name: Ava', 'id: ava', 'provider: openai', 'model: model-a', 'tools: ["*"]', '---', '', 'You are Ava.', ''].join('\n');

const homeWithAva = async (): Promise<string> => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'stratus-gw-firing-'));
  const agentsDir = path.join(home, '.stratus', 'agents');
  await mkdir(agentsDir, { recursive: true });
  await writeFile(path.join(agentsDir, 'ava.md'), AVA);
  return home;
};

/** Resolves when `ready()` holds, or fails the test instead of hanging it. */
const until = async (ready: () => boolean, what: string, ms = 5_000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

test('a firing is told it is its own standing order; a person\'s turn and the task it starts are not, and its outcome notice is', async () => {
  const home = await homeWithAva();
  const captured: CapturedRequest[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as CapturedRequest;
    captured.push(body);
    const said = lastUserOf(body);
    const last = body.messages.at(-1);
    if (said.startsWith('[Background task')) {
      return text('reported');
    }
    if (said === 'TASK-JOB') {
      return text('job done');
    }
    if (said === 'check the queue') {
      return last?.role === 'tool'
        ? text('started it')
        : toolCall('delegate-1', 'agent_delegate', { agent: 'ava', prompt: 'TASK-JOB', background: true });
    }
    return text('hello');
  }) as typeof fetch;
  const env = { homeDir: home, cwd: home, processEnv: { OPENAI_API_KEY: 'sk-test' }, fetch: fetchImpl };
  const gateway = createGateway({
    env,
    idleTimeoutMs: 0,
    log: () => {},
    warn: () => {},
    approvals: new AllowAllApprovalPolicy(),
    tasks: { enabled: true },
    schedules: { minIntervalMs: 500, tickMs: 25 },
  });
  await gateway.start();
  try {
    await gateway.dispatch({ sessionId: 'slack:ava:D01', agentId: 'ava', userMessage: 'hi there', metadata: { channel: 'slack' } });
    const store = new SqliteScheduleStore(fleetDbPath({ homeDir: home }));
    store.insert({
      id: 'sched-queue',
      agentId: 'ava',
      cadence: { kind: 'every', intervalMs: 600_000 },
      prompt: 'check the queue',
      createdAt: new Date().toISOString(),
      nextFireAt: new Date(Date.now() - 5).toISOString(),
    });
    store.close();
    await until(() => captured.some((request) => lastUserOf(request).startsWith('[Background task')), 'the outcome notice');
  } finally {
    await gateway.stop();
  }

  const person = captured.find((request) => lastUserOf(request) === 'hi there');
  assert.ok(person, 'the person\'s turn ran');
  assert.equal(systemOf(person).includes(FIRING_NOTE), false);

  const firing = captured.filter((request) => lastUserOf(request) === 'check the queue');
  assert.equal(firing.length, 2, 'the firing called the model before and after its tool call');
  for (const request of firing) {
    assert.ok(systemOf(request).includes(FIRING_NOTE), systemOf(request));
    // A standing order runs with nobody there to say the time: the firing
    // carries it, as every turn does.
    assert.match(rawLastUserOf(request), /^\(sent \w+day \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\)\ncheck the queue$/);
  }

  const worker = captured.find((request) => lastUserOf(request) === 'TASK-JOB');
  assert.ok(worker, 'the background task ran');
  assert.equal(systemOf(worker).includes(FIRING_NOTE), false, 'a task a firing starts is its own job, not the standing order');

  const notice = captured.find((request) => lastUserOf(request).startsWith('[Background task'));
  assert.ok(notice);
  assert.ok(systemOf(notice).includes(FIRING_NOTE), 'the outcome notice lands on the firing\'s own session');
});

test('only a firing\'s own session id counts, never a run started beneath it or one outside the namespace', () => {
  assert.equal(isFiringSessionId('schedule:0b6c1a5e-1111-4222-8333-944455556666:2026-12-08T22:40:00.000Z'), true);
  assert.equal(isFiringSessionId('schedule:0b6c1a5e-1111-4222-8333-944455556666:event-0123456789abcdef0123456789abcdef'), true);
  // An `agent.spawn` sub-agent and an `agent.delegate` worker extend the
  // firing's id, so they share its prefix but are not the firing.
  assert.equal(isFiringSessionId('schedule:s1:2026-12-08T22:40:00.000Z:subagent:1:1-0a1b2c3d'), false);
  assert.equal(isFiringSessionId('schedule:s1:2026-12-08T22:40:00.000Z:delegate:bea:1:task-1'), false);
  assert.equal(isFiringSessionId('slack:ava:D01'), false);
  assert.equal(isFiringSessionId('api-session'), false);
});

test('a firing the last stratusd left mid-turn is still told so when a restart continues it', async () => {
  const home = await homeWithAva();
  const stateDir = path.join(home, 'state');
  const now = new Date().toISOString();
  const before = new ShardedSessionStore({ stateDir });
  // An event trigger's batch is keyed, so a crash mid-turn is continued.
  await before.create({
    id: 'schedule:trig-1:event-0123456789abcdef0123456789abcdef',
    agent: { id: 'ava', name: 'Ava' },
    status: 'running',
    messages: [{ id: 'u1', role: 'user', content: 'FIRING-KEYED', createdAt: now, idempotencyKey: 'batch-1' }],
    metadata: { scheduled: true, scheduleId: 'trig-1' },
  });
  await before.create({
    id: 'api-keyed-1',
    agent: { id: 'ava', name: 'Ava' },
    status: 'running',
    messages: [{ id: 'u1', role: 'user', content: 'PLAIN-KEYED', createdAt: now, idempotencyKey: 'msg-1' }],
  });
  before.close();

  const captured: CapturedRequest[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    captured.push(JSON.parse(String(init?.body)) as CapturedRequest);
    return text('done after the restart');
  }) as typeof fetch;
  const env = { homeDir: home, cwd: home, processEnv: { OPENAI_API_KEY: 'sk-test' }, fetch: fetchImpl };
  const gateway = createGateway({ env, idleTimeoutMs: 0, stateDir, log: () => {}, warn: () => {} });
  await gateway.start();
  try {
    await until(() => captured.length >= 2, 'both keyed turns to be continued');
  } finally {
    await gateway.stop();
  }

  const firing = captured.find((request) => lastUserOf(request) === 'FIRING-KEYED');
  const plain = captured.find((request) => lastUserOf(request) === 'PLAIN-KEYED');
  assert.ok(firing && plain);
  assert.ok(systemOf(firing).includes(FIRING_NOTE));
  assert.equal(systemOf(plain).includes(FIRING_NOTE), false);
});

test('a firing parked on an approval is still told so when a restart resumes it', async () => {
  const home = await homeWithAva();
  const stateDir = path.join(home, 'state');
  const firingId = 'schedule:sched-parked:2026-01-01T00:00:00.000Z';
  const schedules = new SqliteScheduleStore(fleetDbIn(stateDir));
  schedules.insert({
    id: 'sched-parked',
    agentId: 'ava',
    cadence: { kind: 'every', intervalMs: 600_000 },
    prompt: 'FIRING-PARKED',
    createdAt: '2025-12-31T00:00:00.000Z',
    lastFiredAt: '2026-01-01T00:00:00.100Z',
    lastSessionId: firingId,
    nextFireAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  schedules.close();
  const now = new Date().toISOString();
  const call = { id: 'c1', toolName: 'memory.recall', input: { query: 'queue' } };
  const seed = new ShardedSessionStore({ stateDir });
  await seed.create({
    id: firingId,
    agent: { id: 'ava', name: 'Ava' },
    status: 'pending_approval',
    messages: [
      { id: 'm1', role: 'user', content: 'FIRING-PARKED', createdAt: now },
      { id: 'm2', role: 'assistant', content: '', createdAt: now, toolCalls: [call] },
    ],
    metadata: {
      scheduled: true,
      scheduleId: 'sched-parked',
      [PENDING_APPROVAL_METADATA_KEY]: { call, remaining: [], parkedAt: now },
    },
  });
  seed.close();

  const captured: CapturedRequest[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    captured.push(JSON.parse(String(init?.body)) as CapturedRequest);
    return text('resumed');
  }) as typeof fetch;
  const env = { homeDir: home, cwd: home, processEnv: { OPENAI_API_KEY: 'sk-test' }, fetch: fetchImpl };
  const gateway = createGateway({
    env,
    idleTimeoutMs: 0,
    stateDir,
    log: () => {},
    warn: () => {},
    approvals: new AllowAllApprovalPolicy(),
  });
  await gateway.start();
  try {
    await until(() => captured.length >= 1, 'the resumed firing to call the model');
  } finally {
    await gateway.stop();
  }

  assert.equal(lastUserOf(captured[0]!), 'FIRING-PARKED');
  assert.ok(systemOf(captured[0]).includes(FIRING_NOTE), systemOf(captured[0]));
});
