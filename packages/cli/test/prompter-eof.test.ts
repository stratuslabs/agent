import './home-guard.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Loaded before the CLI: stdin claims to be a terminal, so the command takes
// its guided path and readline reads keys (Ctrl+D, Ctrl+C) the way it does
// from a person's terminal. Raw mode is a no-op on a pipe.
const terminalStdin = 'data:text/javascript,'
  + encodeURIComponent('Object.defineProperty(process.stdin,"isTTY",{value:true});process.stdin.setRawMode=()=>process.stdin;');

/**
 * Runs the source `stratus agent new --name Probe` in its own home with a
 * terminal-like stdin, answers the name question with Enter, then sends
 * `key` at the personality question. Stdin stays open, as a terminal does,
 * so the CLI ends on its own or not at all.
 */
const keyAtPersonalityQuestion = async (key: string) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'stratus-prompter-eof-'));
  await mkdir(path.join(home, '.stratus'), { recursive: true });
  const child = spawn(
    process.execPath,
    ['--experimental-strip-types', '--import', terminalStdin, './src/bin.ts', 'agent', 'new', '--name', 'Probe'],
    { cwd: packageDir, env: { ...process.env, HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  const closed = once(child, 'close') as Promise<[number | null, NodeJS.Signals | null]>;

  const waitForOutput = async (text: string): Promise<void> => {
    const deadline = Date.now() + 20_000;
    while (!stdout.includes(text)) {
      assert.ok(Date.now() < deadline, `never showed ${JSON.stringify(text)}:\n${stdout}\n${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };

  await waitForOutput('Choose your name: ');
  child.stdin.write('\r');
  await waitForOutput('Describe their personality');
  child.stdin.write(key);

  const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
  try {
    const [code, signal] = await closed;
    return { code, signal, stdout, stderr, agents: await readdir(path.join(home, '.stratus')).catch(() => []) };
  } finally {
    clearTimeout(timer);
    child.stdin.destroy();
  }
};

test('Ctrl+D at a guided question leaves the CLI with exit 1, not an unsettled promise', { timeout: 30_000 }, async () => {
  const result = await keyAtPersonalityQuestion('\u0004');

  assert.doesNotMatch(result.stderr, /unsettled top-level await/, 'the question settled instead of stranding runCli');
  assert.deepEqual([result.code, result.signal], [1, null], `exit 1 on its own:\n${result.stdout}\n${result.stderr}`);
  assert.deepEqual(result.agents, [], 'no soul was written for a question left unanswered');
});

test('Ctrl+C at a guided question still leaves with exit 130', { timeout: 30_000 }, async () => {
  const result = await keyAtPersonalityQuestion('\u0003');

  assert.deepEqual([result.code, result.signal], [130, null], `exit 130:\n${result.stdout}\n${result.stderr}`);
  assert.deepEqual(result.agents, []);
});
