import './home-guard.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { claimHome } from '@stratusagent/gateway';

import { runCli } from '../src/index.ts';

// `stratus dashboard` asks the daemon named in gateway.json before it does
// anything else. An address that takes the connection and never answers (a
// stuck daemon, or a port something else now holds) must not hold the
// command silently until fetch's own limit, minutes later.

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

/**
 * An address that accepts connections and never answers. `close` destroys
 * the connections it took, so a request still waiting on one fails instead
 * of keeping the test process open.
 */
const silentAddress = async () => {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise((resolve) => server.close(resolve));
    },
  };
};

/** A home whose gateway.json names `url`, with a token to send it. */
const publishedHome = async (prefix: string, url: string) => {
  const home = await mkdtemp(path.join(os.tmpdir(), prefix));
  await mkdir(path.join(home, '.stratus'), { recursive: true });
  await writeFile(path.join(home, '.stratus', 'gateway.json'), JSON.stringify({ url }));
  await writeFile(path.join(home, '.stratus', 'gateway-token'), 'token\n');
  return home;
};

/** `run`'s result, or a failure once `ms` pass: a hang fails the test instead of stalling the suite. */
const within = async <T>(ms: number, run: Promise<T>): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`stratus dashboard was still waiting after ${ms / 1000}s`)), ms);
  });
  try {
    return await Promise.race([run, late]);
  } finally {
    clearTimeout(timer);
  }
};

test('a published address that never answers is given up on, and the command starts its own daemon', async () => {
  const silent = await silentAddress();
  const home = await publishedHome('stratus-dash-silent-', silent.url);
  try {
    const { streams, output } = createStreams();
    const startedAt = Date.now();

    const exitCode = await within(20_000, runCli({
      argv: ['dashboard', '--port', '0', '--no-open'],
      streams,
      env: { homeDir: home, cwd: home, processEnv: {}, packageResolver: () => true, dashboardAutoShutdownMs: 50 },
    }));

    assert.equal(exitCode, 0, output.stderr);
    assert.ok(output.stdout.includes(`No daemon answered at ${silent.url} — starting one.`), output.stdout);
    assert.match(output.stdout, /ready at http:\/\/127\.0\.0\.1:\d+/);
    assert.ok(!output.stdout.includes(`ready at ${silent.url}`), output.stdout);
    assert.ok(Date.now() - startedAt < 15_000, `took ${Date.now() - startedAt} ms`);
  } finally {
    await silent.close();
  }
});

test('a held home whose published address never answers says so, not that none was published', async () => {
  const silent = await silentAddress();
  const home = await publishedHome('stratus-dash-silent-held-', silent.url);
  const env = { homeDir: home, cwd: home, processEnv: {} };
  // The daemon that published the address: it holds the home, so no other
  // can start, and it answers nothing.
  const holder = claimHome(env);
  try {
    const { streams, output } = createStreams();

    const exitCode = await within(40_000, runCli({
      argv: ['dashboard', '--port', '0', '--no-open'],
      streams,
      env: { ...env, packageResolver: () => true, dashboardAutoShutdownMs: 50 },
    }));

    assert.equal(exitCode, 1);
    assert.ok(output.stderr.includes(`(${silent.url}) did not answer`), output.stderr);
    assert.match(output.stderr, /`stratus logs`/);
    assert.doesNotMatch(output.stderr, /never published its address/);
  } finally {
    holder.release();
    await silent.close();
  }
});

test('a daemon that answers health but never opens a session is given up on with a reason', async () => {
  const base = 'http://127.0.0.1:9';
  const home = await publishedHome('stratus-dash-silent-ott-', base);
  // Health and the page answer at once; the session request hangs until
  // the caller gives up on it, the way a stuck handler would.
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === `${base}/api/v1/health`) {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url === `${base}/`) {
      return new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } });
    }
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    });
  }) as typeof globalThis.fetch;
  const { streams, output } = createStreams();

  const exitCode = await within(20_000, runCli({
    argv: ['dashboard', '--no-open'],
    streams,
    env: { homeDir: home, cwd: home, processEnv: {}, fetch },
  }));

  assert.equal(exitCode, 1);
  assert.ok(output.stderr.includes(`The gateway at ${base} did not answer within 10s`), output.stderr);
  assert.match(output.stderr, /`stratus logs`/);
});
