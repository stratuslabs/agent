import './home-guard.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * An OpenAI-compatible endpoint whose model asks for one shell command and,
 * once it has the result, answers. The command writes its pid and then
 * becomes a long sleep, so a test can tell whether it outlived the CLI.
 */
const fakeModel = async (pidFile: string): Promise<{ server: Server; baseUrl: string }> => {
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const sent = JSON.parse(body || '{}') as { messages?: Array<{ role?: string }> };
      const answered = (sent.messages ?? []).some((message) => message.role === 'tool');
      const message = answered
        ? { role: 'assistant', content: 'done' }
        : {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: 'call_1',
            type: 'function',
            function: { name: 'shell_run', arguments: JSON.stringify({ command: `echo $$ > '${pidFile}'; exec sleep 30` }) },
          }],
        };
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        id: 'chatcmpl-test',
        object: 'chat.completion',
        choices: [{ index: 0, message, finish_reason: answered ? 'stop' : 'tool_calls' }],
      }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return { server, baseUrl: `http://127.0.0.1:${address.port}/v1` };
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const waitFor = async (check: () => Promise<boolean>, ms: number): Promise<boolean> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
};

/**
 * Starts the source CLI (`args`) against the fake model with an agent
 * allowed shell.run, unsandboxed so the test runs where no sandbox can,
 * writes `line` to its stdin (left open, as a person's terminal is), and
 * resolves once the agent's command is running, or once the output
 * matches `until` when given.
 */
const startWithCommandRunning = async (args: (soulPath: string) => string[], line?: string, until?: RegExp) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'stratus-interrupt-'));
  const pidFile = path.join(home, 'command.pid');
  const { server, baseUrl } = await fakeModel(pidFile);
  await mkdir(path.join(home, '.stratus'), { recursive: true });
  await writeFile(path.join(home, '.stratus', 'config.json'), `${JSON.stringify({
    provider: 'openai',
    model: 'test-model',
    baseUrl,
    plugins: { '@stratusagent/tool-shell': { enabled: true, sandbox: 'off' } },
  })}\n`);
  const soulPath = path.join(home, 'probe.md');
  await writeFile(soulPath, '---\nid: probe\nname: Probe\ntools: [shell.run]\n---\n\nYou run the command you are asked to.\n');

  const child: ChildProcessWithoutNullStreams = spawn(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', './src/bin.ts', ...args(soulPath)],
    { cwd: packageDir, env: { ...process.env, HOME: home, OPENAI_API_KEY: 'sk-test' }, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk) => { output += chunk.toString(); });
  const closed = once(child, 'close') as Promise<[number | null, NodeJS.Signals | null]>;
  if (line !== undefined) {
    child.stdin.write(line);
  }

  const started = until !== undefined
    ? await waitFor(async () => until.test(output), 20_000)
    : await waitFor(async () => (await readFile(pidFile, 'utf8').catch(() => '')).trim().length > 0, 20_000);
  const commandPid = started && until === undefined ? Number((await readFile(pidFile, 'utf8')).trim()) : undefined;
  return {
    child,
    closed,
    started,
    commandPid,
    output: () => output,
    cleanUp: () => {
      if (commandPid !== undefined && alive(commandPid)) {
        process.kill(commandPid, 'SIGKILL');
      }
      child.kill('SIGKILL');
      server.close();
    },
  };
};

const settledWithin = async <T>(promise: Promise<T>, ms: number): Promise<T | 'still running'> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<'still running'>((resolve) => { timer = setTimeout(() => resolve('still running'), ms); })]);
  } finally {
    clearTimeout(timer);
  }
};

test('Ctrl+C during stratus run stops the agent\'s shell command before the CLI exits', { skip: process.platform === 'win32' }, async () => {
  const run = await startWithCommandRunning((soul) => ['run', '--prompt', 'run the command', '--soul', soul, '--approvals', 'always']);
  try {
    assert.ok(run.commandPid !== undefined, `the agent's command never started:\n${run.output()}`);
    assert.ok(alive(run.commandPid));

    run.child.kill('SIGINT');
    const ended = await settledWithin(run.closed, 10_000);

    assert.notEqual(ended, 'still running', `stratus run did not end after Ctrl+C:\n${run.output()}`);
    // The command runs in a process group of its own, which the terminal's
    // Ctrl+C never reaches: only the turn's stop can end it.
    assert.equal(alive(run.commandPid), false, 'the agent\'s command outlived the CLI');
    assert.deepEqual(ended, [130, null], `exit 130, not a death by the signal:\n${run.output()}`);
    assert.match(run.output(), /Stopping the turn/);
  } finally {
    run.cleanUp();
  }
});

test('a hangup during stratus run (the terminal closed, an SSH session dropped) stops the agent\'s shell command too', { skip: process.platform === 'win32' }, async () => {
  const run = await startWithCommandRunning((soul) => ['run', '--prompt', 'run the command', '--soul', soul, '--approvals', 'always']);
  try {
    assert.ok(run.commandPid !== undefined, `the agent's command never started:\n${run.output()}`);
    assert.ok(alive(run.commandPid));

    // What a closing terminal sends. The command's own session never hears
    // it, so only the turn's stop can end the command.
    run.child.kill('SIGHUP');
    const ended = await settledWithin(run.closed, 10_000);

    assert.notEqual(ended, 'still running', `stratus run did not end after a hangup:\n${run.output()}`);
    assert.equal(alive(run.commandPid), false, 'the agent\'s command outlived the closed terminal');
    assert.deepEqual(ended, [129, null], `exit 129, not a death by the signal:\n${run.output()}`);
  } finally {
    run.cleanUp();
  }
});

test('a hangup during a stratus chat turn stops the agent\'s shell command too', { skip: process.platform === 'win32' }, async () => {
  const chat = await startWithCommandRunning((soul) => ['chat', '--soul', soul, '--approvals', 'always'], 'run the command\n');
  try {
    assert.ok(chat.commandPid !== undefined, `the agent's command never started:\n${chat.output()}`);
    assert.ok(alive(chat.commandPid));

    chat.child.kill('SIGHUP');
    const ended = await settledWithin(chat.closed, 10_000);

    assert.notEqual(ended, 'still running', `stratus chat did not end after a hangup:\n${chat.output()}`);
    assert.equal(alive(chat.commandPid), false, 'the agent\'s command outlived the closed terminal');
    assert.deepEqual(ended, [129, null], `exit 129, not a death by the signal:\n${chat.output()}`);
  } finally {
    chat.cleanUp();
  }
});

test('Ctrl+C during a stratus chat turn stops the agent\'s shell command before the chat ends', { skip: process.platform === 'win32' }, async () => {
  const chat = await startWithCommandRunning((soul) => ['chat', '--soul', soul, '--approvals', 'always'], 'run the command\n');
  try {
    assert.ok(chat.commandPid !== undefined, `the agent's command never started:\n${chat.output()}`);
    assert.ok(alive(chat.commandPid));

    chat.child.kill('SIGINT');
    const ended = await settledWithin(chat.closed, 10_000);

    assert.notEqual(ended, 'still running', `stratus chat did not end after Ctrl+C:\n${chat.output()}`);
    assert.equal(alive(chat.commandPid), false, 'the agent\'s command outlived the chat');
    assert.deepEqual(ended, [130, null], `exit 130, not a death by the signal:\n${chat.output()}`);
  } finally {
    chat.cleanUp();
  }
});

for (const [stopSignal, status] of [['SIGTERM', 143], ['SIGHUP', 129], ['SIGINT', 130]] as const) {
  test(`${stopSignal} between stratus chat turns ends the chat through its own exit, not the signal's default action`, { skip: process.platform === 'win32' }, async () => {
    // Between turns: /help answers at once and starts no turn.
    const chat = await startWithCommandRunning((soul) => ['chat', '--soul', soul, '--approvals', 'always'], '/help\n', /leave the chat/);
    try {
      assert.ok(chat.started, `the chat never answered /help:\n${chat.output()}`);

      chat.child.kill(stopSignal);
      const ended = await settledWithin(chat.closed, 10_000);

      // [null, signal] is the default action: the chat died on the spot,
      // its plugins never put down (a browser the agent opened outlived
      // it). With a browser open, the signal went to Playwright instead,
      // which closed the browser and left the chat running.
      assert.deepEqual(ended, [status, null], `not the chat's own exit:\n${chat.output()}`);
    } finally {
      chat.cleanUp();
    }
  });
}

test('Ctrl+C while stratus run asks to approve the command ends the run instead of waiting for an answer', { skip: process.platform === 'win32' }, async () => {
  // Nobody answers: stdin stays open and silent, as a person who pressed
  // Ctrl+C instead of typing y or n leaves it.
  const run = await startWithCommandRunning(
    (soul) => ['run', '--prompt', 'run the command', '--soul', soul, '--approvals', 'ask'],
    undefined,
    /Approve tool call/,
  );
  try {
    assert.ok(run.started, `the approval question never came:\n${run.output()}`);

    run.child.kill('SIGINT');
    const ended = await settledWithin(run.closed, 10_000);

    assert.notEqual(ended, 'still running', `stratus run waited on the question after Ctrl+C:\n${run.output()}`);
    assert.deepEqual(ended, [130, null], run.output());
  } finally {
    run.cleanUp();
  }
});
