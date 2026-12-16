import test from 'node:test';
import assert from 'node:assert/strict';

import type { Session } from '@stratusagent/core';
import {
  createLocalCommandExecutor,
  defineLocalCommandTool,
  type LocalCommandExecution,
  type LocalCommandInvocation,
} from '../src/index.ts';

// A tool whose program only wraps the command it means (a sandbox runner
// around a shell) names that command in its results, and leaves out the
// wrapper's arguments: they can run to kilobytes and say nothing about why
// the command failed. The process, and what the tool's hooks see, are as
// spawned.

const session: Session = {
  id: 'session-1',
  agent: { id: 'agent-1', name: 'Kernel' },
  status: 'running',
  messages: [],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

const call = { id: 'call-1', toolName: 'wrapped', input: {} };
const WRAPPER_ARGS = (script: string) => ['-e', script, '--', '--a-long-profile', 'x'.repeat(4_096)];

const wrapped = (
  script: string,
  extra: Partial<LocalCommandInvocation> = {},
  seen?: LocalCommandExecution[],
) => defineLocalCommandTool({
  name: 'wrapped',
  createCommand: () => ({ command: process.execPath, args: WRAPPER_ARGS(script), shownAs: '/bin/sh', ...extra }),
  annotateFailure(execution) {
    seen?.push(execution);
    return { hint: 'added by the tool' };
  },
});

const output = (result: { output: unknown }) => result.output as Record<string, unknown>;

test('a failed command is named by shownAs, without the wrapper\'s args', async () => {
  const seen: LocalCommandExecution[] = [];
  const result = await createLocalCommandExecutor().execute(call, wrapped('console.error("boom"); process.exit(4);', {}, seen), session);

  assert.equal(result.ok, false);
  assert.equal(result.error, 'Command exited with code 4: /bin/sh');
  assert.equal(output(result).command, '/bin/sh');
  assert.equal('args' in output(result), false);
  assert.equal(output(result).exitCode, 4);
  assert.equal(output(result).stderr, 'boom\n');
  assert.equal(output(result).hint, 'added by the tool');
  assert.ok(JSON.stringify(result.output).length < 1_000, 'the wrapper\'s arguments are not in the result');
  // The tool's own hook still sees what was spawned.
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.command, process.execPath);
  assert.deepEqual(seen[0]!.args, WRAPPER_ARGS('console.error("boom"); process.exit(4);'));
});

test('a command killed by a signal is named by shownAs', async () => {
  const result = await createLocalCommandExecutor().execute(call, wrapped('process.kill(process.pid, "SIGKILL")'), session);

  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /^Command was killed by SIGKILL, .*: \/bin\/sh$/);
  assert.equal('args' in output(result), false);
});

test('a timed-out command is named by shownAs, without the wrapper\'s args', async () => {
  const result = await createLocalCommandExecutor().execute(
    call,
    wrapped('setTimeout(() => {}, 5_000);', { timeoutMs: 25 }),
    session,
  );

  assert.equal(result.ok, false);
  assert.equal(result.error, 'Command timed out after 25ms: /bin/sh');
  assert.equal(output(result).command, '/bin/sh');
  assert.equal('args' in output(result), false);
  assert.equal(output(result).timedOut, true);
});

test('an aborted command is named by shownAs, without the wrapper\'s args', async () => {
  const controller = new AbortController();
  const tool = defineLocalCommandTool({
    name: 'wrapped',
    createCommand: () => {
      setTimeout(() => controller.abort(), 50);
      return { command: process.execPath, args: WRAPPER_ARGS('setTimeout(() => {}, 5_000);'), shownAs: '/bin/sh' };
    },
  });
  const result = await createLocalCommandExecutor().execute(call, tool, session, { signal: controller.signal });

  assert.equal(result.ok, false);
  assert.equal(result.error, 'Command aborted: /bin/sh');
  assert.equal(output(result).command, '/bin/sh');
  assert.equal('args' in output(result), false);
  assert.equal(output(result).aborted, true);
});

test('a success the tool does not parse itself is named by shownAs too', async () => {
  const result = await createLocalCommandExecutor().execute(call, wrapped('console.log("hi")'), session);

  assert.equal(result.ok, true);
  assert.equal(output(result).command, '/bin/sh');
  assert.equal('args' in output(result), false);
  assert.equal(output(result).stdout, 'hi\n');
});

test('without a usable shownAs, results name the program and carry its args, as before', async () => {
  for (const shownAs of [undefined, '', 42 as unknown as string]) {
    const tool = defineLocalCommandTool({
      name: 'plain',
      createCommand: () => ({
        command: process.execPath,
        args: ['-e', 'process.exit(3)'],
        ...(shownAs !== undefined ? { shownAs } : {}),
      }),
    });
    const result = await createLocalCommandExecutor().execute(call, tool, session);

    assert.equal(result.error, `Command exited with code 3: ${process.execPath}`, `shownAs ${JSON.stringify(shownAs)}`);
    assert.equal(output(result).command, process.execPath);
    assert.deepEqual(output(result).args, ['-e', 'process.exit(3)']);
  }
});
