import './home-guard.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runCli } from '../src/index.ts';
import { STOP_SIGNALS } from '../src/interrupt.ts';
import { SUPERVISED_ENV } from '../src/supervisor.ts';

// What the service manager sees once a daemon has restarted: the process it
// started is now a supervisor, and the daemon doing the work is its child.
// Real processes on both sides, as `stratus serve` runs them.

const entrypoint = fileURLToPath(new URL('../src/bin.ts', import.meta.url));
const HELD = 'held after serve returned';

/**
 * Loaded into both processes by `--import` (the supervisor starts its child
 * with its own exec arguments), acting only in the replacement: once `stratus
 * serve` has returned there and nothing else holds the process, it stays up a
 * few seconds more and says so. On a loaded host that gap, between the drain
 * finishing and the process ending, is milliseconds wide; held open, a signal
 * can be aimed into it rather than hoped into it.
 */
const holdAfterServe = `
if (process.env[${JSON.stringify(SUPERVISED_ENV)}] === '1') {
  let held = false;
  process.on('beforeExit', () => {
    if (held) return;
    held = true;
    process.stderr.write(${JSON.stringify(`${HELD}\n`)});
    setTimeout(() => undefined, 3_000);
  });
}
`;

interface Restarted {
  /** The process the manager started: after the restart, the supervisor. */
  supervisor: number;
  /** The daemon the supervisor started in its place. */
  replacement: number;
  output: () => string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  until: (what: string, check: () => boolean) => Promise<void>;
  end: () => void;
}

/** `stratus serve` started, restarted once, and its replacement serving. */
const startRestarted = async (): Promise<Restarted> => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'stratus-supervised-stop-'));
  const preload = path.join(home, 'hold-after-serve.mjs');
  await writeFile(preload, holdAfterServe);
  const daemon = spawn(
    process.execPath,
    ['--experimental-strip-types', '--import', preload, entrypoint, 'serve', '--no-events', '--api-port', '0', '--no-log-file'],
    // Its own process group, so a stop can be sent to the group as a
    // service manager or a terminal sends one.
    { env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'], detached: true },
  );
  let output = '';
  daemon.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  daemon.stderr?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  // `close`: the process has ended and every pipe it and its replacement
  // shared is drained, so the output is whole when this settles.
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    daemon.once('close', (code, signal) => resolve({ code, signal }));
  });
  const end = (): void => {
    try {
      process.kill(-(daemon.pid as number), 'SIGKILL');
    } catch {
      // Already gone.
    }
  };
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  const until = async (what: string, check: () => boolean | Promise<boolean>): Promise<void> => {
    for (const deadline = Date.now() + 30_000; Date.now() < deadline; await sleep(50)) {
      if (await check()) {
        return;
      }
    }
    assert.fail(`${what} never happened:\n${output}`);
  };
  const published = async (): Promise<{ pid?: number; url: string } | undefined> => {
    try {
      return JSON.parse(await readFile(path.join(home, '.stratus', 'gateway.json'), 'utf8')) as { pid?: number; url: string };
    } catch {
      return undefined;
    }
  };

  try {
    let first: { pid?: number; url: string } | undefined;
    await until('the daemon publishing itself', async () => (first = await published()) !== undefined);
    const token = (await readFile(path.join(home, '.stratus', 'gateway-token'), 'utf8')).trim();
    await until('a restart being accepted', async () => {
      const answer = await fetch(`${first!.url}/api/v1/restart`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ reason: 'test' }),
      });
      const body = await answer.text();
      // Refused only while the first daemon is still starting.
      assert.ok(answer.status === 202 || (answer.status === 409 && body.includes('still starting')), body);
      return answer.status === 202;
    });
    let second: { pid?: number; url: string } | undefined;
    await until('a replacement daemon publishing itself', async () => {
      const current = await published();
      second = current?.pid !== first!.pid ? current : undefined;
      return second?.pid !== undefined;
    });
    // Serving, with its stop handler in: that is the step that prints this.
    await until('the replacement finishing its start', () => output.split('Press Ctrl+C to stop.').length - 1 === 2);
    assert.equal(first!.pid, daemon.pid);
    return { supervisor: daemon.pid as number, replacement: second!.pid as number, output: () => output, exited, until, end };
  } catch (error) {
    end();
    throw error;
  }
};

test('a stop the supervisor passes on after its replacement has drained still ends the service as stopped', {
  // A negative pid addresses a POSIX process group.
  skip: process.platform === 'win32' && 'process-group signals are POSIX',
}, async () => {
  // A stop sent to the group (systemd's KillMode=control-group, a terminal's
  // Ctrl+C) reaches the replacement from the kernel, and again forwarded by
  // the supervisor. The replacement's drain ignores the repeat, but once the
  // drain is over the signal is the process's to handle by default again. A
  // forward that lands then, on a loaded host, ends the replacement by that
  // signal after it already stopped cleanly. That is the stop that was
  // asked for, not a failure for the service manager to record or restart.
  const daemon = await startRestarted();
  try {
    process.kill(-daemon.supervisor, 'SIGTERM');
    await daemon.until('the replacement draining and winding down', () => daemon.output().includes(HELD));
    // The supervisor's forward of that stop, arriving late.
    process.kill(daemon.supervisor, 'SIGTERM');
    assert.deepEqual(await daemon.exited, { code: 0, signal: null }, daemon.output());
    assert.equal(daemon.output().split('stratusd stopped').length - 1, 2, daemon.output());
  } finally {
    daemon.end();
  }
});

test('serve says "Press Ctrl+C to stop." only once its stop handler is in', async () => {
  // A script or a test that sends the stop the instant it reads this line
  // must find the handler there; one that lands first ends the process by
  // the default action, undrained (seen on a Linux runner, a hangup sent on
  // the line killing the daemon outright).
  const home = await mkdtemp(path.join(os.tmpdir(), 'stratus-ready-line-'));
  const controller = new AbortController();
  const handlersWhenSaid: Record<string, number>[] = [];
  let stdout = '';
  const code = await runCli({
    argv: ['serve', '--no-events', '--api-port', '0', '--no-log-file'],
    streams: {
      stdout: {
        write(chunk: string) {
          stdout += chunk;
          if (chunk.includes('Press Ctrl+C to stop.')) {
            handlersWhenSaid.push(Object.fromEntries(STOP_SIGNALS.map((signal) => [signal, process.listenerCount(signal)])));
            setImmediate(() => controller.abort());
          }
          return true;
        },
      },
      stderr: { write() { return true; } },
    },
    env: { homeDir: home, cwd: home, processEnv: {}, shutdownSignal: controller.signal },
  });
  assert.equal(code, 0, stdout);
  assert.equal(handlersWhenSaid.length, 1, stdout);
  for (const signal of STOP_SIGNALS) {
    assert.ok((handlersWhenSaid[0]?.[signal] ?? 0) > 0, `no ${signal} handler yet when the line was said: ${JSON.stringify(handlersWhenSaid[0])}`);
  }
});

test('a hangup sent to the group (the terminal closed) ends a restarted service as stopped, each daemon drained', {
  skip: process.platform === 'win32' && 'process-group signals are POSIX',
}, async () => {
  // A foreground `stratus serve` whose terminal closes, or whose SSH session
  // drops: the hangup reaches the supervisor and its replacement alike.
  const daemon = await startRestarted();
  try {
    process.kill(-daemon.supervisor, 'SIGHUP');
    assert.deepEqual(await daemon.exited, { code: 0, signal: null }, daemon.output());
    assert.equal(daemon.output().split('stratusd stopped').length - 1, 2, daemon.output());
  } finally {
    daemon.end();
  }
});

test('a hangup ends a foreground stratus serve the way Ctrl+C does: drained, stopped, status 0', {
  skip: process.platform === 'win32' && 'POSIX signals',
}, async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'stratus-hangup-'));
  const daemon = spawn(
    process.execPath,
    ['--experimental-strip-types', entrypoint, 'serve', '--no-events', '--api-port', '0', '--no-log-file'],
    { env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let output = '';
  daemon.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  daemon.stderr?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    daemon.once('close', (code, signal) => resolve({ code, signal }));
  });
  try {
    for (const deadline = Date.now() + 30_000; !output.includes('Press Ctrl+C to stop.') && Date.now() < deadline;) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(output.includes('Press Ctrl+C to stop.'), `serve never finished starting:\n${output}`);

    daemon.kill('SIGHUP');
    assert.deepEqual(await exited, { code: 0, signal: null }, output);
    assert.match(output, /stratusd stopped/);
    // Stopped, not crashed: it took down the pointer clients find it by.
    await assert.rejects(readFile(path.join(home, '.stratus', 'gateway.json'), 'utf8'), { code: 'ENOENT' });
  } finally {
    daemon.kill('SIGKILL');
  }
});

test('a replacement ended by a signal nobody passed on is still a failure for the service manager', {
  skip: process.platform === 'win32' && 'POSIX signals',
}, async () => {
  // The kernel's OOM killer, or anything else that kills the daemon outright:
  // the supervisor exits with a failure, so systemd's Restart=on-failure and
  // launchd's KeepAlive bring the service back.
  const daemon = await startRestarted();
  try {
    process.kill(daemon.replacement, 'SIGKILL');
    assert.deepEqual(await daemon.exited, { code: 1, signal: null }, daemon.output());
  } finally {
    daemon.end();
  }
});
