import './home-guard.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { parseCommand, runCli } from '../src/index.ts';

/**
 * Every `--agent` the CLI takes, with the arguments it needs around it and
 * where the id lands. Each read the next word as the id whatever it was, so
 * `--agent` left without one took the next option as the agent.
 */
const SITES: Array<{ before: string[] }> = [
  { before: ['credential', 'set', 'foo.key'] },
  { before: ['credential', 'remove', 'foo.key'] },
  { before: ['credential', 'env', 'foo.key', 'FOO_KEY'] },
  { before: ['signin', 'set', 'anthropic'] },
  { before: ['signin', 'remove', 'anthropic'] },
  { before: ['channel', 'remove', 'imessage'] },
  { before: ['people', 'add', 'U0123ABCD'] },
  { before: ['skill', 'add', 'owner/repo'] },
  { before: ['logs'] },
  { before: ['tasks'] },
  { before: ['sessions'] },
];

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

const parse = (argv: string[]): Record<string, unknown> => parseCommand(argv) as unknown as Record<string, unknown>;

test('an --agent left without its id refuses the option after it instead of taking it as the agent', () => {
  for (const { before } of SITES) {
    for (const option of ['--shared', '--follow', '--format', '--env', '--approver', '--force', '-f', '-h', '-']) {
      assert.throws(
        () => parse([...before, '--agent', option]),
        (error: Error) => error.message === `Missing value for --agent: ${option} is an option, not an agent id. Put the agent's id right after --agent.`,
        `${before.join(' ')} --agent ${option}`,
      );
    }
  }
});

test('an --agent with its id reads it as before, and one at the end is still missing its value', () => {
  for (const { before } of SITES) {
    assert.equal(parse([...before, '--agent', 'ava']).agentId, 'ava', before.join(' '));
    assert.equal(parse([...before, '--agent', 'team-2']).agentId, 'team-2', before.join(' '));
    assert.throws(() => parse([...before, '--agent']), /^Error: Missing value for --agent$/, before.join(' '));
  }
});

test('credential set with --agent left without its id stores nothing and says what was missing', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'stratus-agent-option-'));
  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['credential', 'set', 'foo.key', '--agent', '--shared'],
    streams,
    env: { homeDir: home, cwd: home, processEnv: {}, stdin: 'secret-value' },
  });
  assert.notEqual(code, 0);
  assert.match(output.stderr, /Missing value for --agent: --shared is an option, not an agent id\./);
  assert.doesNotMatch(output.stdout, /Stored/);
  await assert.rejects(access(path.join(home, '.stratus', 'credentials.json')), { code: 'ENOENT' });
});
