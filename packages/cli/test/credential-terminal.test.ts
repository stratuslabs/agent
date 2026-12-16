import './home-guard.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { runCli } from '../src/index.ts';

/**
 * A terminal as `credential set` meets one: a TTY stream whose echo is on
 * until the reader puts it in raw mode. Every `setRawMode` call is kept, so
 * a test can tell whether the terminal was left echoing what was typed.
 */
const fakeTerminal = () => {
  const stream = new PassThrough() as PassThrough & { isTTY: boolean; isRaw: boolean; setRawMode(mode: boolean): void };
  const rawModes: boolean[] = [];
  stream.isTTY = true;
  stream.isRaw = false;
  stream.setRawMode = (mode: boolean) => {
    rawModes.push(mode);
    stream.isRaw = mode;
  };
  return { stream, rawModes };
};

const createStreams = () => {
  let stdout = '';
  let stderr = '';
  return {
    streams: {
      stdout: { write(chunk: string) { stdout += chunk; return true; } },
      stderr: { write(chunk: string) { stderr += chunk; return true; } },
    },
    output: {
      get stdout() { return stdout; },
      get stderr() { return stderr; },
    },
  };
};

/** Runs `credential set` at the fake terminal, typing `keys` once it is reading. */
const setAtTerminal = async (keys: string[], options: { end?: boolean } = {}) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'stratus-cred-tty-'));
  const terminal = fakeTerminal();
  const io = createStreams();
  const running = runCli({
    argv: ['credential', 'set', 'search.apiKey'],
    streams: io.streams,
    env: { homeDir: home, cwd: home, processEnv: {}, stdinStream: terminal.stream },
  });
  for (const key of keys) {
    await new Promise((resolve) => setImmediate(resolve));
    terminal.stream.write(key);
  }
  if (options.end === true) {
    await new Promise((resolve) => setImmediate(resolve));
    terminal.stream.end();
  }
  // A reader that never finishes is a failure, not a hung suite: the stream
  // ends after a beat, which the old pipe reader waited for.
  const ended = setTimeout(() => terminal.stream.end(), 500);
  const code = await running;
  clearTimeout(ended);
  const stored = await readFile(path.join(home, '.stratus', 'credentials.json'), 'utf8')
    .then((text) => (JSON.parse(text) as { named?: { shared?: Record<string, string> } }).named?.shared?.['search.apiKey'])
    .catch(() => undefined);
  return { code, stored, rawModes: terminal.rawModes, output: `${io.output.stdout}${io.output.stderr}` };
};

test('credential set at a terminal reads the value with echo off and stores it without the Enter', async () => {
  const secret = 'sk-test-VISIBLE-12345';
  const result = await setAtTerminal([secret.slice(0, 8), `${secret.slice(8)}\r`, '\u0004']);
  assert.equal(result.code, 0);
  assert.equal(result.stored, secret);
  // Raw mode is what keeps a terminal from echoing each typed byte; it is on
  // while the value is read and off again afterwards.
  assert.deepEqual(result.rawModes, [true, false]);
  assert.ok(!result.output.includes(secret), 'the value was printed');
  assert.match(result.output, /not shown/);
});

test('credential set at a terminal keeps a pasted value of several lines, and Backspace removes a character', async () => {
  const result = await setAtTerminal(['-----BEGIN KEY-----\rabcX\u007f\rdef\r', '-----END KEY-----\r', '\u0004']);
  assert.equal(result.code, 0);
  assert.equal(result.stored, '-----BEGIN KEY-----\nabc\ndef\n-----END KEY-----');
  assert.deepEqual(result.rawModes, [true, false]);
});

test('credential set at a terminal reads a pasted CRLF as one line break', async () => {
  const result = await setAtTerminal(['first\r\nsecond\r', '\u0004']);
  assert.equal(result.stored, 'first\nsecond');
});

test('credential set at a terminal ignores cursor keys and keeps a tab', async () => {
  const result = await setAtTerminal(['ab\u001b[Dc\u001bOA\td', '\u0004']);
  assert.equal(result.stored, 'abc\td');
});

test('credential set at a terminal stores nothing on Ctrl-C and leaves raw mode', async () => {
  const result = await setAtTerminal(['sk-partial', '\u0003']);
  assert.equal(result.code, 130);
  assert.equal(result.stored, undefined);
  assert.deepEqual(result.rawModes, [true, false]);
  assert.match(result.output, /not stored/);
});

test('credential set at a terminal takes what arrived when the input ends without Ctrl-D', async () => {
  const result = await setAtTerminal(['sk-ended\r'], { end: true });
  assert.equal(result.code, 0);
  assert.equal(result.stored, 'sk-ended');
  assert.deepEqual(result.rawModes, [true, false]);
});

test('credential set at a terminal stores nothing when nothing but Enter was typed', async () => {
  const result = await setAtTerminal(['\r', '\u0004']);
  assert.equal(result.code, 1);
  assert.equal(result.stored, undefined);
  assert.deepEqual(result.rawModes, [true, false]);
});

test('credential set from a pipe keeps the value as it arrived, less one trailing newline', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'stratus-cred-pipe-'));
  const pipe = new PassThrough();
  const io = createStreams();
  const running = runCli({
    argv: ['credential', 'set', 'search.apiKey'],
    streams: io.streams,
    env: { homeDir: home, cwd: home, processEnv: {}, stdinStream: pipe },
  });
  // A pipe is not a terminal: no key editing, so its spaces and carriage
  // returns are the value's own.
  pipe.end(' first\r\nsecond \n');
  assert.equal(await running, 0);
  const stored = JSON.parse(await readFile(path.join(home, '.stratus', 'credentials.json'), 'utf8')) as {
    named?: { shared?: Record<string, string> };
  };
  assert.equal(stored.named?.shared?.['search.apiKey'], ' first\r\nsecond ');
  assert.match(io.output.stderr, /from stdin/);
});
