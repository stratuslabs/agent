import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { Session, Tool } from '@stratusagent/core';
import {
  createLocalCommandExecutor,
  defineLocalCommandTool,
  LOCAL_COMMAND_MAX_TIMEOUT_MS,
} from '../src/index.ts';

const session: Session = {
  id: 'session-1',
  agent: { id: 'agent-1', name: 'Kernel' },
  status: 'running',
  messages: [],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

test('local command executor runs a local process and parses its result', async () => {
  const tool = defineLocalCommandTool({
    name: 'demo.echo',
    async createCommand(input) {
      const text = typeof input.text === 'string' ? input.text.trim() : 'empty input';
      const script = `const value = ${JSON.stringify(text)}; console.log(JSON.stringify({ received: value, uppercase: value.toUpperCase(), length: value.length }));`;

      return {
        command: process.execPath,
        args: ['-e', script],
      };
    },
    parseResult(result) {
      return JSON.parse(result.stdout) as { received: string; uppercase: string; length: number };
    },
  });

  const executor = createLocalCommandExecutor();
  const result = await executor.execute({
    id: 'call-1',
    toolName: 'demo.echo',
    input: { text: 'stratus' },
  }, tool, session);

  assert.deepEqual(result, {
    callId: 'call-1',
    toolName: 'demo.echo',
    ok: true,
    output: {
      received: 'stratus',
      uppercase: 'STRATUS',
      length: 7,
    },
    trust: 'agent',
  });
});

test('local command executor falls back to direct tool execution for plain tools', async () => {
  const tool: Tool = {
    name: 'plain.echo',
    async execute(input) {
      return { echoed: String(input.value).toUpperCase() };
    },
  };

  const executor = createLocalCommandExecutor();
  const result = await executor.execute({
    id: 'call-2',
    toolName: 'plain.echo',
    input: { value: 'mini' },
  }, tool, session);

  assert.deepEqual(result, {
    callId: 'call-2',
    toolName: 'plain.echo',
    ok: true,
    output: { echoed: 'MINI' },
    trust: 'agent',
  });
});

test('local command executor captures non-zero exits as failures', async () => {
  const tool = defineLocalCommandTool({
    name: 'explode',
    createCommand() {
      return {
        command: process.execPath,
        args: ['-e', 'console.error("boom"); process.exit(4);'],
      };
    },
  });

  const executor = createLocalCommandExecutor();
  const result = await executor.execute({
    id: 'call-3',
    toolName: 'explode',
    input: {},
  }, tool, session);

  assert.equal(result.ok, false);
  assert.equal(result.error, `Command exited with code 4: ${process.execPath}`);

  const output = result.output as Record<string, unknown>;
  assert.equal(output.command, process.execPath);
  assert.deepEqual(output.args, ['-e', 'console.error("boom"); process.exit(4);']);
  assert.equal(output.stdout, '');
  assert.equal(output.stderr, 'boom\n');
  assert.equal(output.exitCode, 4);
  assert.equal(output.timedOut, false);
  assert.equal(typeof output.durationMs, 'number');
});

// A process ended by a signal has no exit code: Node reports `code: null`
// and the signal beside it. `-1` stands in for the code so readers of
// `exitCode` keep a number, and the signal is what says what happened.
const killedBy = (signal: string) => defineLocalCommandTool({
  name: 'killed',
  createCommand() {
    return { command: process.execPath, args: ['-e', `process.kill(process.pid, ${JSON.stringify(signal)})`] };
  },
});

test('a command killed by SIGKILL names the signal, and what usually sends it', async () => {
  const result = await createLocalCommandExecutor().execute({ id: 'call-kill', toolName: 'killed', input: {} }, killedBy('SIGKILL'), session);

  assert.equal(result.ok, false);
  assert.equal(
    result.error,
    `Command was killed by SIGKILL, which is usually the system running out of memory or another process stopping it: ${process.execPath}`,
  );
  const output = result.output as Record<string, unknown>;
  assert.equal(output.signal, 'SIGKILL');
  assert.equal(output.exitCode, -1);
  assert.equal(output.timedOut, false);
  assert.equal(output.aborted, false);
});

test('a command killed by another signal names that signal alone', async () => {
  const result = await createLocalCommandExecutor().execute({ id: 'call-term', toolName: 'killed', input: {} }, killedBy('SIGTERM'), session);

  assert.equal(result.ok, false);
  assert.equal(result.error, `Command was killed by SIGTERM: ${process.execPath}`);
  assert.equal((result.output as Record<string, unknown>).signal, 'SIGTERM');
});

test('a shell running one command reports the signal that ended it', async () => {
  // A shell that execs its command (bash and dash do for a lone one, which
  // is the shape most shell.run calls have) ends by that command's signal.
  // `exec` spelled out, so the test does not depend on one shell's habit.
  const tool = defineLocalCommandTool({
    name: 'shell-killed',
    createCommand() {
      return { command: '/bin/sh', args: ['-c', `exec "${process.execPath}" -e "process.kill(process.pid, 'SIGKILL')"`] };
    },
  });
  const result = await createLocalCommandExecutor().execute({ id: 'call-sh-kill', toolName: 'shell-killed', input: {} }, tool, session);

  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /^Command was killed by SIGKILL, /);
  assert.equal((result.output as Record<string, unknown>).signal, 'SIGKILL');
});

test('an exit, even one a shell reports for a signal, carries no signal of its own', async () => {
  // 137 is what a shell says for a child it saw killed; the shell itself
  // exited, and only what the executor observed is claimed.
  const tool = defineLocalCommandTool({
    name: 'exits',
    createCommand() {
      return { command: '/bin/sh', args: ['-c', 'exit 137'] };
    },
  });
  const result = await createLocalCommandExecutor().execute({ id: 'call-137', toolName: 'exits', input: {} }, tool, session);

  assert.equal(result.error, 'Command exited with code 137: /bin/sh');
  assert.equal('signal' in (result.output as Record<string, unknown>), false);
});

test('a timeout cut to the ceiling says so, and what to do instead', async () => {
  const tool = defineLocalCommandTool({
    name: 'slow',
    createCommand() {
      return {
        command: process.execPath,
        args: ['-e', 'setTimeout(() => console.log("late"), 200);'],
        timeoutMs: 3_600_000,
      };
    },
  });

  // A ceiling small enough to test with; the default is five minutes.
  const executor = createLocalCommandExecutor({ maxTimeoutMs: 25 });
  const result = await executor.execute({ id: 'call-cap', toolName: 'slow', input: {} }, tool, session);

  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /^Command timed out after 25ms, the most a command may run here \(it asked for 3600000ms\)/);
  assert.match(result.error ?? '', /in the background with its output redirected to a file/);
  assert.equal((result.output as Record<string, unknown>).timedOut, true);
});

test('a host default above the ceiling is reported as cut too', async () => {
  const tool = defineLocalCommandTool({
    name: 'slow',
    createCommand() {
      return { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 200);'] };
    },
  });
  const executor = createLocalCommandExecutor({ defaultTimeoutMs: 1_000, maxTimeoutMs: 25 });
  const result = await executor.execute({ id: 'call-default-cap', toolName: 'slow', input: {} }, tool, session);
  assert.match(result.error ?? '', /^Command timed out after 25ms, the most a command may run here \(it asked for 1000ms\)/);
});

test('the default ceiling is five minutes, and is exported for tools to describe', () => {
  assert.equal(LOCAL_COMMAND_MAX_TIMEOUT_MS, 300_000);
});

test('local command executor times out long-running processes', async () => {
  const tool = defineLocalCommandTool({
    name: 'slow',
    createCommand() {
      return {
        command: process.execPath,
        args: ['-e', 'setTimeout(() => console.log("late"), 200);'],
        timeoutMs: 25,
      };
    },
  });

  const executor = createLocalCommandExecutor();
  const result = await executor.execute({
    id: 'call-4',
    toolName: 'slow',
    input: {},
  }, tool, session);

  assert.equal(result.ok, false);
  assert.equal(result.error, `Command timed out after 25ms: ${process.execPath}`);

  const output = result.output as Record<string, unknown>;
  assert.equal(output.command, process.execPath);
  assert.deepEqual(output.args, ['-e', 'setTimeout(() => console.log("late"), 200);']);
  assert.equal(output.stdout, '');
  assert.equal(output.stderr, '');
  assert.equal(output.exitCode, -1);
  assert.equal(output.timedOut, true);
  assert.equal(typeof output.durationMs, 'number');
});

test('a command that exited, leaving a background job on its output, is told so rather than only timed out', async () => {
  // The shell exits at once; the `sleep` it put in the background inherited
  // its stdout, so the pipe stays open and the call waits out the timeout.
  // "Timed out" alone reads as the command having been slow, and the
  // obvious next try, a longer timeout, waits longer for the same result.
  const tool = defineLocalCommandTool({
    name: 'shell.background',
    createCommand() {
      return { command: '/bin/sh', args: ['-c', 'echo started; sleep 5 &'], timeoutMs: 300 };
    },
  });

  const result = await createLocalCommandExecutor().execute({ id: 'call-background', toolName: 'shell.background', input: {} }, tool, session);

  assert.equal(result.ok, false);
  assert.match(
    result.error ?? '',
    /^Command exited with code 0 after \d+ms, but something it started in the background kept its output open, so the call waited out the 300ms timeout and then killed what was still running: \/bin\/sh\. /,
  );
  assert.match(result.error ?? '', /redirected to a file \(`job > job\.log 2>&1 &`\)/);
  const output = result.output as Record<string, unknown>;
  assert.equal(output.timedOut, true);
  assert.equal(output.exitCode, 0);
  assert.equal(output.stdout, 'started\n');
});

test('the background-job message carries the code the command itself exited with', async () => {
  const tool = defineLocalCommandTool({
    name: 'shell.background',
    createCommand() {
      return { command: '/bin/sh', args: ['-c', 'sleep 5 & exit 3'], timeoutMs: 300 };
    },
  });

  const result = await createLocalCommandExecutor().execute({ id: 'call-background-code', toolName: 'shell.background', input: {} }, tool, session);

  assert.match(result.error ?? '', /^Command exited with code 3 after \d+ms, but something it started in the background kept its output open/);
});

test('a command cut to the ceiling that exited, leaving a background job, gets the background-job message', async () => {
  // A longer timeout would not have helped it, so the ceiling is not the
  // cause to name.
  const tool = defineLocalCommandTool({
    name: 'shell.background',
    createCommand() {
      return { command: '/bin/sh', args: ['-c', 'sleep 5 &'], timeoutMs: 3_600_000 };
    },
  });

  const result = await createLocalCommandExecutor({ maxTimeoutMs: 300 }).execute({ id: 'call-background-cap', toolName: 'shell.background', input: {} }, tool, session);

  assert.match(result.error ?? '', /^Command exited with code 0 after \d+ms, but something it started in the background kept its output open, so the call waited out the 300ms timeout/);
  assert.doesNotMatch(result.error ?? '', /the most a command may run here/);
});

test('local command executor preserves utf-8 characters split across stdout chunks', async () => {
  const tool = defineLocalCommandTool({
    name: 'utf8.echo',
    createCommand() {
      return {
        command: process.execPath,
        args: ['-e', `process.stdout.write(Buffer.from([0xF0, 0x9F])); setTimeout(() => process.stdout.end(Buffer.from([0x98, 0x80])), 10);`],
      };
    },
  });

  const executor = createLocalCommandExecutor();
  const result = await executor.execute({
    id: 'call-5',
    toolName: 'utf8.echo',
    input: {},
  }, tool, session);

  assert.equal(result.ok, true);
  const output = result.output as Record<string, unknown>;
  assert.equal(output.stdout, '😀');
});

/** The note a cut stream carries where its middle was left out. */
const cutNote = (bytes: number): string =>
  `\n[Stratus: ${bytes.toLocaleString('en-US')} bytes of this output were cut here. Its start and its end are kept.]\n`;

test('output past maxOutputBytes keeps its start and its end, each cut between characters', async () => {
  // 'é' is two bytes. A 1001-byte cap keeps 501 bytes of the start, which
  // ends inside an 'é', and 500 of the end, which starts inside one (the
  // 'z' makes the total odd): both cuts drop the half character, and the
  // note says how many bytes went.
  const tool = defineLocalCommandTool({
    name: 'flood',
    createCommand() {
      return {
        command: process.execPath,
        args: ['-e', 'process.stdout.write("é".repeat(3000) + "z"); process.stderr.write("short")'],
        maxOutputBytes: 1001,
      };
    },
  });

  const executor = createLocalCommandExecutor();
  const result = await executor.execute({ id: 'call-flood', toolName: 'flood', input: {} }, tool, session);

  assert.equal(result.ok, true);
  const output = result.output as Record<string, unknown>;
  assert.equal(output.stdout, `${'é'.repeat(250)}${cutNote(5002)}${'é'.repeat(249)}z`);
  assert.equal(output.stdoutTruncated, true);
  assert.equal(output.stdoutCutBytes, 5002);
  assert.equal(output.stderr, 'short');
  assert.equal(output.stderrTruncated, false);
  assert.equal('stderrCutBytes' in output, false);
});

test('a cut stream that is not valid UTF-8 counts the bytes it left out, not the characters it shows', async () => {
  // 0xff decodes to U+FFFD, three bytes where the stream had one, so a
  // count taken from the decoded text came out at 0 here: the result then
  // read as uncut and lost its end. 102 bytes under a 100-byte cap leave 2 out.
  const tool = defineLocalCommandTool({
    name: 'binary',
    createCommand: () => ({
      command: process.execPath,
      args: ['-e', 'process.stdout.write(Buffer.concat([Buffer.from([0xff]), Buffer.from("a".repeat(93) + "SUMMARY\\n")]))'],
      maxOutputBytes: 100,
    }),
  });
  const result = await createLocalCommandExecutor().execute({ id: 'call-binary', toolName: 'binary', input: {} }, tool, session);
  const output = result.output as Record<string, unknown>;
  assert.equal(output.stdoutCutBytes, 2);
  assert.equal(output.stdout, `\uFFFD${'a'.repeat(49)}${cutNote(2)}${'a'.repeat(42)}SUMMARY\n`);
});

test('the executor’s own cap applies when the invocation sets none', async () => {
  const tool = defineLocalCommandTool({
    name: 'flood.default',
    createCommand() {
      return {
        command: process.execPath,
        args: ['-e', 'process.stdout.write("x".repeat(5000))'],
      };
    },
  });

  const executor = createLocalCommandExecutor({ maxOutputBytes: 1000 });
  const result = await executor.execute({ id: 'call-flood-default', toolName: 'flood.default', input: {} }, tool, session);

  assert.equal(result.ok, true);
  const output = result.output as Record<string, unknown>;
  assert.equal(output.stdout, `${'x'.repeat(500)}${cutNote(4000)}${'x'.repeat(500)}`);
  assert.equal(output.stdoutTruncated, true);
  assert.equal(output.stdoutCutBytes, 4000);
});

test('a long output keeps its last lines, where a build says how it ended, failed or not', async () => {
  const script = (exit: number) => [
    'for (let i = 1; i <= 40000; i += 1) process.stdout.write(i + "\\n");',
    'process.stdout.write("Tests: 3 failed, 997 passed\\n");',
    'for (let i = 1; i <= 40000; i += 1) process.stderr.write("warning " + i + "\\n");',
    'process.stderr.write("error: cannot find module ./config\\n");',
    `process.exitCode = ${exit};`,
  ].join(' ');
  for (const exit of [0, 1]) {
    const tool = defineLocalCommandTool({
      name: 'build',
      createCommand: () => ({ command: process.execPath, args: ['-e', script(exit)], maxOutputBytes: 2000 }),
    });
    const result = await createLocalCommandExecutor().execute({ id: 'call-build', toolName: 'build', input: {} }, tool, session);
    assert.equal(result.ok, exit === 0, JSON.stringify(result).slice(0, 300));
    const output = result.output as Record<string, unknown>;
    const stdout = String(output.stdout);
    const stderr = String(output.stderr);
    assert.ok(stdout.startsWith('1\n2\n3\n'), stdout.slice(0, 40));
    assert.ok(stdout.endsWith('40000\nTests: 3 failed, 997 passed\n'), stdout.slice(-60));
    assert.ok(stderr.endsWith('error: cannot find module ./config\n'), stderr.slice(-60));
    // Everything left out is counted, and the note is the only addition.
    const shown = stdout.split(/\n\[Stratus: [\d,]+ bytes of this output were cut here\. Its start and its end are kept\.\]\n/);
    assert.equal(shown.length, 2, 'one note');
    const total = Array.from({ length: 40000 }, (_, i) => `${i + 1}\n`).join('').length + 'Tests: 3 failed, 997 passed\n'.length;
    assert.equal(output.stdoutCutBytes, total - Buffer.byteLength(shown.join(''), 'utf8'));
    assert.ok(Buffer.byteLength(shown.join(''), 'utf8') <= 2000);
  }
});

test('local command executor kills the child when the turn aborts', async () => {
  const tool = defineLocalCommandTool({
    name: 'sleepy',
    createCommand() {
      return {
        command: process.execPath,
        args: ['-e', 'setTimeout(() => console.log("survived"), 5000);'],
      };
    },
  });

  const controller = new AbortController();
  const executor = createLocalCommandExecutor();
  const startedAt = Date.now();
  setTimeout(() => controller.abort(), 50);

  const result = await executor.execute(
    { id: 'call-abort', toolName: 'sleepy', input: {} },
    tool,
    session,
    { signal: controller.signal },
  );

  assert.equal(result.ok, false);
  assert.equal(result.error, `Command aborted: ${process.execPath}`);
  const output = result.output as Record<string, unknown>;
  assert.equal(output.aborted, true);
  assert.equal(output.stdout, '');
  // The child died with the abort, not with its own 5s timer.
  assert.ok(Date.now() - startedAt < 4000);
});

test('cancellation kills the whole process tree, not just the direct child', async () => {
  const tool = defineLocalCommandTool({
    name: 'tree',
    createCommand() {
      // A shell whose grandchild would outlive a direct-child-only kill.
      return {
        command: 'sh',
        args: ['-c', `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 5000)" & wait`],
      };
    },
  });

  const controller = new AbortController();
  const executor = createLocalCommandExecutor();
  const startedAt = Date.now();
  setTimeout(() => controller.abort(), 100);

  const result = await executor.execute(
    { id: 'call-tree', toolName: 'tree', input: {} },
    tool,
    session,
    { signal: controller.signal },
  );

  assert.equal(result.ok, false);
  const output = result.output as Record<string, unknown>;
  assert.equal(output.aborted, true);
  // The wait ended because the grandchild died with the group — well
  // before its own 5s timer.
  assert.ok(Date.now() - startedAt < 4000);
});

test('a timeout settles even when an escaped grandchild still holds the output pipe', async () => {
  // The grandchild starts `detached` — its own session, outside the group
  // the timeout kills — with the command's stdout inherited, and outlives
  // both the timeout and the test's patience. Before the fix, the call
  // waited for it to exit on its own. It then writes to that inherited
  // stdout and records how that went: a read end destroyed under it would
  // make the write fail with EPIPE (SIGPIPE, for a process that has not
  // ignored it), and the survivor is meant to survive.
  //
  // Wall-clock by necessity, so the margins are wide: the timeout is ten
  // times a node startup, the survivor's write lands five timeouts later,
  // and the call must settle well before that write.
  const marker = path.join(await mkdtemp(path.join(os.tmpdir(), 'stratus-executor-')), 'late-write');
  const grandchild = `
    setTimeout(() => {
      process.stdout.write('late\\n', (error) => {
        require('node:fs').writeFileSync(${JSON.stringify(marker)}, error ? 'failed: ' + error.code : 'written');
      });
    }, 2500);
  `;
  const script = `
    const { spawn } = require('node:child_process');
    spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { detached: true, stdio: ['ignore', 'inherit', 'ignore'] }).unref();
    setTimeout(() => {}, 5000);
  `;
  const tool = defineLocalCommandTool({
    name: 'escapee',
    createCommand() {
      return { command: process.execPath, args: ['-e', script], timeoutMs: 500 };
    },
  });

  const executor = createLocalCommandExecutor();
  const startedAt = Date.now();
  const result = await executor.execute({ id: 'call-escapee', toolName: 'escapee', input: {} }, tool, session);

  assert.equal(result.ok, false);
  const output = result.output as Record<string, unknown>;
  assert.equal(output.timedOut, true);
  // Settled with the timeout, not with the grandchild's lifetime.
  assert.ok(Date.now() - startedAt < 2000, `took ${Date.now() - startedAt}ms`);

  // The gate is the marker the survivor writes after the call has settled;
  // the loop is bounded so a survivor that died instead fails the test
  // rather than hanging it.
  let outcome = '';
  for (let attempt = 0; attempt < 200 && outcome === ''; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    outcome = await readFile(marker, 'utf8').catch(() => '');
  }
  assert.equal(outcome, 'written');
});

test('cancellation settles the turn even when createCommand never resolves', async () => {
  // The factory runs before any process exists; the abort signal must be
  // honored there too, or a cancelled turn (and a draining daemon) waits
  // on it forever.
  const tool = defineLocalCommandTool({
    name: 'stuck.factory',
    createCommand: () => new Promise(() => {}),
  });

  const executor = createLocalCommandExecutor();
  const controller = new AbortController();
  const pending = executor.execute(
    { id: 'c-stuck', toolName: 'stuck.factory', input: {} },
    tool,
    session,
    { signal: controller.signal },
  );
  setTimeout(() => controller.abort(), 20);

  const result = await pending;
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /aborted/i);
});

test('a command is not spawned when the signal fired during construction', async () => {
  let spawned = 0;
  const executor = createLocalCommandExecutor({
    spawn: ((..._args: unknown[]) => {
      spawned += 1;
      throw new Error('must not spawn');
    }) as never,
  });

  const controller = new AbortController();
  const tool = defineLocalCommandTool({
    name: 'late.factory',
    createCommand: async () => {
      controller.abort();
      return { command: 'echo', args: ['hi'] };
    },
  });

  const result = await executor.execute(
    { id: 'c-late', toolName: 'late.factory', input: {} },
    tool,
    session,
    { signal: controller.signal },
  );

  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /aborted/i);
  assert.equal(spawned, 0);
});

test('cancellation settles the turn even when parseResult never resolves', async () => {
  // The subprocess exits cleanly, then the parser blocks: the turn's
  // signal must settle this phase too, or the drain waits on it forever.
  const tool = defineLocalCommandTool({
    name: 'stuck.parser',
    createCommand: () => ({ command: process.execPath, args: ['-e', ''] }),
    parseResult: () => new Promise(() => {}),
  });

  const executor = createLocalCommandExecutor();
  const controller = new AbortController();
  const pending = executor.execute(
    { id: 'c-parse', toolName: 'stuck.parser', input: {} },
    tool,
    session,
    { signal: controller.signal },
  );
  setTimeout(() => controller.abort(), 100);

  const result = await pending;
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /aborted/i);
});

test('a replacement environment gives the child only what was granted', async (t) => {
  // A secret in the daemon's own environment, exactly where a real one
  // lives: exported by the operator before `stratus serve` started.
  process.env.ANTHROPIC_API_KEY = 'sk-ant-not-for-the-child';
  process.env.STRATUS_TEST_AMBIENT = 'ambient';
  t.after(() => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.STRATUS_TEST_AMBIENT;
  });

  // `env` prints exactly the environment it was started with. A Node child
  // would not: on macOS, CoreFoundation adds __CF_USER_TEXT_ENCODING to a
  // process's own environment as it starts, so a Node child reports a
  // variable the executor never passed.
  const dumpEnv = (envMode: 'inherit' | 'replace'): Tool => defineLocalCommandTool({
    name: `demo.env.${envMode}`,
    async createCommand() {
      return {
        command: '/usr/bin/env',
        args: [],
        env: { GRANTED: 'yes' },
        envMode,
      };
    },
    parseResult(result) {
      const entries = result.stdout.split('\n').flatMap((line) => {
        const at = line.indexOf('=');
        return at > 0 ? [[line.slice(0, at), line.slice(at + 1)] as const] : [];
      });
      return Object.fromEntries(entries) as Record<string, string>;
    },
  });

  const executor = createLocalCommandExecutor();
  const replaced = await executor.execute(
    { id: 'call-replace', toolName: 'demo.env.replace', input: {} },
    dumpEnv('replace'),
    session,
  );
  assert.equal(replaced.ok, true);
  const replacedEnv = replaced.output as Record<string, string>;
  assert.equal(replacedEnv.GRANTED, 'yes');
  assert.equal(replacedEnv.ANTHROPIC_API_KEY, undefined);
  assert.equal(replacedEnv.STRATUS_TEST_AMBIENT, undefined);
  // Not "mostly scrubbed": the child's environment is what was granted and
  // nothing else, so a variable nobody thought to blocklist is still absent.
  assert.deepEqual(Object.keys(replacedEnv), ['GRANTED']);

  // The default is unchanged, because a fixed-argv tool written in this
  // repository is not the thing being defended against.
  const inherited = await executor.execute(
    { id: 'call-inherit', toolName: 'demo.env.inherit', input: {} },
    dumpEnv('inherit'),
    session,
  );
  const inheritedEnv = inherited.output as Record<string, string>;
  assert.equal(inheritedEnv.GRANTED, 'yes');
  assert.equal(inheritedEnv.STRATUS_TEST_AMBIENT, 'ambient');
});

test('settleTrust runs after the process exits and labels every outcome; a throwing hook labels external', async () => {
  const order: string[] = [];
  const tool = (exit: number, settle: () => Promise<'unknown' | 'external' | undefined>) => defineLocalCommandTool({
    name: 'demo.settle',
    createCommand() {
      return { command: process.execPath, args: ['-e', `process.exitCode = ${exit}`] };
    },
    async settleTrust() {
      order.push('settle');
      return settle();
    },
    parseResult() {
      order.push('parse');
      return 'ok';
    },
  });
  const executor = createLocalCommandExecutor();
  const run = (t: ReturnType<typeof tool>) => executor.execute({ id: 'c', toolName: 'demo.settle', input: {} }, t, session);

  const ok = await run(tool(0, async () => 'external'));
  assert.equal(ok.ok, true);
  assert.equal(ok.trust, 'external');
  assert.deepEqual(order, ['settle', 'parse']);

  const failed = await run(tool(2, async () => 'unknown'));
  assert.equal(failed.ok, false);
  assert.equal(failed.trust, 'unknown');

  const unchanged = await run(tool(0, async () => undefined));
  assert.equal(unchanged.trust, 'agent');

  const threw = await run(tool(0, async () => { throw new Error('ledger gone'); }));
  assert.equal(threw.ok, true);
  assert.equal(threw.trust, 'external');
});

test('a settleTrust that never settles labels external and still returns the result', async () => {
  const tool = defineLocalCommandTool({
    name: 'demo.stuck',
    createCommand() {
      return { command: process.execPath, args: ['-e', ''] };
    },
    settleTrust() {
      return new Promise<undefined>(() => {});
    },
  });
  const started = Date.now();
  const result = await createLocalCommandExecutor().execute({ id: 'c', toolName: 'demo.stuck', input: {} }, tool, session);
  assert.equal(result.ok, true);
  assert.equal(result.trust, 'external');
  assert.ok(Date.now() - started < 10_000);
});

test('values named in redact never reach a result, whether the command succeeds, fails or times out', async () => {
  const secret = 'tok-0123456789abcdef';
  const run = async (script: string, extra: { maxOutputBytes?: number; timeoutMs?: number } = {}) => {
    const tool = defineLocalCommandTool({
      name: 'leaky',
      createCommand() {
        return {
          command: process.execPath,
          args: ['-e', script],
          env: { SECRET: secret },
          redact: [secret],
          ...extra,
        };
      },
    });
    return createLocalCommandExecutor().execute({ id: 'call-leak', toolName: 'leaky', input: {} }, tool, session);
  };
  const out = (result: { output: unknown }) => result.output as Record<string, unknown>;

  const ok = await run('console.log("key=" + process.env.SECRET); console.error(process.env.SECRET)');
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(out(ok).stdout, 'key=[redacted]\n');
  assert.equal(out(ok).stderr, '[redacted]\n');

  const failed = await run('console.log(process.env.SECRET); process.exit(3)');
  assert.equal(failed.ok, false);
  assert.equal(out(failed).stdout, '[redacted]\n');
  assert.ok(!JSON.stringify(failed).includes(secret), JSON.stringify(failed));

  const timedOut = await run('console.log(process.env.SECRET); setTimeout(() => {}, 10_000)', { timeoutMs: 300 });
  assert.equal(out(timedOut).timedOut, true);
  assert.equal(out(timedOut).stdout, '[redacted]\n');

  // Output without the value is untouched.
  const clean = await run('console.log("nothing here")');
  assert.equal(out(clean).stdout, 'nothing here\n');
});

test('a key the output cap cuts is masked on either side of the cut', async () => {
  const secret = 'tok-0123456789abcdef';
  const run = async (script: string, maxOutputBytes: number) => {
    const tool = defineLocalCommandTool({
      name: 'leaky.cut',
      createCommand: () => ({
        command: process.execPath,
        args: ['-e', script],
        env: { SECRET: secret },
        redact: [secret],
        maxOutputBytes,
      }),
    });
    return createLocalCommandExecutor().execute({ id: 'call-leak-cut', toolName: 'leaky.cut', input: {} }, tool, session);
  };
  const out = (result: { output: unknown }) => result.output as Record<string, unknown>;

  // A cap that lands inside the printed key: what was kept of it goes too,
  // on either side of the cut. 40 bytes under a 30-byte cap keep 15 of the
  // start, ending in 'tok-0', and 15 of the end, starting with 'bcdef'.
  const cut = await run('process.stdout.write("0123456789" + process.env.SECRET + "0123456789")', 30);
  assert.equal(out(cut).stdoutTruncated, true);
  assert.equal(out(cut).stdout, `0123456789[redacted]${cutNote(10)}[redacted]0123456789`);
  // The key whole on one side of the cut goes as anywhere else.
  const before = await run('process.stdout.write(process.env.SECRET + "x".repeat(60))', 40);
  assert.equal(out(before).stdout, `[redacted]${cutNote(40)}${'x'.repeat(20)}`);
  const after = await run('process.stdout.write("x".repeat(60) + process.env.SECRET)', 40);
  assert.equal(out(after).stdout, `${'x'.repeat(20)}${cutNote(40)}[redacted]`);
  // Three characters or fewer of it stay, at either edge: no more than a
  // key's kind, or its last three, tells.
  const stub = await run('process.stdout.write("0123456789" + process.env.SECRET + "0123456789")', 26);
  assert.equal(out(stub).stdout, `0123456789tok${cutNote(14)}def0123456789`);
});
