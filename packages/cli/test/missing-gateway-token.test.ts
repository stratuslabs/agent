import './home-guard.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { claimHome } from '@stratusagent/gateway';

import { runCli } from '../src/index.ts';

// A daemon writes ~/.stratus/gateway-token when it starts, and only then.
// If the file goes missing while it runs, every command that asks it
// fails before asking. What they say has to fit that: the daemon is
// running, so `stratus serve` would be refused, and `stratus restart`
// needs the token too. Stopping and starting it is what writes a new one.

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

const BASE = 'http://127.0.0.1:9';

/** A home whose gateway.json names a daemon, with no token file beside it. */
const homeWithoutToken = async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'stratus-no-token-'));
  await mkdir(path.join(home, '.stratus'), { recursive: true });
  await writeFile(path.join(home, '.stratus', 'gateway.json'), JSON.stringify({ url: BASE }));
  return home;
};

const envFor = (home: string, processEnv: Record<string, string> = {}) => {
  const asked: string[] = [];
  return {
    asked,
    env: {
      homeDir: home,
      cwd: home,
      processEnv,
      packageResolver: () => true,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        asked.push(`${init?.method ?? 'GET'} ${String(input)} ${new Headers(init?.headers).get('authorization') ?? ''}`);
        return new Response(JSON.stringify({ sessions: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch,
    },
  };
};

const run = async (argv: string[], env: ReturnType<typeof envFor>['env']) => {
  const { streams, output } = createStreams();
  const exitCode = await runCli({ argv, streams, env });
  return { exitCode, output };
};

test('a running daemon whose token file is gone is named as running, with the stop/start that writes a new one', async () => {
  const home = await homeWithoutToken();
  const { env, asked } = envFor(home);
  const daemon = claimHome(env);
  try {
    for (const argv of [['sessions'], ['restart']]) {
      const { exitCode, output } = await run(argv, env);
      assert.equal(exitCode, 1, argv.join(' '));
      const tokenPath = path.join(home, '.stratus', 'gateway-token');
      assert.ok(output.stderr.includes(`stratusd is running for this home, but ${tokenPath} is missing`), output.stderr);
      assert.match(output.stderr, /`stratus service stop` then `stratus service start`, or Ctrl\+C where it runs and `stratus serve`/);
      assert.match(output.stderr, /`stratus restart` needs the token too/);
      // Not the advice serve would refuse.
      assert.doesNotMatch(output.stderr, /Start the daemon with `stratus serve`/);
    }
    assert.deepEqual(asked, []);
  } finally {
    daemon.release();
  }
});

test('with no daemon holding the home, a missing token file still says to start one', async () => {
  const home = await homeWithoutToken();
  const { env, asked } = envFor(home);
  const { exitCode, output } = await run(['sessions'], env);
  assert.equal(exitCode, 1);
  assert.match(output.stderr, /does not exist, and neither --token nor STRATUS_GATEWAY_TOKEN was set\. Start the daemon with `stratus serve`/);
  assert.doesNotMatch(output.stderr, /is running for this home/);
  assert.deepEqual(asked, []);
});

test('a token given in the environment is used, whatever the home holds', async () => {
  const home = await homeWithoutToken();
  const { env, asked } = envFor(home, { STRATUS_GATEWAY_TOKEN: 'given' });
  const daemon = claimHome(env);
  try {
    const { exitCode, output } = await run(['sessions'], env);
    assert.equal(exitCode, 0, output.stderr);
    assert.equal(asked.length, 1);
    assert.match(asked[0] ?? '', /^GET http:\/\/127\.0\.0\.1:9\/api\/v1\/sessions\S* Bearer given$/);
  } finally {
    daemon.release();
  }
});

test('stratus dashboard says the same at once, instead of trying to start a second daemon', async () => {
  const home = await homeWithoutToken();
  const { env, asked } = envFor(home);
  const daemon = claimHome(env);
  try {
    const startedAt = Date.now();
    const { exitCode, output } = await run(['dashboard', '--port', '0', '--no-open'], env);
    assert.equal(exitCode, 1);
    assert.match(output.stderr, /stratusd is running for this home, but .* is missing/);
    assert.match(output.stderr, /`stratus service stop` then `stratus service start`/);
    assert.doesNotMatch(output.stdout, /starting one/);
    assert.doesNotMatch(output.stderr, /did not answer/);
    assert.deepEqual(asked, []);
    assert.ok(Date.now() - startedAt < 5_000, `took ${Date.now() - startedAt} ms`);
  } finally {
    daemon.release();
  }
});
