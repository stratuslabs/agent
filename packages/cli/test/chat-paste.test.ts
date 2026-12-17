import './home-guard.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { runCli } from '../src/index.ts';
import { agentHome } from './default-agent.ts';

const PASTE_START = '\u001b[200~';
const PASTE_END = '\u001b[201~';
const PASTE_MODE_ON = '\u001b[?2004h';
const PASTE_MODE_OFF = '\u001b[?2004l';

/**
 * `stratus chat` at a terminal. The input is a TTY stream fed the bytes a
 * terminal sends: a carriage return for Enter, and a paste as one burst,
 * wrapped in the bracketed paste markers once chat has asked for them.
 * The output is a TTY too, since readline draws its prompt on it.
 */
const chatAtTerminal = async (argv: string[] = []) => {
  const home = await agentHome('stratus-chat-paste-');
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'stratus-chat-paste-cwd-'));
  const input = new PassThrough() as PassThrough & { isTTY: boolean; isRaw: boolean; setRawMode(mode: boolean): PassThrough };
  input.isTTY = true;
  input.isRaw = false;
  input.setRawMode = (mode: boolean) => {
    input.isRaw = mode;
    return input;
  };
  let stdout = '';
  let stderr = '';
  const output = {
    isTTY: true,
    columns: 120,
    rows: 40,
    write(chunk: string) {
      stdout += chunk;
      return true;
    },
    on() {
      return output;
    },
    off() {
      return output;
    },
    once() {
      return output;
    },
    removeListener() {
      return output;
    },
  };
  const running = runCli({
    argv: ['chat', '--provider', 'demo', ...argv],
    streams: { stdout: output, stderr: { write(chunk: string) { stderr += chunk; return true; } } },
    env: { cwd, homeDir: home, processEnv: {}, stdinStream: input },
  });
  const until = async (what: string, done: () => boolean): Promise<void> => {
    const deadline = Date.now() + 10_000;
    while (!done()) {
      if (Date.now() > deadline) {
        throw new Error(`gave up waiting for ${what}:\n--- stdout\n${plain(stdout)}\n--- stderr\n${stderr}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  return {
    running,
    input,
    type: (bytes: string) => input.write(bytes),
    until,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
};

/** The output without its escape sequences, as a person reads it. */
const plain = (text: string): string => text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');

test('a block pasted into stratus chat reaches the agent as one message, lines and indentation kept', async () => {
  const chat = await chatAtTerminal();
  await chat.until('the prompt', () => chat.stdout.includes('you ›'));
  chat.type(`${PASTE_START}Summarize this error:\rError: ENOENT: no such file\r    at open (node:fs:1)\r${PASTE_END}`);
  // Nothing goes until Enter is pressed after the paste, and the chat says so.
  await chat.until('the hint', () => plain(chat.stdout).includes('(3 pasted lines · Enter sends them, or type more first)'));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.doesNotMatch(plain(chat.stdout), /Prompt received/);
  chat.type('\r');
  await chat.until('the reply', () => /Prompt received/.test(chat.stdout));
  chat.type('/exit\r');
  assert.equal(await chat.running, 0, chat.stderr);

  const replies = plain(chat.stdout).match(/Prompt received: /g) ?? [];
  assert.equal(replies.length, 1, `one turn, not one per line:\n${plain(chat.stdout)}`);
  assert.ok(
    plain(chat.stdout).includes('Prompt received: Summarize this error:\nError: ENOENT: no such file\n    at open (node:fs:1)'),
    plain(chat.stdout),
  );
});

test('text typed after a paste goes with it when Enter is pressed', async () => {
  const chat = await chatAtTerminal();
  await chat.until('the prompt', () => chat.stdout.includes('you ›'));
  chat.type(`${PASTE_START}first line\rsecond line${PASTE_END}`);
  chat.type(' and what I typed\r');
  await chat.until('the reply', () => /Prompt received/.test(chat.stdout));
  chat.type('/exit\r');
  assert.equal(await chat.running, 0, chat.stderr);

  assert.equal((plain(chat.stdout).match(/Prompt received: /g) ?? []).length, 1, plain(chat.stdout));
  assert.ok(plain(chat.stdout).includes('Prompt received: first line\nsecond line and what I typed'), plain(chat.stdout));
  // The paste's last line was still being typed, so there was nothing to say.
  assert.doesNotMatch(plain(chat.stdout), /pasted line/);
});

test('a pasted line never answers an approval question', async () => {
  const chat = await chatAtTerminal(['--approvals', 'ask']);
  await chat.until('the prompt', () => chat.stdout.includes('you ›'));
  // The second line is part of what was pasted. Read one message per line,
  // it was taken as the answer to the question the first one raised.
  chat.type(`${PASTE_START}please use the echo tool on this:\ralso, thanks\r${PASTE_END}\r`);
  await chat.until('the approval question', () => chat.stderr.includes('Approve tool call demo.echo'));
  chat.type('y\r');
  await chat.until('the tool', () => /using demo\.echo|demo\.echo denied/.test(chat.stdout));
  await chat.until('the reply', () => /finished with/.test(chat.stdout) || /did not run/.test(chat.stdout));
  chat.type('/exit\r');
  assert.equal(await chat.running, 0, chat.stderr);

  assert.match(plain(chat.stdout), /· using demo\.echo/);
  assert.doesNotMatch(plain(chat.stdout), /denied/);
  assert.match(plain(chat.stdout), /finished with: .*PLEASE USE THE ECHO TOOL ON THIS:\\nALSO, THANKS/);
  // One turn: the typed `y` answered the question, and became no message.
  assert.equal((plain(chat.stdout).match(/Stratus › /g) ?? []).length, 1, plain(chat.stdout));
});

test('a paste sent while a turn runs waits its turn instead of answering that turn\'s approval question', async () => {
  const chat = await chatAtTerminal(['--approvals', 'ask']);
  await chat.until('the prompt', () => chat.stdout.includes('you ›'));
  // Typed, then a paste sent right behind it, before the first turn has
  // asked anything: the paste is the next message, not the answer.
  chat.type(`please use the echo tool\r${PASTE_START}note one\rnote two\r${PASTE_END}\r`);
  await chat.until('the approval question', () => chat.stderr.includes('Approve tool call demo.echo'));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.doesNotMatch(plain(chat.stdout), /denied/);
  chat.type('y\r');
  await chat.until('the pasted message\'s own turn', () => /Prompt received: note one/.test(plain(chat.stdout)));
  chat.type('/exit\r');
  assert.equal(await chat.running, 0, chat.stderr);

  assert.match(plain(chat.stdout), /· using demo\.echo/);
  assert.doesNotMatch(plain(chat.stdout), /denied/);
  assert.ok(plain(chat.stdout).includes('Prompt received: note one\nnote two'), plain(chat.stdout));
});

test('stratus chat turns bracketed paste on while it runs and off when it ends', async () => {
  const exitListeners = process.listenerCount('exit');
  const chat = await chatAtTerminal();
  await chat.until('the prompt', () => chat.stdout.includes('you ›'));
  assert.ok(chat.stdout.includes(PASTE_MODE_ON), JSON.stringify(chat.stdout));
  assert.equal(chat.stdout.includes(PASTE_MODE_OFF), false);
  chat.type('/exit\r');
  assert.equal(await chat.running, 0, chat.stderr);

  assert.ok(chat.stdout.lastIndexOf(PASTE_MODE_OFF) > chat.stdout.lastIndexOf(PASTE_MODE_ON), JSON.stringify(chat.stdout));
  // The guard that turns it off if the process ends abruptly (a second
  // Ctrl+C) goes with the chat, rather than piling up on the process, and
  // so does the paste watch on the terminal.
  assert.equal(process.listenerCount('exit'), exitListeners);
  assert.equal(chat.input.listenerCount('keypress'), 0);
});

test('a line typed while a turn runs waits its turn instead of answering that turn\'s approval question', async () => {
  const chat = await chatAtTerminal(['--approvals', 'ask']);
  await chat.until('the prompt', () => chat.stdout.includes('you ›'));
  // The next message, typed and sent while the first turn is still working
  // and before it has asked anything. It was meant for the agent: taken as
  // the answer to a question the person had not seen yet, it was a no, and
  // it never reached the agent.
  chat.type('please use the echo tool\rand one more thing\r');
  await chat.until('the approval question', () => chat.stderr.includes('Approve tool call demo.echo'));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.doesNotMatch(plain(chat.stdout), /denied/);
  chat.type('y\r');
  await chat.until('the typed message\'s own turn', () => /Prompt received: and one more thing/.test(plain(chat.stdout)));
  chat.type('/exit\r');
  assert.equal(await chat.running, 0, chat.stderr);

  assert.match(plain(chat.stdout), /· using demo\.echo/);
  assert.doesNotMatch(plain(chat.stdout), /denied/);
});

test('a `y` typed while a turn runs approves nothing: it waits its turn as a message', async () => {
  const chat = await chatAtTerminal(['--approvals', 'ask']);
  await chat.until('the prompt', () => chat.stdout.includes('you ›'));
  // Sent before the question was on screen, so whatever it was meant to
  // say yes to, it was not this call.
  chat.type('please use the echo tool\ry\r');
  await chat.until('the approval question', () => chat.stderr.includes('Approve tool call demo.echo'));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.doesNotMatch(plain(chat.stdout), /using demo\.echo/);
  chat.type('n\r');
  await chat.until('the `y`\'s own turn', () => /Prompt received: y\b/.test(plain(chat.stdout)));
  chat.type('/exit\r');
  assert.equal(await chat.running, 0, chat.stderr);

  assert.match(plain(chat.stdout), /· demo\.echo denied/);
  assert.doesNotMatch(plain(chat.stdout), /using demo\.echo/);
});

const CTRL_D = '\u0004';

test('Ctrl+D at an approval question denies the call, and the chat ends cleanly once the turn does', async () => {
  const chat = await chatAtTerminal(['--approvals', 'ask']);
  await chat.until('the prompt', () => chat.stdout.includes('you ›'));
  chat.type('please use the echo tool\r');
  await chat.until('the approval question', () => chat.stderr.includes('Approve tool call demo.echo'));
  chat.type(CTRL_D);
  assert.equal(await chat.running, 0, chat.stderr);

  assert.match(plain(chat.stdout), /· demo\.echo denied/);
  // The turn's reply still shows, and the chat says goodbye rather than
  // failing over a prompt it can no longer draw.
  assert.match(plain(chat.stdout), /Stratus › /);
  assert.match(plain(chat.stdout), /Bye — Stratus keeps what they remembered\./);
  assert.doesNotMatch(chat.stderr, /readline was closed/);
});

test('Ctrl+D typed while a turn runs lets the turn finish, then ends the chat cleanly', async () => {
  const chat = await chatAtTerminal(['--approvals', 'ask']);
  await chat.until('the prompt', () => chat.stdout.includes('you ›'));
  // Sent right behind the message, before the turn has asked anything.
  chat.type(`please use the echo tool\r${CTRL_D}`);
  assert.equal(await chat.running, 0, chat.stderr);

  assert.match(plain(chat.stdout), /Stratus › /);
  assert.match(plain(chat.stdout), /Bye — Stratus keeps what they remembered\./);
  assert.doesNotMatch(chat.stderr, /readline was closed/);
});

test('Ctrl+D before the chat has drawn its prompt leaves it cleanly', async () => {
  const chat = await chatAtTerminal();
  // Pressed while the agent is still being set up.
  chat.type(CTRL_D);
  assert.equal(await chat.running, 0, chat.stderr);

  assert.doesNotMatch(chat.stderr, /readline was closed/);
  assert.match(plain(chat.stdout), /Bye — Stratus keeps what they remembered\./);
});
