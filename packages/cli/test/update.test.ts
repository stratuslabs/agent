import './home-guard.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  CLI_VERSION,
  compareVersions,
  installService,
  parseCommand,
  readServiceCommand,
  readServiceStatus,
  runCli as runCliHere,
  serviceUnitPath,
  startService,
  type CliEnvironment,
  type ServiceRunner,
} from '../src/index.ts';
import { defaultUpdateContinuation } from '../src/commands/update.ts';
import { defaultInstalledVersionReader } from '../src/npm.ts';
import { stableNodePath } from '../src/service.ts';
import {
  AGENTS_FOLDER_RECORD,
  AGENTS_HOME_MARKER,
  agentMemoryFilePath,
  agentsDirPath,
  agentWorkspacePath,
  credentialsPath,
  readStateStamp,
  runStateMigrations,
  STATE_SCHEMA_VERSION,
  stateFilePath,
} from '@stratusagent/state';

const freshHome = () => mkdtemp(path.join(os.tmpdir(), 'stratus-update-'));

/**
 * `runCli`, on a machine with no web dashboard unless a test's own reader
 * says otherwise. This checkout links a stand-in for
 * `@stratusagent/dashboard` at its root, so `stratus dashboard` has a page to
 * serve; read as installed, every update here would sweep it against npm.
 */
const runCli: typeof runCliHere = (options) => runCliHere({
  ...options,
  env: {
    installedVersionReader: async (specifier) => (specifier === '@stratusagent/dashboard' ? undefined : defaultInstalledVersionReader(specifier)),
    ...options.env,
  },
});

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

// Answers as a manager whose job is loaded and running, on either platform —
// tests must not depend on which OS the suite happens to run on. A test that
// runs on the host's own manager sets systemdBooted (serviceSystemdBooted for
// the CLI), or a Linux host without systemd, like a container, has none.
const runningServiceRunner: ServiceRunner = async (command, args) => {
  if (command === 'launchctl' && args[0] === 'print') {
    return { code: 0, stdout: 'state = running', stderr: '' };
  }
  if (command === 'systemctl' && args.includes('is-active')) {
    return { code: 0, stdout: 'active', stderr: '' };
  }
  if (command === 'systemctl' && args.includes('is-enabled')) {
    return { code: 0, stdout: 'enabled', stderr: '' };
  }
  return { code: 0, stdout: '', stderr: '' };
};

// The pause between a manager's answers, skipped. After the manager says
// running, install and start keep asking for about five seconds until the
// daemon publishes gateway.json, and no daemon here ever does.
const noServiceWait = async (): Promise<void> => {};

// Stands in for the fresh process an upgrade hands the rest of the update
// to: the same command, run again with the hand-off variable set. In-process,
// so the suite spawns nothing — the fresh module cache is what the real one
// adds, and no test can observe that from inside one process.
const continueInProcess = (
  streams: ReturnType<typeof createStreams>['streams'],
  env: () => CliEnvironment,
) => (resume: 'running' | 'stopped') =>
  runCli({ argv: ['update'], streams, env: { ...env(), processEnv: { STRATUS_UPDATE_RESUME: resume } } });

test('parseCommand understands update and update --check', () => {
  assert.deepEqual(parseCommand(['update']), { command: 'update', check: false });
  assert.deepEqual(parseCommand(['update', '--check']), { command: 'update', check: true });
  assert.deepEqual(parseCommand(['update', '--help']), { command: 'help' });
  assert.throws(() => parseCommand(['update', '--force']), /Unknown option/);
  assert.deepEqual(parseCommand(['update', '--drain-timeout', '600']), { command: 'update', check: false, drainTimeoutMs: 600_000 });
  assert.deepEqual(parseCommand(['update', '--drain-timeout', '0.5', '--check']), { command: 'update', check: true, drainTimeoutMs: 500 });
  assert.throws(() => parseCommand(['update', '--drain-timeout', '-1']), /Invalid value for --drain-timeout: -1/);
  assert.throws(() => parseCommand(['update', '--drain-timeout']), /--drain-timeout/);
});

test('compareVersions orders dotted versions numerically, not lexically', () => {
  assert.ok(compareVersions('0.10.0', '0.9.9') > 0);
  assert.ok(compareVersions('1.0.0', '0.99.99') > 0);
  assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
  assert.ok(compareVersions('v1.2.4', '1.2.3') > 0);
  // Garbage from the registry compares as zero segments instead of throwing.
  assert.equal(compareVersions('nonsense', '0.0.0'), 0);
});

test('readServiceCommand round-trips what installService wrote, on both platforms', async () => {
  for (const platform of ['darwin', 'linux'] as const) {
    const home = await freshHome();
    // Paths with % and $ are the reason the unit writers escape; the parser
    // must reverse exactly that.
    const execPath = path.join(home, '100% node', '$HOME-v22', 'node');
    const scriptPath = path.join(home, 'lib', 'bin.js');
    const configPath = path.join(home, 'stratus.config.json');
    const env = { platform, homeDir: home, cwd: home, execPath, scriptPath, execArgv: [], run: runningServiceRunner, sleep: noServiceWait };
    const installed = await installService(env, { configPath });
    assert.equal(installed.ok, true, installed.messages.join('\n'));

    const command = await readServiceCommand(env);
    assert.ok(command, `no command parsed back from the ${platform} unit`);
    assert.equal(command.execPath, execPath);
    assert.equal(command.scriptPath, scriptPath);
    assert.equal(command.configPath, configPath);
    assert.equal(command.argv[0], execPath);
  }
});

test('update --check reports what it would do and exits 1 only when something is actionable', async () => {
  const home = await freshHome();
  const env = { homeDir: home, cwd: home, processEnv: {} };

  const actionable = createStreams();
  const first = await runCli({
    argv: ['update', '--check'],
    streams: actionable.streams,
    env: { ...env, serviceRunner: runningServiceRunner, serviceSleep: noServiceWait, packageVersionFetcher: async () => '99.0.0' },
  });
  assert.equal(first, 1);
  assert.match(actionable.output.stdout, /update available/);
  assert.match(actionable.output.stdout, /pending migration/);
  // --check does none of it: no stamp was written.
  await assert.rejects(() => stat(stateFilePath(env)));

  // Exclusive, because settling now means 0003 too, and 0003 belongs to a
  // caller holding the home — which `stratus update` itself is.
  await runStateMigrations(env, { exclusive: true });
  const settled = createStreams();
  const second = await runCli({
    argv: ['update', '--check'],
    streams: settled.streams,
    env: { ...env, serviceRunner: runningServiceRunner, serviceSleep: noServiceWait, packageVersionFetcher: async () => CLI_VERSION },
  });
  assert.equal(second, 0);
  assert.match(settled.output.stdout, /Nothing to do/);
});

test('update upgrades the companion packages that lag the CLI, in the same npm call', async () => {
  const home = await freshHome();
  // The CLI and its companions are separate global installs, so upgrading
  // the CLI used to leave every one of them at whatever version the day
  // setup first ran put there — a Slack adapter two releases behind the
  // daemon loading it, which nothing reported.
  const installed: Record<string, string> = {
    '@stratusagent/channel-slack': '0.10.1',
    '@stratusagent/control-api': '99.0.0',
    '@stratusagent/tool-fs': '0.9.0',
  };
  const installs: string[][] = [];
  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['update'],
    streams,
    env: {
      homeDir: home,
      cwd: home,
      processEnv: {},
      serviceRunner: runningServiceRunner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => '99.0.0',
      installedVersionReader: async (specifier) => installed[specifier],
      packageInstaller: async (packages) => {
        installs.push(packages);
        return { ok: true, message: '' };
      },
      updateContinuation: async () => 0,
    },
  });
  assert.equal(code, 0, `update failed:\n${output.stdout}\n${output.stderr}`);

  // One call: they are one release, and installing them separately leaves a
  // window where the daemon and the adapter it loads disagree about their
  // own version. The one already current is not in it.
  assert.deepEqual(installs, [[
    '@stratusagent/cli@latest',
    '@stratusagent/channel-slack@latest',
    '@stratusagent/tool-fs@latest',
  ]]);
  assert.match(output.stdout, /Upgrading @stratusagent\/channel-slack 0\.10\.1 → 99\.0\.0/);
  assert.doesNotMatch(output.stdout, /Upgrading @stratusagent\/control-api/);
});

test('update brings an installed Anthropic adapter level with the CLI', async () => {
  // A separate global install since the CLI stopped carrying it, so it is a
  // companion: left behind, it would answer for an older core than the
  // daemon's.
  const home = await freshHome();
  const installs: string[][] = [];
  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['update'],
    streams,
    env: {
      homeDir: home,
      cwd: home,
      processEnv: {},
      serviceRunner: runningServiceRunner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => '99.0.0',
      installedVersionReader: async (specifier) => (specifier === '@stratusagent/provider-anthropic' ? '0.13.6' : undefined),
      packageInstaller: async (packages) => {
        installs.push(packages);
        return { ok: true, message: '' };
      },
      updateContinuation: async () => 0,
    },
  });
  assert.equal(code, 0, `update failed:\n${output.stdout}\n${output.stderr}`);
  assert.deepEqual(installs, [['@stratusagent/cli@latest', '@stratusagent/provider-anthropic@latest']]);
  assert.match(output.stdout, /Upgrading @stratusagent\/provider-anthropic 0\.13\.6 → 99\.0\.0/);
});

test('update loads every module it will use before npm replaces them on disk', async () => {
  // A module first imported after the install is read from the new files,
  // while its own imports of a package this process already holds resolve
  // to the old copy: upgrading 0.11.6 to 0.11.7 failed every migration on
  // "does not provide an export named 'FileLockHeldError'".
  const home = await freshHome();
  const events: string[] = [];
  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['update'],
    streams,
    env: {
      homeDir: home,
      cwd: home,
      processEnv: {},
      serviceRunner: runningServiceRunner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => '99.0.0',
      installedVersionReader: async () => undefined,
      gatewayLoader: async () => {
        events.push('load gateway');
        return import('@stratusagent/gateway');
      },
      packageInstaller: async () => {
        events.push('install');
        return { ok: true, message: '' };
      },
      updateContinuation: async () => 0,
    },
  });
  assert.equal(code, 0, `update failed:\n${output.stdout}\n${output.stderr}`);
  assert.deepEqual(events, ['load gateway', 'install']);
});

test('a gateway that will not load stops the update before the daemon is stopped', async () => {
  // Loaded after the stop, a failure there sat outside the recovery that
  // restarts the service, and left a running fleet down.
  const home = await freshHome();
  await installService(
    { platform: 'linux', homeDir: home, cwd: home, execPath: path.join(home, 'node'), scriptPath: path.join(home, 'bin.js'), execArgv: [], run: runningServiceRunner, sleep: noServiceWait },
    {},
  );
  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['update'],
    streams,
    env: {
      homeDir: home,
      cwd: home,
      processEnv: {},
      servicePlatform: 'linux',
      serviceRunner: runningServiceRunner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => '99.0.0',
      installedVersionReader: async () => undefined,
      gatewayLoader: async () => {
        throw new Error('Cannot find module @stratusagent/gateway');
      },
      packageInstaller: async () => ({ ok: true, message: '' }),
    },
  });
  assert.notEqual(code, 0);
  assert.match(output.stderr, /Cannot find module/);
  assert.ok(!output.stdout.includes('Stopping stratusd'), output.stdout);
});

test('update --check reports a companion left behind by a CLI that is already current', async () => {
  const home = await freshHome();
  await runStateMigrations({ homeDir: home, cwd: home, processEnv: {} });
  const { streams, output } = createStreams();
  // The shape of the reported bug: `stratus update` said "Nothing to do"
  // while the installed Slack adapter predated the release that fixed it.
  const code = await runCli({
    argv: ['update', '--check'],
    streams,
    env: {
      homeDir: home,
      cwd: home,
      processEnv: {},
      serviceRunner: runningServiceRunner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => CLI_VERSION,
      installedVersionReader: async (specifier) =>
        specifier === '@stratusagent/channel-slack' ? '0.10.1' : undefined,
    },
  });
  // Actionable exits 1 so a cron job or script notices.
  assert.equal(code, 1, output.stdout);
  assert.match(output.stdout, /up to date/);
  assert.match(output.stdout, /1 behind/);
  assert.match(output.stdout, /@stratusagent\/channel-slack 0\.10\.1 → /);
  assert.doesNotMatch(output.stdout, /Nothing to do/);
});

test('update --check says none are behind when every companion is current', async () => {
  const home = await freshHome();
  await runStateMigrations({ homeDir: home, cwd: home, processEnv: {} }, { exclusive: true });
  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['update', '--check'],
    streams,
    env: {
      homeDir: home,
      cwd: home,
      processEnv: {},
      serviceRunner: runningServiceRunner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => CLI_VERSION,
      installedVersionReader: async (specifier) =>
        specifier === '@stratusagent/channel-slack' ? CLI_VERSION : undefined,
    },
  });
  assert.equal(code, 0, output.stdout);
  assert.match(output.stdout, /1 first-party alongside the CLI, none behind/);
  assert.match(output.stdout, /Nothing to do/);
});

test('update stops the service, upgrades, migrates, rewrites the unit with current paths, and preserves its config pin', async () => {
  const home = await freshHome();
  const configPath = path.join(home, 'pinned.config.json');
  await writeFile(configPath, '{}');
  // A unit installed by an older world: a node path that no longer exists.
  const staleNode = path.join(home, 'nvm', 'v20.0.0', 'node');
  const seeded = await installService(
    { homeDir: home, cwd: home, execPath: staleNode, scriptPath: path.join(home, 'old-bin.js'), execArgv: [], systemdBooted: true, run: runningServiceRunner, sleep: noServiceWait },
    { configPath },
  );
  assert.equal(seeded.ok, true, seeded.messages.join('\n'));

  const installs: string[][] = [];
  const { streams, output } = createStreams();
  const env = (): CliEnvironment => ({
    homeDir: home,
    cwd: home,
    processEnv: {},
    serviceSystemdBooted: true,
    serviceRunner: runningServiceRunner, serviceSleep: noServiceWait,
    packageVersionFetcher: async () => '99.0.0',
    // Nothing of ours beside the CLI, so this stays a test about the CLI
    // upgrade. Left to the real reader it would answer from the suite's
    // own node_modules, where every workspace package is installed.
    installedVersionReader: async () => undefined,
    packageInstaller: async (packages) => {
      installs.push(packages);
      return { ok: true, message: '' };
    },
    updateContinuation: continueInProcess(streams, env),
  });
  const code = await runCli({ argv: ['update'], streams, env: env() });
  assert.equal(code, 0, `update failed:\n${output.stdout}\n${output.stderr}`);
  // The second half neither stops the daemon again nor reinstalls.
  assert.equal(output.stdout.split('Stopping stratusd').length - 1, 1, output.stdout);

  // The service stops before anything migrates or upgrades — the bracket
  // that keeps a live daemon from holding the session database mid-change.
  const stopAt = output.stdout.indexOf('Stopping stratusd');
  const upgradeAt = output.stdout.indexOf('Upgrading @stratusagent/cli');
  const rewriteAt = output.stdout.indexOf('Rewriting the service unit');
  assert.ok(stopAt !== -1 && upgradeAt !== -1 && rewriteAt !== -1, output.stdout);
  assert.ok(stopAt < upgradeAt && upgradeAt < rewriteAt, 'steps ran out of order');
  assert.deepEqual(installs, [['@stratusagent/cli@latest']]);

  // The unit now names this process's interpreter, and kept its config pin.
  const rewritten = await readServiceCommand({ homeDir: home, cwd: home, run: runningServiceRunner, sleep: noServiceWait });
  assert.ok(rewritten);
  // By its stable link where Homebrew has one (see stableNodePath).
  assert.equal(rewritten.execPath, await stableNodePath(process.execPath));
  assert.equal(rewritten.configPath, configPath);
  assert.ok(!(await readFile(serviceUnitPath({ homeDir: home }), 'utf8')).includes(staleNode));

  // Migrations ran and stamped the home directory.
  assert.equal((await readStateStamp({ homeDir: home })).schemaVersion, STATE_SCHEMA_VERSION);
});

/**
 * A running service whose daemon answers the control API the way the test
 * says, and exits a few status checks after it is asked to drain and stop —
 * as one whose turns take a while to finish does. A start brings it back.
 */
const drainingDaemon = async (
  home: string,
  answer: {
    version?: string;
    /** Health never answers: the request ends only when its signal does. */
    healthHangs?: boolean;
    restart?: (body: Record<string, unknown>) => Response;
    exitsAfterChecks?: number;
    /** The manager's first stop fails on a job whose daemon already exited. */
    refusesStoppedJob?: boolean;
  },
) => {
  await mkdir(path.join(home, '.stratus'), { recursive: true });
  await writeFile(path.join(home, '.stratus', 'gateway.json'), JSON.stringify({ url: 'http://127.0.0.1:4123', pid: process.pid }));
  await writeFile(path.join(home, '.stratus', 'gateway-token'), 'tok-1\n');
  const calls: Array<{ path: string; body?: Record<string, unknown>; bounded: boolean }> = [];
  const events: string[] = [];
  let running = true;
  let checksLeft: number | undefined;
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const pathname = new URL(String(url)).pathname;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    calls.push({ path: pathname, ...(body !== undefined ? { body } : {}), bounded: init?.signal instanceof AbortSignal });
    if (pathname === '/api/v1/health' && answer.healthHangs === true) {
      // What the request's timeout would end with, without the wait: a
      // call with no signal would hang the update here for good.
      if (!(init?.signal instanceof AbortSignal)) {
        return new Promise<Response>(() => {});
      }
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }
    if (pathname === '/api/v1/health') {
      return Response.json({ ok: true, version: answer.version ?? CLI_VERSION });
    }
    if (pathname === '/api/v1/restart' && body !== undefined) {
      if (answer.restart !== undefined) {
        return answer.restart(body);
      }
      const response = Response.json({ stopping: true, ...body, inflight: 1, stop: true }, { status: 202 });
      if (body.stop === true) {
        events.push('drain asked');
        checksLeft = answer.exitsAfterChecks ?? 2;
      }
      return response;
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  const runner: ServiceRunner = async (command, args) => {
    const asksRunning = (command === 'launchctl' && args[0] === 'print') || (command === 'systemctl' && args.includes('is-active'));
    if (asksRunning) {
      if (checksLeft !== undefined && running) {
        if (checksLeft <= 0) {
          // Exited once: a later start brings it back for good.
          running = false;
          checksLeft = undefined;
          events.push('daemon exited');
        } else {
          checksLeft -= 1;
        }
      }
      return command === 'launchctl'
        ? { code: 0, stdout: running ? 'state = running' : 'state = not running', stderr: '' }
        : { code: running ? 0 : 3, stdout: running ? 'active' : 'inactive', stderr: '' };
    }
    if (command === 'systemctl' && args.includes('is-enabled')) {
      return { code: 0, stdout: 'enabled', stderr: '' };
    }
    if ((command === 'launchctl' && args[0] === 'bootout') || (command === 'systemctl' && args.includes('stop'))) {
      if (!running && answer.refusesStoppedJob === true && !events.includes('manager refused to stop an exited job')) {
        events.push('manager refused to stop an exited job');
        return { code: 3, stdout: '', stderr: 'Boot-out failed: 3: No such process' };
      }
      events.push(running ? 'stopped by the manager' : 'manager stop after exit');
      running = false;
      checksLeft = undefined;
    }
    if ((command === 'launchctl' && (args[0] === 'bootstrap' || args[0] === 'kickstart'))
      || (command === 'systemctl' && (args.includes('restart') || args.includes('start') || args.includes('enable')))) {
      running = true;
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  await installService({ homeDir: home, cwd: home, execPath: process.execPath, scriptPath: path.join(home, 'bin.js'), execArgv: [], systemdBooted: true, run: runner, sleep: noServiceWait }, {});
  // The install's own bootout is setup, not the update; and on launchd the
  // update's unit rewrite boots the job out again later, so the tests read
  // what happened up to the update's stop.
  events.length = 0;
  const env: CliEnvironment = {
    homeDir: home,
    cwd: home,
    processEnv: {},
    fetch: fetchImpl,
    serviceSystemdBooted: true,
    serviceRunner: runner,
    serviceSleep: noServiceWait,
    packageVersionFetcher: async () => CLI_VERSION,
    installedVersionReader: async () => undefined,
    packageInstaller: async () => {
      throw new Error('nothing to install: this build is current');
    },
  };
  return { env, calls, events };
};

test('update --drain-timeout asks the daemon to drain and stop, waits for it to exit, then updates', async () => {
  const home = await freshHome();
  const daemon = await drainingDaemon(home, { exitsAfterChecks: 3 });
  const { streams, output } = createStreams();
  const code = await runCli({ argv: ['update', '--drain-timeout', '600'], streams, env: daemon.env });
  assert.equal(code, 0, `update failed:\n${output.stdout}\n${output.stderr}`);

  assert.deepEqual(daemon.calls.filter((call) => call.path === '/api/v1/restart'), [
    { path: '/api/v1/restart', body: { reason: 'stratus update', drainTimeoutMs: 600_000, stop: true }, bounded: true },
  ]);
  // The daemon left on its own, inside the window, before the update's
  // own stop: that stop found nothing running to signal.
  assert.deepEqual(daemon.events.slice(0, 3), ['drain asked', 'daemon exited', 'manager stop after exit']);
  const drainingAt = output.stdout.indexOf('Draining: 1 turn(s) in flight get up to 600s to finish, then stratusd stops');
  const stoppedAt = output.stdout.indexOf('stratusd drained and stopped.');
  const stopAt = output.stdout.indexOf('Stopping stratusd for the update');
  assert.ok(drainingAt !== -1 && stoppedAt > drainingAt && stopAt > stoppedAt, output.stdout);
  assert.equal(output.stderr, '');
});

test('update --drain-timeout goes on when the manager will not stop a job whose daemon already exited', async () => {
  const home = await freshHome();
  const daemon = await drainingDaemon(home, { refusesStoppedJob: true });
  const { streams, output } = createStreams();
  const code = await runCli({ argv: ['update', '--drain-timeout', '600'], streams, env: daemon.env });
  assert.equal(code, 0, `update failed:\n${output.stdout}\n${output.stderr}`);
  assert.deepEqual(daemon.events.slice(0, 3), ['drain asked', 'daemon exited', 'manager refused to stop an exited job']);
  assert.doesNotMatch(output.stderr, /Not updating while the daemon may still be running/);
  assert.match(output.stdout, /Rewriting the service unit/);
});

test('update --drain-timeout falls back to the usual stop when the daemon outlives the drain\'s bound', async () => {
  const home = await freshHome();
  // Never exits on its own: twice the 5 s window plus the margin passes.
  const daemon = await drainingDaemon(home, { exitsAfterChecks: Number.POSITIVE_INFINITY });
  const { streams, output } = createStreams();
  const code = await runCli({ argv: ['update', '--drain-timeout', '5'], streams, env: daemon.env });
  assert.equal(code, 0, `update failed:\n${output.stdout}\n${output.stderr}`);
  assert.match(output.stderr, /stratusd was still running 25s after it was asked to drain\. Stopping it the usual way instead, which gives running turns up to 30s\./);
  assert.deepEqual(daemon.events.slice(0, 2), ['drain asked', 'stopped by the manager']);
  assert.ok(output.stdout.includes('Stopping stratusd for the update'), output.stdout);
});

test('update --drain-timeout does not ask a daemon of another version, which would take it for a restart', async () => {
  const home = await freshHome();
  const daemon = await drainingDaemon(home, { version: '0.0.1' });
  const { streams, output } = createStreams();
  const code = await runCli({ argv: ['update', '--drain-timeout', '600'], streams, env: daemon.env });
  assert.equal(code, 0, `update failed:\n${output.stdout}\n${output.stderr}`);
  assert.deepEqual(daemon.calls.filter((call) => call.path === '/api/v1/restart'), []);
  assert.match(output.stderr, new RegExp(`runs 0\\.0\\.1, not this CLI's ${CLI_VERSION.replaceAll('.', '\\.')}, so it may not know how to stop after a drain\\. Stopping it the usual way instead`));
  assert.deepEqual(daemon.events.slice(0, 1), ['stopped by the manager']);
});

test('update --drain-timeout bounds its control API calls, so a daemon that never answers gets the usual stop', async () => {
  const home = await freshHome();
  const daemon = await drainingDaemon(home, { healthHangs: true });
  const { streams, output } = createStreams();
  const code = await runCli({ argv: ['update', '--drain-timeout', '600'], streams, env: daemon.env });
  assert.equal(code, 0, `update failed:\n${output.stdout}\n${output.stderr}`);
  assert.deepEqual(daemon.calls.map((call) => [call.path, call.bounded]), [['/api/v1/health', true]]);
  // The cause once, in update's own sentence: not the address again, or
  // advice to read the logs for a stop update goes on to make itself.
  assert.match(output.stderr, /Could not ask stratusd at http:\/\/127\.0\.0\.1:4123 to drain: timed out after 10s\. Stopping it the usual way instead/);
  assert.equal(output.stderr.split('http://127.0.0.1:4123').length - 1, 1, output.stderr);
  assert.ok(!output.stderr.includes('stratus logs'), output.stderr);
  assert.deepEqual(daemon.events.slice(0, 1), ['stopped by the manager']);
});

test('update --drain-timeout stops the usual way when the daemon was already restarting or refuses', async () => {
  for (const [restart, expected] of [
    [() => Response.json({ restarting: true, reason: 'plugin enabled', drainTimeoutMs: 30_000, inflight: 0 }, { status: 202 }), /was already restarting, so it did not take the drain/],
    [() => Response.json({ error: { code: 'not_restartable', message: 'stratusd is still starting; ask for a restart again once it is serving.' } }, { status: 409 }), /did not take the drain: stratusd is still starting/],
    // A bare status ends its sentence before the next one starts.
    [() => new Response('upstream broke', { status: 500 }), /did not take the drain: HTTP 500\. Stopping it the usual way instead/],
  ] as const) {
    const home = await freshHome();
    const daemon = await drainingDaemon(home, { restart });
    const { streams, output } = createStreams();
    const code = await runCli({ argv: ['update', '--drain-timeout', '600'], streams, env: daemon.env });
    assert.equal(code, 0, `update failed:\n${output.stdout}\n${output.stderr}`);
    assert.match(output.stderr, expected);
    assert.match(output.stderr, /Stopping it the usual way instead/);
    assert.deepEqual(daemon.events.slice(0, 1), ['stopped by the manager']);
  }
});

test('an unreachable npm still migrates and repairs the unit — the offline case is the repair case', async () => {
  const home = await freshHome();
  await installService(
    { homeDir: home, cwd: home, execPath: path.join(home, 'gone-node'), scriptPath: path.join(home, 'gone.js'), execArgv: [], systemdBooted: true, run: runningServiceRunner, sleep: noServiceWait },
    {},
  );

  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['update'],
    streams,
    env: {
      homeDir: home,
      cwd: home,
      processEnv: {},
      serviceSystemdBooted: true,
      serviceRunner: runningServiceRunner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => undefined,
      // Behind this build, so the installer below is reachable at all: a
      // companion is measured against the CLI when npm cannot say what
      // latest is, and `@latest` cannot resolve without the registry
      // either — the line promising a version would be the only thing that
      // happened.
      installedVersionReader: async (specifier) =>
        specifier === '@stratusagent/channel-slack' ? '0.0.1' : undefined,
      packageInstaller: async () => {
        throw new Error('npm must not be invoked when the registry did not answer');
      },
    },
  });
  assert.equal(code, 0, output.stderr);
  assert.match(output.stdout, /npm did not answer/);
  assert.match(output.stdout, /Rewriting the service unit/);
  // Reported, so `--check` still says what an online update would fix.
  assert.match(output.stdout, /1 behind/);
  assert.doesNotMatch(output.stdout, /Upgrading @stratusagent\/channel-slack/);
  const rewritten = await readServiceCommand({ homeDir: home, cwd: home, run: runningServiceRunner, sleep: noServiceWait });
  assert.equal(rewritten?.execPath, await stableNodePath(process.execPath));
});

test('a home upgraded from 0.14.1 says once which agents lost task notes to the 14-day default', async () => {
  const home = await freshHome();
  const env = { homeDir: home };
  // What 0.14.1 leaves behind: every migration it knew, and an agent with a
  // task note written a month ago, which this build no longer reads as
  // current.
  await mkdir(path.dirname(stateFilePath(env)), { recursive: true });
  await writeFile(stateFilePath(env), JSON.stringify({
    schemaVersion: 4,
    applied: ['0001-owner-only-state-files', '0002-provenance-labels', '0003-per-agent-state-layout', '0004-per-agent-workspaces'],
  }));
  const memoryFile = agentMemoryFilePath(env, 'ava');
  await mkdir(path.dirname(memoryFile), { recursive: true, mode: 0o700 });
  await writeFile(memoryFile, `${JSON.stringify({
    id: 'ava:memory:old',
    agentId: 'ava',
    content: 'PR 12 is waiting on review',
    kind: 'episodic',
    createdAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
  })}\n`);

  const first = createStreams();
  assert.equal(await runCli({ argv: ['agents'], streams: first.streams, env: { homeDir: home, cwd: home, processEnv: {} } }), 0);
  assert.match(
    first.output.stderr,
    /state migration 0006-task-notes-expiry-notice: task notes over 14 days old no longer read as current: ava 1\. Nothing was deleted/,
  );

  const second = createStreams();
  assert.equal(await runCli({ argv: ['agents'], streams: second.streams, env: { homeDir: home, cwd: home, processEnv: {} } }), 0);
  assert.doesNotMatch(second.output.stderr, /task notes/);
});

test('every command migrates on first use of a newer build, and serve refuses newer state', async () => {
  const home = await freshHome();
  const loose = credentialsPath({ homeDir: home });
  await mkdir(path.dirname(loose), { recursive: true });
  await writeFile(loose, '{}');
  await chmod(loose, 0o644);

  const agents = createStreams();
  const listed = await runCli({
    argv: ['agents'],
    streams: agents.streams,
    env: { homeDir: home, cwd: home, processEnv: {} },
  });
  assert.equal(listed, 0);
  assert.match(agents.output.stderr, /state migration 0001-owner-only-state-files/);
  assert.equal((await stat(loose)).mode & 0o777, 0o600);
  // Still 0: 0003 waits for a caller holding the home, and a run that
  // defers proposes no version — it records what it ran so an unwritable
  // stamp is still found, and leaves the version to the run that finishes.
  assert.equal((await readStateStamp({ homeDir: home })).schemaVersion, 0);

  // State written by a newer build: read-only commands warn and continue…
  await writeFile(stateFilePath({ homeDir: home }), JSON.stringify({ schemaVersion: STATE_SCHEMA_VERSION + 1, applied: [] }));
  const warned = createStreams();
  assert.equal(await runCli({
    argv: ['agents'],
    streams: warned.streams,
    env: { homeDir: home, cwd: home, processEnv: {} },
  }), 0);
  assert.match(warned.output.stderr, /newer Stratus build/);

  // …while anything that writes under ~/.stratus refuses outright rather
  // than guessing at a format it was not written for — the daemon, and
  // equally a downgraded CLI's setup/chat/run.
  for (const argv of [
    ['serve'], ['run', 'hello'], ['chat'], ['setup'],
    // A sign-in lives in credentials.json, which the newer format owns too.
    ['signin', 'set', 'anthropic', '--agent', 'remy'],
    ['signin', 'remove', 'anthropic', '--agent', 'remy'],
  ]) {
    const refused = createStreams();
    assert.equal(await runCli({
      argv,
      streams: refused.streams,
      env: { homeDir: home, cwd: home, processEnv: {} },
    }), 1, `stratus ${argv[0]} must refuse newer state`);
    assert.match(refused.output.stderr, /newer Stratus build/);
    assert.match(refused.output.stderr, /Refusing `stratus/);
  }
});

test('readServiceCommand does not mistake a node option operand for the entrypoint', async () => {
  const home = await freshHome();
  const scriptPath = path.join(home, 'lib', 'bin.js');
  const env = {
    platform: 'linux' as const,
    homeDir: home,
    cwd: home,
    execPath: path.join(home, 'node'),
    scriptPath,
    // A node option whose value is its own argv element — exactly the
    // shape execArgv copies into the unit verbatim.
    execArgv: ['--require', path.join(home, 'preload.cjs')],
    run: runningServiceRunner, sleep: noServiceWait,
  };
  await installService(env, {});
  const command = await readServiceCommand(env);
  assert.equal(command?.scriptPath, scriptPath);
});

test('update refuses to rewrite the unit when the login setting cannot be determined', async () => {
  const home = await freshHome();
  // is-enabled answers garbage — a broken user bus, a timeout — so
  // readServiceStatus reports runAtLogin undefined on systemd.
  const undecidedRunner: ServiceRunner = async (command, args) => {
    if (command === 'systemctl' && args.includes('is-active')) {
      return { code: 0, stdout: 'active', stderr: '' };
    }
    if (command === 'systemctl' && args.includes('is-enabled')) {
      return { code: 124, stdout: '', stderr: 'did not respond' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  await installService(
    { platform: 'linux', homeDir: home, cwd: home, execPath: path.join(home, 'node'), scriptPath: path.join(home, 'bin.js'), execArgv: [], run: undecidedRunner, sleep: noServiceWait },
    {},
  );

  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['update'],
    streams,
    env: {
      homeDir: home,
      cwd: home,
      processEnv: {},
      servicePlatform: 'linux',
      serviceRunner: undecidedRunner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => CLI_VERSION,
    },
  });
  assert.equal(code, 1);
  assert.match(output.stderr, /starts at login could not be determined/);
  // Refused before anything had a side effect: the daemon was not stopped.
  assert.ok(!output.stdout.includes('Stopping stratusd'), output.stdout);
});

test('update refuses before stopping anything when the unit\'s trusted config will not load', async () => {
  // The restart would bring up a daemon that exits 78, and systemd reports
  // a simple unit started once it forks, so the update used to say the
  // daemon was running while the unit had already failed. The config read
  // is the one the unit pins, not this shell's.
  const home = await freshHome();
  const pinned = path.join(home, 'pinned.json');
  await writeFile(pinned, '{ not json');
  const calls: string[] = [];
  const runner: ServiceRunner = async (command, args) => {
    calls.push([command, ...args].join(' '));
    return runningServiceRunner(command, args);
  };
  await installService(
    { platform: 'linux', homeDir: home, cwd: home, execPath: path.join(home, 'node'), scriptPath: path.join(home, 'bin.js'), execArgv: [], run: runner, sleep: noServiceWait },
    { configPath: pinned },
  );
  calls.length = 0;

  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['update'],
    streams,
    env: {
      homeDir: home,
      cwd: home,
      processEnv: {},
      servicePlatform: 'linux',
      serviceRunner: runner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => CLI_VERSION,
    },
  });
  assert.equal(code, 1);
  assert.match(output.stderr, /^Not updating: .*pinned\.json can't be used \([^\n]+\)\.$/m);
  assert.equal(output.stderr.split(pinned).length - 1, 1, output.stderr);
  assert.ok(!calls.some((call) => / stop /.test(` ${call} `)), calls.join('\n'));
  assert.ok(!output.stdout.includes('Stopping stratusd'), output.stdout);
});

test('service start refuses a unit whose trusted config will not load', async () => {
  const home = await freshHome();
  const pinned = path.join(home, 'pinned.json');
  await writeFile(pinned, '{ not json');
  const calls: string[] = [];
  const runner: ServiceRunner = async (command, args) => {
    calls.push([command, ...args].join(' '));
    return runningServiceRunner(command, args);
  };
  await installService(
    { platform: 'linux', homeDir: home, cwd: home, execPath: path.join(home, 'node'), scriptPath: path.join(home, 'bin.js'), execArgv: [], run: runner, sleep: noServiceWait },
    { configPath: pinned },
  );
  calls.length = 0;

  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['service', 'start'],
    streams,
    env: { homeDir: home, cwd: home, processEnv: {}, servicePlatform: 'linux', serviceRunner: runner, serviceSleep: noServiceWait },
  });
  assert.equal(code, 1);
  assert.match(output.stderr, /^Not starting: .*pinned\.json can't be used \([^\n]+\)\.$/m);
  assert.equal(output.stderr.split(pinned).length - 1, 1, output.stderr);
  assert.ok(!calls.some((call) => /\bstart\b/.test(call)), calls.join('\n'));
});

test('update fails loudly when it cannot restore a deliberately stopped daemon', async () => {
  const home = await freshHome();
  // Stopped until something starts it: install and start ask afterwards
  // whether the daemon is running.
  let active = false;
  const stoppedRunner: ServiceRunner = async (command, args) => {
    if (command === 'systemctl' && args.includes('is-active')) {
      return { code: 0, stdout: active ? 'active' : 'inactive', stderr: '' };
    }
    if (command === 'systemctl' && (args.includes('restart') || args.includes('start') || args.includes('--now'))) {
      active = true;
    }
    if (command === 'systemctl' && args.includes('is-enabled')) {
      return { code: 0, stdout: 'enabled', stderr: '' };
    }
    if (command === 'systemctl' && args.includes('stop')) {
      return { code: 1, stdout: '', stderr: 'stop refused' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  await installService(
    { platform: 'linux', homeDir: home, cwd: home, execPath: path.join(home, 'node'), scriptPath: path.join(home, 'bin.js'), execArgv: [], run: stoppedRunner, sleep: noServiceWait },
    {},
  );
  // Deliberately stopped before the update.
  active = false;

  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['update'],
    streams,
    env: {
      homeDir: home,
      cwd: home,
      processEnv: {},
      servicePlatform: 'linux',
      serviceRunner: stoppedRunner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => CLI_VERSION,
    },
  });
  // The unit was rewritten and the daemon started, but the prior stopped
  // state was not restored — a script must see that as a failure.
  assert.equal(code, 1);
  assert.match(output.stderr, /now RUNNING/);
});

test('an update that leaves the daemon down on its rewritten unit exits 1', async () => {
  // The rewrite reinstalls and starts the unit. A daemon that was running
  // before and is not running after is a failed update, whatever the
  // manager accepted.
  const home = await freshHome();
  let rewritten = false;
  const runner: ServiceRunner = async (command, args) => {
    if (command === 'systemctl' && args.includes('is-active')) {
      return { code: rewritten ? 3 : 0, stdout: rewritten ? 'failed' : 'active', stderr: '' };
    }
    if (command === 'systemctl' && args.includes('is-enabled')) {
      return { code: 0, stdout: 'enabled', stderr: '' };
    }
    if (command === 'systemctl' && args.includes('enable')) {
      rewritten = true;
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  await installService(
    { platform: 'linux', homeDir: home, cwd: home, execPath: path.join(home, 'node'), scriptPath: path.join(home, 'bin.js'), execArgv: [], run: runningServiceRunner, sleep: noServiceWait },
    {},
  );

  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['update'],
    streams,
    env: {
      homeDir: home,
      cwd: home,
      processEnv: {},
      servicePlatform: 'linux',
      serviceRunner: runner,
      serviceSleep: async () => {},
      packageVersionFetcher: async () => CLI_VERSION,
    },
  });
  assert.ok(rewritten, 'the unit was rewritten');
  assert.equal(code, 1, `${output.stdout}\n${output.stderr}`);
  assert.match(output.stderr, /is not running/);
  assert.match(output.stderr, /systemd reports the unit failed/);
});

test('update and --check treat state from a newer build as a refusal, before any side effect', async () => {
  const home = await freshHome();
  // Made here rather than as a side effect of `runStateMigrations`: a run
  // that defers the exclusive half writes no stamp at all now, so it no
  // longer creates `~/.stratus` on the way past.
  await mkdir(path.dirname(stateFilePath({ homeDir: home })), { recursive: true });
  await writeFile(stateFilePath({ homeDir: home }), JSON.stringify({
    schemaVersion: STATE_SCHEMA_VERSION + 1,
    // Every known migration already applied — the case where pending-only
    // logic would report "Nothing to do".
    applied: ['0001-owner-only-state-files'],
  }));
  const env = {
    homeDir: home,
    cwd: home,
    processEnv: {},
    serviceRunner: runningServiceRunner, serviceSleep: noServiceWait,
    packageVersionFetcher: async () => CLI_VERSION,
  };

  const check = createStreams();
  assert.equal(await runCli({ argv: ['update', '--check'], streams: check.streams, env }), 1);
  assert.match(check.output.stdout, /NEWER build/);
  assert.doesNotMatch(check.output.stdout, /Nothing to do/);

  const full = createStreams();
  const code = await runCli({ argv: ['update'], streams: full.streams, env });
  assert.equal(code, 1);
  assert.match(full.output.stderr, /newer Stratus build/);
  assert.ok(!full.output.stdout.includes('Stopping stratusd'), 'refusal must come before the service stop');
});

test('the unit rewrite preserves the working directory the daemon was installed with', async () => {
  const home = await freshHome();
  const projectDir = path.join(home, 'projects', 'fleet');
  await mkdir(projectDir, { recursive: true });
  // Installed from a project directory — relative paths in the pinned
  // config resolve against it.
  await installService(
    { platform: 'linux', homeDir: home, cwd: projectDir, execPath: path.join(home, 'node'), scriptPath: path.join(home, 'bin.js'), execArgv: [], run: runningServiceRunner, sleep: noServiceWait },
    {},
  );
  const before = await readServiceCommand({ platform: 'linux', homeDir: home });
  assert.equal(before?.workingDirectory, projectDir);

  const elsewhere = path.join(home, 'somewhere-else');
  await mkdir(elsewhere, { recursive: true });
  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['update'],
    streams,
    env: {
      homeDir: home,
      cwd: elsewhere, // the update runs from a different directory
      processEnv: {},
      servicePlatform: 'linux',
      serviceRunner: runningServiceRunner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => CLI_VERSION,
    },
  });
  assert.equal(code, 0, output.stderr);
  const after = await readServiceCommand({ platform: 'linux', homeDir: home });
  assert.equal(after?.workingDirectory, projectDir, 'the rewrite must not substitute its own cwd');
});

test('a migration failure after the service stop restarts the daemon on its previous unit', async () => {
  const home = await freshHome();
  const starts: string[][] = [];
  const runner: ServiceRunner = async (command, args) => {
    if (command === 'systemctl' && args.includes('is-active')) {
      return { code: 0, stdout: 'active', stderr: '' };
    }
    if (command === 'systemctl' && args.includes('is-enabled')) {
      return { code: 0, stdout: 'enabled', stderr: '' };
    }
    if (command === 'systemctl' && args.includes('restart')) {
      starts.push([command, ...args]);
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  await installService(
    { platform: 'linux', homeDir: home, cwd: home, execPath: path.join(home, 'node'), scriptPath: path.join(home, 'bin.js'), execArgv: [], run: runner, sleep: noServiceWait },
    {},
  );
  // Make the migration itself throw after the stop: a self-referential
  // symlink makes the owner-only migration's stat fail with ELOOP — works
  // whoever runs the test, root included, where permission bits would not.
  await mkdir(path.dirname(credentialsPath({ homeDir: home })), { recursive: true });
  await symlink(credentialsPath({ homeDir: home }), credentialsPath({ homeDir: home }));

  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['update'],
    streams,
    env: {
      homeDir: home,
      cwd: home,
      processEnv: {},
      servicePlatform: 'linux',
      serviceRunner: runner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => CLI_VERSION,
    },
  });
  assert.equal(code, 1);
  assert.match(output.stderr, /State migration failed/);
  assert.match(output.stderr, /restarted on its previous unit/);
  assert.ok(starts.length > 0, 'the daemon must be restarted after the failed migration');
  assert.ok(!output.stdout.includes('Rewriting the service unit'), 'the rewrite must not run on unmigrated state');
});

test('a home claim that fails after the service stop still restarts the daemon', async () => {
  const home = await freshHome();
  const starts: string[][] = [];
  const runner: ServiceRunner = async (command, args) => {
    if (command === 'systemctl' && args.includes('is-active')) {
      return { code: 0, stdout: 'active', stderr: '' };
    }
    if (command === 'systemctl' && args.includes('is-enabled')) {
      return { code: 0, stdout: 'enabled', stderr: '' };
    }
    if (command === 'systemctl' && args.includes('restart')) {
      starts.push([command, ...args]);
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  await installService(
    { platform: 'linux', homeDir: home, cwd: home, execPath: path.join(home, 'node'), scriptPath: path.join(home, 'bin.js'), execArgv: [], run: runner, sleep: noServiceWait },
    {},
  );
  // Establishing exclusivity can fail on its own, and by then this command
  // has already stopped the managed service. A directory where the lock
  // file goes makes the open fail with EISDIR — not a held lock, so it is
  // thrown rather than reported as "somebody else is serving" — and works
  // whoever runs the test, root included.
  await mkdir(path.join(home, '.stratus', 'stratusd.lock'), { recursive: true });

  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['update'],
    streams,
    env: {
      homeDir: home,
      cwd: home,
      processEnv: {},
      servicePlatform: 'linux',
      serviceRunner: runner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => CLI_VERSION,
    },
  });

  assert.equal(code, 1);
  // Down after an update that failed before it migrated anything is the
  // outcome this recovery path exists to prevent.
  assert.ok(starts.length > 0, 'the daemon must be restarted after the failed claim');
  assert.match(output.stderr, /restarted on its previous unit/);
  assert.ok(!output.stdout.includes('Rewriting the service unit'), 'the rewrite must not run on unmigrated state');
});

test('update refuses when the manager cannot say whether the daemon is running', async () => {
  const home = await freshHome();
  // is-active answers garbage — previously collapsed to "not running",
  // which read a transient failure as a deliberate stop.
  const undecidedRunner: ServiceRunner = async (command, args) => {
    if (command === 'systemctl' && args.includes('is-active')) {
      return { code: 124, stdout: '', stderr: 'did not respond' };
    }
    if (command === 'systemctl' && args.includes('is-enabled')) {
      return { code: 0, stdout: 'enabled', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  await installService(
    { platform: 'linux', homeDir: home, cwd: home, execPath: path.join(home, 'node'), scriptPath: path.join(home, 'bin.js'), execArgv: [], run: undecidedRunner, sleep: noServiceWait },
    {},
  );

  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['update'],
    streams,
    env: {
      homeDir: home,
      cwd: home,
      processEnv: {},
      servicePlatform: 'linux',
      serviceRunner: undecidedRunner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => CLI_VERSION,
    },
  });
  assert.equal(code, 1);
  assert.match(output.stderr, /is running could not be determined/);
  assert.ok(!output.stdout.includes('Rewriting the service unit'), output.stdout);
});

test('a reloading systemd unit is running; a transitional one is unknown, not stopped', async () => {
  const home = await freshHome();
  await installService({ platform: 'linux', homeDir: home, cwd: home, execPath: path.join(home, 'node'), scriptPath: path.join(home, 'bin.js'), execArgv: [], run: runningServiceRunner, sleep: noServiceWait }, {});
  const statusWith = (state: string) => readServiceStatus({
    platform: 'linux',
    homeDir: home,
    run: async (command, args) => (command === 'systemctl' && args.includes('is-active')
      ? { code: 0, stdout: `${state}\n`, stderr: '' }
      : { code: 0, stdout: 'enabled', stderr: '' }),
  });
  assert.equal((await statusWith('reloading'))?.running, true);
  assert.equal((await statusWith('activating'))?.running, undefined);
  assert.equal((await statusWith('inactive'))?.running, false);
});

test('a failed unit rewrite restores the previous unit and restarts the daemon', async () => {
  const home = await freshHome();
  const staleNode = path.join(home, 'nvm', 'v20.0.0', 'node');
  let restarts = 0;
  let reloads = 0;
  const runner: ServiceRunner = async (command, args) => {
    if (command === 'systemctl' && args.includes('is-active')) {
      return { code: 0, stdout: 'active', stderr: '' };
    }
    if (command === 'systemctl' && args.includes('is-enabled')) {
      return { code: 0, stdout: 'enabled', stderr: '' };
    }
    if (command === 'systemctl' && args.includes('daemon-reload')) {
      // The rewrite's reload fails; the rollback's succeeds — the double
      // failure has its own test below.
      reloads += 1;
      return reloads === 1
        ? { code: 1, stdout: '', stderr: 'daemon-reload refused' }
        : { code: 0, stdout: '', stderr: '' };
    }
    if (command === 'systemctl' && args.includes('restart')) {
      restarts += 1;
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  // Seeded with a working runner so the install itself succeeds.
  await installService(
    { platform: 'linux', homeDir: home, cwd: home, execPath: staleNode, scriptPath: path.join(home, 'bin.js'), execArgv: [], run: runningServiceRunner, sleep: noServiceWait },
    {},
  );

  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['update'],
    streams,
    env: {
      homeDir: home,
      cwd: home,
      processEnv: {},
      servicePlatform: 'linux',
      serviceRunner: runner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => CLI_VERSION,
    },
  });
  assert.equal(code, 1);
  assert.match(output.stderr, /restarted on its previous unit/);
  assert.ok(restarts > 0, 'the daemon must be started again after the failed rewrite');
  // The previous unit definition — stale node path and all — is back.
  const restored = await readFile(serviceUnitPath({ platform: 'linux', homeDir: home }), 'utf8');
  assert.ok(restored.includes(staleNode), 'the old unit definition must be restored');
});

test('update --check flags an entrypoint that exists but is not the one this shell runs', async () => {
  const home = await freshHome();
  await runStateMigrations({ homeDir: home });
  // The old CLI file still exists — a versioned package directory kept
  // alive after an upgrade — so an existence check alone sees nothing.
  const oldEntrypoint = path.join(home, 'old-versions', 'bin.js');
  await mkdir(path.dirname(oldEntrypoint), { recursive: true });
  await writeFile(oldEntrypoint, '// old build');
  await installService(
    { homeDir: home, cwd: home, execPath: process.execPath, scriptPath: oldEntrypoint, execArgv: [], systemdBooted: true, run: runningServiceRunner, sleep: noServiceWait },
    {},
  );

  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['update', '--check'],
    streams,
    env: {
      homeDir: home,
      cwd: home,
      processEnv: {},
      serviceSystemdBooted: true,
      serviceRunner: runningServiceRunner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => CLI_VERSION,
    },
  });
  assert.equal(code, 1, output.stdout);
  assert.match(output.stdout, /unit runs entrypoint/);
  assert.doesNotMatch(output.stdout, /Nothing to do/);
});

test('a start whose daemon-reload fails is a failed start, not a footnote', async () => {
  // If the manager cannot reload, "restart" runs whatever definition it
  // already had loaded — reporting success would claim the file on disk
  // was started when it may not have been (the rollback path relies on
  // this being honest).
  const result = await startService({
    platform: 'linux',
    homeDir: await freshHome(),
    run: async (command, args) => (command === 'systemctl' && args.includes('daemon-reload')
      ? { code: 1, stdout: '', stderr: 'no bus' }
      : { code: 0, stdout: '', stderr: '' }),
  });
  assert.equal(result.ok, false);
  assert.match(result.messages.join('\n'), /daemon-reload failed/);
});

test('starting a systemd service reloads the manager first, so the unit on disk is the one that runs', async () => {
  const home = await freshHome();
  const calls: string[] = [];
  const runner: ServiceRunner = async (command, args) => {
    calls.push(`${command} ${args.join(' ')}`);
    return { code: 0, stdout: '', stderr: '' };
  };
  const result = await startService({ platform: 'linux', homeDir: home, run: runner, sleep: noServiceWait });
  assert.equal(result.ok, true);
  const reloadAt = calls.findIndex((call) => call.includes('daemon-reload'));
  const restartAt = calls.findIndex((call) => call.includes('restart'));
  assert.ok(reloadAt !== -1 && restartAt !== -1, calls.join('\n'));
  assert.ok(reloadAt < restartAt, 'daemon-reload must precede the restart — restart alone runs the previously loaded definition');
});

test('doctor names a unit whose interpreter no longer exists', async () => {
  const home = await freshHome();
  await installService(
    { homeDir: home, cwd: home, execPath: path.join(home, 'nvm', 'v20.0.0', 'node'), scriptPath: path.join(home, 'bin.js'), execArgv: [], systemdBooted: true, run: runningServiceRunner, sleep: noServiceWait },
    {},
  );

  const { streams, output } = createStreams();
  await runCli({
    argv: ['doctor', '--format', 'json'],
    streams,
    env: { homeDir: home, cwd: home, processEnv: {}, serviceSystemdBooted: true, serviceRunner: runningServiceRunner, serviceSleep: noServiceWait },
  });
  const report = JSON.parse(output.stdout) as { problems: string[] };
  assert.ok(
    report.problems.some((problem) => problem.includes('interpreter that no longer exists')),
    `expected a stale-interpreter problem, got: ${JSON.stringify(report.problems)}`,
  );
});

// A Homebrew-shaped node install: the binary really lives in a versioned
// keg (Cellar/node/<version>), and brew repoints opt/node at each upgrade.
// process.execPath is already resolved through the symlinks, so it is the
// keg path a shell's `node` reports.
const homebrewNode = async (home: string, versions: string[], linked: string | undefined) => {
  const prefix = path.join(home, 'brew');
  const kegNode = (version: string) => path.join(prefix, 'Cellar', 'node', version, 'bin', 'node');
  for (const version of versions) {
    await mkdir(path.dirname(kegNode(version)), { recursive: true });
    await writeFile(kegNode(version), '#!/bin/sh\n');
    await chmod(kegNode(version), 0o755);
  }
  const link = path.join(prefix, 'opt', 'node');
  const linkTo = async (version: string) => {
    await mkdir(path.dirname(link), { recursive: true });
    await rm(link, { force: true });
    await symlink(path.join('..', 'Cellar', 'node', version), link);
  };
  if (linked !== undefined) {
    await linkTo(linked);
  }
  return { kegNode, stableNode: path.join(link, 'bin', 'node'), stableBin: path.join(link, 'bin'), linkTo };
};

test('service install names Homebrew\'s stable node link, not the versioned keg a brew upgrade deletes', async () => {
  const home = await freshHome();
  const brew = await homebrewNode(home, ['26.1.0'], '26.1.0');
  const installed = await installService(
    { homeDir: home, cwd: home, execPath: brew.kegNode('26.1.0'), scriptPath: path.join(home, 'bin.js'), execArgv: [], path: '/usr/bin:/bin', systemdBooted: true, run: runningServiceRunner, sleep: noServiceWait },
    {},
  );
  assert.equal(installed.ok, true, installed.messages.join('\n'));

  const unit = await readServiceCommand({ homeDir: home, cwd: home, systemdBooted: true, run: runningServiceRunner, sleep: noServiceWait });
  assert.equal(unit?.execPath, brew.stableNode);
  // The daemon's PATH leads with the same stable directory, so an agent's
  // `node` or `npx` does not vanish with the keg either.
  const contents = await readFile(serviceUnitPath({ homeDir: home, systemdBooted: true }), 'utf8');
  assert.ok(contents.includes(`${brew.stableBin}${path.delimiter}/usr/bin`), contents);
  assert.ok(!contents.includes('Cellar'), contents);
});

test('service install keeps a keg path that Homebrew does not link as the formula\'s node', async () => {
  const home = await freshHome();
  // This shell runs 25.0.0 from its keg while opt/node points at 26.1.0:
  // the link would name a different interpreter than the one installing.
  const brew = await homebrewNode(home, ['25.0.0', '26.1.0'], '26.1.0');
  await installService(
    { homeDir: home, cwd: home, execPath: brew.kegNode('25.0.0'), scriptPath: path.join(home, 'bin.js'), execArgv: [], systemdBooted: true, run: runningServiceRunner, sleep: noServiceWait },
    {},
  );
  const unit = await readServiceCommand({ homeDir: home, cwd: home, systemdBooted: true, run: runningServiceRunner, sleep: noServiceWait });
  assert.equal(unit?.execPath, brew.kegNode('25.0.0'));
});

const doctorProblems = async (home: string): Promise<string[]> => {
  const { streams, output } = createStreams();
  await runCli({
    argv: ['doctor', '--format', 'json'],
    streams,
    env: { homeDir: home, cwd: home, processEnv: {}, serviceSystemdBooted: true, serviceRunner: runningServiceRunner, serviceSleep: noServiceWait },
  });
  return (JSON.parse(output.stdout) as { problems: string[] }).problems;
};

test('doctor names a unit pinned to a versioned Homebrew node before an upgrade deletes it', async () => {
  const home = await freshHome();
  // A unit written before install named the stable link: the keg path.
  const brew = await homebrewNode(home, ['26.1.0'], undefined);
  await installService(
    { homeDir: home, cwd: home, execPath: brew.kegNode('26.1.0'), scriptPath: path.join(home, 'bin.js'), execArgv: [], systemdBooted: true, run: runningServiceRunner, sleep: noServiceWait },
    {},
  );
  assert.equal((await readServiceCommand({ homeDir: home, cwd: home, systemdBooted: true, run: runningServiceRunner, sleep: noServiceWait }))?.execPath, brew.kegNode('26.1.0'));
  await brew.linkTo('26.1.0');

  const problems = await doctorProblems(home);
  const pinned = problems.filter((problem) => problem.includes(brew.kegNode('26.1.0')));
  assert.equal(pinned.length, 1, JSON.stringify(problems));
  assert.match(pinned[0] ?? '', /versioned Homebrew path/);
  assert.ok(pinned[0]?.includes(brew.stableNode), pinned[0]);
  assert.ok(!problems.some((problem) => problem.includes('interpreter that no longer exists')), JSON.stringify(problems));
});

test('doctor names a unit still running a Homebrew node that an upgrade has unlinked', async () => {
  const home = await freshHome();
  const brew = await homebrewNode(home, ['26.1.0'], undefined);
  await installService(
    { homeDir: home, cwd: home, execPath: brew.kegNode('26.1.0'), scriptPath: path.join(home, 'bin.js'), execArgv: [], systemdBooted: true, run: runningServiceRunner, sleep: noServiceWait },
    {},
  );
  // `brew upgrade` installed 26.2.0 and moved the link; cleanup has not run.
  await homebrewNode(home, ['26.2.0'], '26.2.0');

  const problems = await doctorProblems(home);
  const pinned = problems.filter((problem) => problem.includes(brew.kegNode('26.1.0')));
  assert.equal(pinned.length, 1, JSON.stringify(problems));
  assert.match(pinned[0] ?? '', /no longer linked/);
});

test('doctor says nothing about a unit that names Homebrew\'s stable node link', async () => {
  const home = await freshHome();
  const brew = await homebrewNode(home, ['26.1.0'], '26.1.0');
  await installService(
    { homeDir: home, cwd: home, execPath: brew.kegNode('26.1.0'), scriptPath: path.join(home, 'bin.js'), execArgv: [], systemdBooted: true, run: runningServiceRunner, sleep: noServiceWait },
    {},
  );
  const problems = await doctorProblems(home);
  assert.ok(!problems.some((problem) => problem.includes('Homebrew') || problem.includes('interpreter')), JSON.stringify(problems));
});

test('update --check does not call a unit written by this shell\'s node a mismatch', async () => {
  // Discriminating only where the suite itself runs on a Homebrew node:
  // there, process.execPath is the keg path and install names the opt link,
  // so comparing the two raw would flag every fresh install.
  const home = await freshHome();
  await runStateMigrations({ homeDir: home });
  const entrypoint = process.argv[1];
  assert.ok(entrypoint !== undefined);
  await installService(
    { homeDir: home, cwd: home, scriptPath: entrypoint, execArgv: [], systemdBooted: true, run: runningServiceRunner, sleep: noServiceWait },
    {},
  );
  const { streams, output } = createStreams();
  await runCli({
    argv: ['update', '--check'],
    streams,
    env: {
      homeDir: home,
      cwd: home,
      processEnv: {},
      serviceSystemdBooted: true,
      serviceRunner: runningServiceRunner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => CLI_VERSION,
    },
  });
  assert.doesNotMatch(output.stdout, /this shell runs/);
});

test('a registry answer older than this build does not become the target its companions are held to', async () => {
  const home = await freshHome();
  await runStateMigrations({ homeDir: home, cwd: home, processEnv: {} });
  const installs: string[][] = [];
  const { streams, output } = createStreams();
  // npm answering with something older than the running CLI is a dist-tag
  // rollback, a stale mirror, or a CLI installed by explicit version. The
  // companion must still be held to the build that loads it — aimed at the
  // registry's answer instead, one matching that answer reads as current
  // while the process running it is newer.
  const code = await runCli({
    argv: ['update'],
    streams,
    env: {
      homeDir: home,
      cwd: home,
      processEnv: {},
      serviceRunner: runningServiceRunner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => '0.0.1',
      installedVersionReader: async (specifier) =>
        specifier === '@stratusagent/channel-slack' ? '0.0.1' : undefined,
      packageInstaller: async (packages) => {
        installs.push(packages);
        return { ok: true, message: '' };
      },
    },
  });
  assert.equal(code, 0, `${output.stdout}\n${output.stderr}`);
  // The exact version, not `@latest` — which would install the older thing
  // the target just refused to be.
  assert.deepEqual(installs, [[`@stratusagent/channel-slack@${CLI_VERSION}`]]);
  // And the CLI itself is never downgraded to meet it.
  assert.doesNotMatch(output.stdout, /Upgrading @stratusagent\/cli/);
});

test('compareVersions gives a prerelease SemVer precedence, so the stable release supersedes it', () => {
  // Split on dots alone, `0.11.2-beta.1` parses as a fourth numeric segment
  // and reads as NEWER than the `0.11.2` that supersedes it — which left a
  // prerelease companion behind and stopped a prerelease CLI from ever
  // seeing the stable release as an upgrade.
  assert.ok(compareVersions('0.11.2', '0.11.2-beta.1') > 0);
  assert.ok(compareVersions('0.11.2-beta.1', '0.11.2') < 0);
  // Two prereleases compare identifier by identifier, and one that runs out
  // first is the lower.
  assert.ok(compareVersions('0.11.2-beta.2', '0.11.2-beta.1') > 0);
  assert.ok(compareVersions('1.0.0-beta', '1.0.0-beta.1') < 0);
  assert.ok(compareVersions('1.0.0-alpha', '1.0.0-beta') < 0);
  // Numeric identifiers rank below alphanumeric ones.
  assert.ok(compareVersions('1.0.0-1', '1.0.0-alpha') < 0);
  // A newer release still wins outright, prerelease or not.
  assert.ok(compareVersions('0.12.0-beta.1', '0.11.2') > 0);
  // Build metadata never affects precedence.
  assert.equal(compareVersions('1.0.0+build.5', '1.0.0'), 0);
});

test('a prerelease companion is upgraded to the stable release that supersedes it', async () => {
  const home = await freshHome();
  await runStateMigrations({ homeDir: home, cwd: home, processEnv: {} });
  const installs: string[][] = [];
  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['update'],
    streams,
    env: {
      homeDir: home,
      cwd: home,
      processEnv: {},
      serviceRunner: runningServiceRunner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => CLI_VERSION,
      installedVersionReader: async (specifier) =>
        specifier === '@stratusagent/channel-slack' ? `${CLI_VERSION}-beta.1` : undefined,
      packageInstaller: async (packages) => {
        installs.push(packages);
        return { ok: true, message: '' };
      },
    },
  });
  assert.equal(code, 0, `${output.stdout}\n${output.stderr}`);
  assert.deepEqual(installs, [['@stratusagent/channel-slack@latest']]);
});

test('update leaves the per-agent move pending when something still holds the home', async () => {
  const home = await freshHome();
  const env = {
    homeDir: home,
    cwd: home,
    processEnv: {},
    serviceRunner: runningServiceRunner, serviceSleep: noServiceWait,
    packageVersionFetcher: async () => CLI_VERSION,
  };
  const { legacySessionDbPath, hasBracketedLegacyState } = await import('@stratusagent/state');
  const { DatabaseSync } = await import('node:sqlite');
  await mkdir(path.join(home, '.stratus'), { recursive: true });
  // A pre-layout session database with a conversation in it.
  const seeded = new DatabaseSync(legacySessionDbPath(env));
  seeded.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, status TEXT NOT NULL,
      body TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )
  `);
  seeded
    .prepare('INSERT INTO sessions (id, agent_id, status, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('live-1', 'ava', 'completed', '{}', 'x', 'x');
  seeded.close();

  // And something serving it that stopping the managed service does not
  // touch — a foreground `stratus serve`, or a supervisor this command
  // knows nothing about. Stopping the unit is not the same question as
  // having the home to ourselves, and moving the database out from under a
  // live daemon loses every turn it saves afterwards.
  const { claimHome } = await import('@stratusagent/gateway');
  const held = claimHome(env);

  const output = createStreams();
  try {
    assert.equal(await runCli({ argv: ['update'], streams: output.streams, env }), 0, output.output.stderr);
  } finally {
    held.release();
  }

  assert.match(output.output.stderr, /is serving this home/);
  assert.match(output.output.stderr, /left pending/);
  // Refused the home, it let go of its own lock too: doctor and health must
  // not read a live daemon as an update.
  const { fileLockHeld, updateLockPath } = await import('@stratusagent/state');
  assert.equal(fileLockHeld(updateLockPath(env)), false);
  // The database is where it was, and the home still reads as un-migrated.
  await stat(legacySessionDbPath(env));
  assert.equal(await hasBracketedLegacyState(env), true);
});

test('update finishes the per-agent move when nothing else holds the home', async () => {
  const home = await freshHome();
  const env = {
    homeDir: home,
    cwd: home,
    processEnv: {},
    serviceRunner: runningServiceRunner, serviceSleep: noServiceWait,
    packageVersionFetcher: async () => CLI_VERSION,
  };
  const { legacySessionDbPath, agentSessionDbPath, hasBracketedLegacyState } = await import('@stratusagent/state');
  const { DatabaseSync } = await import('node:sqlite');
  await mkdir(path.join(home, '.stratus'), { recursive: true });
  const seeded = new DatabaseSync(legacySessionDbPath(env));
  seeded.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, status TEXT NOT NULL,
      body TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )
  `);
  seeded
    .prepare('INSERT INTO sessions (id, agent_id, status, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('live-1', 'ava', 'completed', '{}', 'x', 'x');
  seeded.close();

  const output = createStreams();
  assert.equal(await runCli({ argv: ['update'], streams: output.streams, env }), 0, output.output.stderr);

  // Moved, and the claim let go again so the restart can take it.
  await stat(agentSessionDbPath(env, 'ava'));
  await stat(`${legacySessionDbPath(env)}.migrated`);
  assert.equal(await hasBracketedLegacyState(env), false);
  const { claimHome } = await import('@stratusagent/gateway');
  claimHome(env).release();
});

test('update holds its own lock for as long as it holds the home, so readers can tell it from a daemon', async () => {
  // The home lock alone says only that something has the home: a daemon,
  // or this command migrating it with the daemon stopped. Doctor and health
  // tell those apart by the update lock, so it is taken before the home and
  // let go after it.
  const home = await freshHome();
  const { fileLockHeld, updateLockPath } = await import('@stratusagent/state');
  const gateway = await import('@stratusagent/gateway');
  const seen: string[] = [];
  const env = {
    homeDir: home,
    cwd: home,
    processEnv: {},
    serviceRunner: runningServiceRunner, serviceSleep: noServiceWait,
    packageVersionFetcher: async () => CLI_VERSION,
    gatewayLoader: async () => ({
      ...gateway,
      claimHome: (claimEnv: Parameters<typeof gateway.claimHome>[0]) => {
        seen.push(`claim: update lock ${fileLockHeld(updateLockPath(claimEnv))}`);
        const claim = gateway.claimHome(claimEnv);
        return {
          release: () => {
            seen.push(`release: update lock ${fileLockHeld(updateLockPath(claimEnv))}`);
            claim.release();
          },
        };
      },
    }),
  };
  const output = createStreams();
  assert.equal(await runCli({ argv: ['update'], streams: output.streams, env }), 0, output.output.stderr);
  assert.deepEqual(seen.slice(0, 2), ['claim: update lock true', 'release: update lock true']);
  assert.equal(fileLockHeld(updateLockPath(env)), false);
});

test('an upgraded CLI hands the migrations to the new build instead of running them itself', async () => {
  // The process that ran npm is the old build: a module it first imports
  // afterwards is new code resolving against old modules in its cache,
  // which failed 0.11.6 → 0.11.7 on FileLockHeldError and 0.11.7 → 0.11.8
  // on createPluginStateDirectories. Nothing after the install may run here.
  const home = await freshHome();
  const handoffs: string[] = [];
  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['update'],
    streams,
    env: {
      homeDir: home,
      cwd: home,
      processEnv: {},
      serviceRunner: runningServiceRunner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => '99.0.0',
      installedVersionReader: async () => undefined,
      packageInstaller: async () => ({ ok: true, message: '' }),
      updateContinuation: async (resume) => {
        handoffs.push(resume);
        return 7;
      },
    },
  });
  assert.equal(code, 7, 'the new build\'s exit code is the update\'s');
  assert.deepEqual(handoffs, ['stopped']);
  assert.match(output.stdout, /Continuing the update on the new build/);
  assert.equal((await readStateStamp({ homeDir: home })).schemaVersion, 0, 'the old build must not migrate');
  assert.doesNotMatch(output.stdout, /Rewriting the service unit/);
});

test('the hand-off tells the new build the daemon was running, so it restarts it', async () => {
  const home = await freshHome();
  await installService(
    { platform: 'linux', homeDir: home, cwd: home, execPath: path.join(home, 'node'), scriptPath: path.join(home, 'bin.js'), execArgv: [], run: runningServiceRunner, sleep: noServiceWait },
    {},
  );
  const handoffs: string[] = [];
  const { streams } = createStreams();
  await runCli({
    argv: ['update'],
    streams,
    env: {
      homeDir: home,
      cwd: home,
      processEnv: {},
      servicePlatform: 'linux',
      serviceRunner: runningServiceRunner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => '99.0.0',
      installedVersionReader: async () => undefined,
      packageInstaller: async () => ({ ok: true, message: '' }),
      updateContinuation: async (resume) => {
        handoffs.push(resume);
        return 0;
      },
    },
  });
  assert.deepEqual(handoffs, ['running']);
});

test('a new build that cannot be started leaves the update to finish here', async () => {
  const home = await freshHome();
  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['update'],
    streams,
    env: {
      homeDir: home,
      cwd: home,
      processEnv: {},
      serviceRunner: runningServiceRunner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => '99.0.0',
      installedVersionReader: async () => undefined,
      packageInstaller: async () => ({ ok: true, message: '' }),
      updateContinuation: async () => undefined,
    },
  });
  assert.equal(code, 0, `${output.stdout}\n${output.stderr}`);
  assert.match(output.stderr, /continuing on this one/);
  assert.equal((await readStateStamp({ homeDir: home })).schemaVersion, STATE_SCHEMA_VERSION);
});

test('the second half of an update restarts a daemon it refuses to migrate under', async () => {
  // The first half already stopped it. A refusal that would have come
  // before the stop now comes after, and must not leave the fleet down.
  const home = await freshHome();
  const starts: string[][] = [];
  // The first half stopped it; a restart brings it back.
  let active = false;
  const runner: ServiceRunner = async (command, args) => {
    if (command === 'systemctl' && args.includes('is-active')) {
      return active ? { code: 0, stdout: 'active', stderr: '' } : { code: 3, stdout: 'inactive', stderr: '' };
    }
    if (command === 'systemctl' && (args.includes('restart') || args.includes('start') || args.includes('--now'))) {
      active = true;
    }
    if (command === 'systemctl' && args.includes('is-enabled')) {
      return { code: 0, stdout: 'enabled', stderr: '' };
    }
    if (command === 'systemctl' && args.includes('restart')) {
      starts.push([command, ...args]);
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  await installService(
    { platform: 'linux', homeDir: home, cwd: home, execPath: path.join(home, 'node'), scriptPath: path.join(home, 'bin.js'), execArgv: [], run: runner, sleep: noServiceWait },
    {},
  );
  await mkdir(path.dirname(stateFilePath({ homeDir: home })), { recursive: true });
  await writeFile(stateFilePath({ homeDir: home }), JSON.stringify({ schemaVersion: STATE_SCHEMA_VERSION + 1, applied: [] }));
  starts.length = 0;
  active = false;
  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['update'],
    streams,
    env: {
      homeDir: home,
      cwd: home,
      processEnv: { STRATUS_UPDATE_RESUME: 'running' },
      servicePlatform: 'linux',
      serviceRunner: runner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => CLI_VERSION,
    },
  });
  assert.equal(code, 1);
  assert.match(output.stderr, /newer Stratus build/);
  assert.match(output.stderr, /restarted on its previous unit/);
  assert.ok(starts.length > 0, 'the daemon the first half stopped must be restarted');
});

test('a new build that dies before taking over does not answer for the update', async () => {
  // `spawn` reports a child that started and then threw while loading as an
  // exit, not an error. Taken as the update's answer, it left the daemon the
  // first half had stopped down, since the child never reached the restart.
  const dir = await mkdtemp(path.join(os.tmpdir(), 'stratus-continuation-'));
  const crashes = path.join(dir, 'crashes.mjs');
  await writeFile(crashes, "throw new Error('does not provide an export named x');\n");
  const missing = path.join(dir, 'missing.mjs');
  const takesOver = path.join(dir, 'takes-over.mjs');
  await writeFile(takesOver, [
    "if (process.env.STRATUS_UPDATE_RESUME !== 'running') process.exit(9);",
    "process.send('stratus.update.resumed', undefined, {}, () => process.exit(3));",
    '',
  ].join('\n'));
  const env = { cwd: dir, processEnv: {} };
  assert.equal(await defaultUpdateContinuation(env, crashes)('running'), undefined);
  assert.equal(await defaultUpdateContinuation(env, missing)('running'), undefined);
  assert.equal(await defaultUpdateContinuation(env, takesOver)('running'), 3);
});

test('a resumed update that throws after taking over still restarts the daemon it inherited stopped', async () => {
  // The first half stopped the daemon and handed over; the version lookup
  // here throws before any step with its own recovery runs.
  const home = await mkdtemp(path.join(os.tmpdir(), 'stratus-resume-throw-'));
  const starts: string[][] = [];
  const runner: ServiceRunner = async (command, args) => {
    if (command === 'systemctl' && (args.includes('start') || args.includes('restart'))) {
      starts.push([command, ...args]);
    }
    return runningServiceRunner(command, args);
  };
  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['update'],
    streams,
    env: {
      homeDir: home,
      cwd: home,
      processEnv: { STRATUS_UPDATE_RESUME: 'running' },
      servicePlatform: 'linux',
      serviceRunner: runner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => {
        throw new Error('EIO reading the registry cache');
      },
    },
  });
  assert.equal(code, 1);
  assert.match(output.stderr, /Update failed: EIO/);
  assert.ok(starts.length > 0, 'the daemon the first half stopped must be started again');
});

test('update --check counts a pending move into the agents folder as actionable', async () => {
  const home = await freshHome();
  const env = { homeDir: home, cwd: home, processEnv: {} };
  await runStateMigrations(env, { exclusive: true });
  await mkdir(agentWorkspacePath(env, 'ava'), { recursive: true });
  await writeFile(path.join(agentsDirPath(env), 'ava.md'), '---\nid: ava\nname: Ava\n---\nYou are Ava.\n');

  const check = createStreams();
  const code = await runCli({
    argv: ['update', '--check'],
    streams: check.streams,
    env: { ...env, serviceRunner: runningServiceRunner, serviceSleep: noServiceWait, packageVersionFetcher: async () => CLI_VERSION },
  });
  assert.equal(code, 1, check.output.stdout);
  assert.match(check.output.stdout, /agents +1 soul\(s\) and 1 workspace\(s\) to move into .*Agents/);
  assert.doesNotMatch(check.output.stdout, /Nothing to do/);
  await assert.rejects(() => stat(path.join(home, 'Agents')), 'the check moves nothing');
});

test('update --check counts links a copied home still points at its old path as actionable', async () => {
  const home = await freshHome();
  const env = { homeDir: home, cwd: home, processEnv: {} };
  await runStateMigrations(env, { exclusive: true });
  await mkdir(path.join(home, 'Agents', 'ava'), { recursive: true });
  await writeFile(path.join(home, 'Agents', AGENTS_HOME_MARKER), '');
  await writeFile(path.join(home, 'Agents', 'ava', 'soul.md'), '---\nid: ava\nname: Ava\n---\nYou are Ava.\n');
  const old = path.join(await mkdtemp(path.join(os.tmpdir(), 'stratus-gone-')), 'home', 'Agents', 'ava', 'soul.md');
  const hidden = path.join(agentsDirPath(env), 'ava.md');
  await mkdir(agentsDirPath(env), { recursive: true });
  await symlink(old, hidden);
  // The folder the copied links were made into, as the old home recorded it.
  await writeFile(path.join(agentsDirPath(env), AGENTS_FOLDER_RECORD), `${path.dirname(path.dirname(old))}\n`);

  const check = createStreams();
  const code = await runCli({
    argv: ['update', '--check'],
    streams: check.streams,
    env: { ...env, serviceRunner: runningServiceRunner, serviceSleep: noServiceWait, packageVersionFetcher: async () => CLI_VERSION },
  });
  assert.equal(code, 1, check.output.stdout);
  assert.match(check.output.stdout, /agents +1 link\(s\) from a home at another path to re-point at .*Agents/);
  assert.doesNotMatch(check.output.stdout, /soul\(s\) and .* workspace\(s\) to move/);
  assert.equal(await readlink(hidden), old, 'the check re-points nothing');
});

// ---- plugins released apart from the CLI -------------------------------------

const writePluginsConfig = async (home: string, plugins: Record<string, unknown>): Promise<void> => {
  await mkdir(path.join(home, '.stratus'), { recursive: true });
  await writeFile(path.join(home, '.stratus', 'config.json'), `${JSON.stringify({ plugins })}\n`);
};

const toolPlugin = { pluginVersion: 1, contributes: { tools: [{ name: 'agent.spawn' }] } };
const releaseOf = (version: string, stratus: unknown = toolPlugin) => ({ status: 'published' as const, version, stratus });

test('update --check reports configured plugins that release apart from the CLI and lag their latest release', async () => {
  const home = await freshHome();
  const env = { homeDir: home, cwd: home, processEnv: {} };
  await runStateMigrations(env, { exclusive: true });
  await writePluginsConfig(home, {
    '@stratusagent/plugin-spawn': {},
    '@stratusagent/plugin-peer': { enabled: false },
    '@acme/plugin-next': {},
    // Released with the CLI: the companion line covers it, at the CLI's version.
    '@stratusagent/tool-shell': {},
    // Configured but not installed here: nothing to update.
    '@acme/plugin-absent': {},
  });
  const installed: Record<string, string> = {
    '@stratusagent/plugin-spawn': '0.1.0',
    '@stratusagent/plugin-peer': '0.3.0',
    '@acme/plugin-next': '1.0.0',
    '@stratusagent/tool-shell': CLI_VERSION,
  };
  const releases: Record<string, ReturnType<typeof releaseOf>> = {
    '@stratusagent/plugin-spawn': releaseOf('0.2.0'),
    '@stratusagent/plugin-peer': releaseOf('0.3.0'),
    // Newer, but this CLI would refuse to load it: held, never offered.
    '@acme/plugin-next': releaseOf('2.0.0', { ...toolPlugin, pluginVersion: 2 }),
  };
  const asked: string[] = [];
  const check = (versions: Record<string, string>) => {
    const streams = createStreams();
    return runCli({
      argv: ['update', '--check'],
      streams: streams.streams,
      env: {
        ...env,
        serviceRunner: runningServiceRunner, serviceSleep: noServiceWait,
        packageVersionFetcher: async () => CLI_VERSION,
        installedVersionReader: async (specifier) => versions[specifier],
        pluginReleaseReader: async (name) => {
          asked.push(name);
          return releases[name] ?? { status: 'unknown' };
        },
      },
    }).then((code) => ({ code, stdout: streams.output.stdout }));
  };

  const behind = await check(installed);
  assert.equal(behind.code, 1, behind.stdout);
  assert.match(behind.stdout, /plugins +3 released apart from the CLI, 1 behind/);
  assert.match(behind.stdout, /@stratusagent\/plugin-spawn 0\.1\.0 → 0\.2\.0/);
  assert.match(behind.stdout, /@acme\/plugin-next 1\.0\.0, held: its latest release \(2\.0\.0\) is plugin version 2, and this CLI loads version 1/);
  assert.doesNotMatch(behind.stdout, /plugin-peer 0\.3\.0/);
  assert.doesNotMatch(behind.stdout, /Nothing to do/);
  assert.deepEqual(asked.sort(), ['@acme/plugin-next', '@stratusagent/plugin-peer', '@stratusagent/plugin-spawn']);

  // A held plugin is reported but is not something an update can do.
  const level = await check({ ...installed, '@stratusagent/plugin-spawn': '0.2.0' });
  assert.equal(level.code, 0, level.stdout);
  assert.match(level.stdout, /plugins +3 released apart from the CLI, none behind/);
  assert.match(level.stdout, /@acme\/plugin-next 1\.0\.0, held:/);
  assert.match(level.stdout, /Nothing to do/);
});

test('provider-openai releases from the plugins repository now, so update moves a 0.13.x install to its own release', async () => {
  // It shipped from this repository at the CLI's version up to 0.13.6, then
  // moved to stratuslabs/plugins under the same name (0.14.0 there). The CLI
  // must stop holding it to its own version and sweep it with the other
  // separately released plugins, or `stratus update` never moves it on.
  const home = await freshHome();
  const env = { homeDir: home, cwd: home, processEnv: {} };
  await runStateMigrations(env, { exclusive: true });
  await writePluginsConfig(home, { '@stratusagent/provider-openai': { baseUrl: 'http://127.0.0.1:11434/v1' } });
  const providerPlugin = { pluginVersion: 1, contributes: { providers: [{ name: 'openai-compatible' }] }, credentials: ['openai.apiKey'] };
  const streams = createStreams();
  const code = await runCli({
    argv: ['update', '--check'],
    streams: streams.streams,
    env: {
      ...env,
      serviceRunner: runningServiceRunner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => CLI_VERSION,
      installedVersionReader: async (specifier) => (specifier === '@stratusagent/provider-openai' ? '0.13.6' : undefined),
      pluginReleaseReader: async (name) => (name === '@stratusagent/provider-openai' ? releaseOf('0.14.0', providerPlugin) : { status: 'unknown' }),
    },
  });
  assert.equal(code, 1, streams.output.stdout);
  assert.match(streams.output.stdout, /plugins +1 released apart from the CLI, 1 behind/);
  assert.match(streams.output.stdout, /@stratusagent\/provider-openai 0\.13\.6 → 0\.14\.0/);
});

test('memory-sqlite releases from the plugins repository now, so update moves a 0.13.x install to its own release', async () => {
  // Same move as provider-openai (stratuslabs/plugins#42): up to 0.13.6 it
  // shipped from this repository at the CLI's version. Held to that version,
  // an install would stay on 0.13.6 and read as an outgrown companion once
  // the CLI moved on without it.
  const home = await freshHome();
  const env = { homeDir: home, cwd: home, processEnv: {} };
  await runStateMigrations(env, { exclusive: true });
  await writePluginsConfig(home, { '@stratusagent/memory-sqlite': { path: path.join(home, 'memories.sqlite') } });
  const memoryPlugin = { pluginVersion: 1, contributes: { memory: [{ name: 'sqlite' }] } };
  const streams = createStreams();
  const code = await runCli({
    argv: ['update', '--check'],
    streams: streams.streams,
    env: {
      ...env,
      serviceRunner: runningServiceRunner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => CLI_VERSION,
      installedVersionReader: async (specifier) => (specifier === '@stratusagent/memory-sqlite' ? '0.13.6' : undefined),
      pluginReleaseReader: async (name) => (name === '@stratusagent/memory-sqlite' ? releaseOf('0.14.0', memoryPlugin) : { status: 'unknown' }),
    },
  });
  assert.equal(code, 1, streams.output.stdout);
  assert.match(streams.output.stdout, /plugins +1 released apart from the CLI, 1 behind/);
  assert.match(streams.output.stdout, /@stratusagent\/memory-sqlite 0\.13\.6 → 0\.14\.0/);
  assert.doesNotMatch(streams.output.stdout, /alongside the CLI/);
});

/** A release with no plugin manifest, as the dashboard's are. */
const pageRelease = (version: string) => ({ status: 'published' as const, version });

test('the dashboard releases from the plugins repository now, so update moves a 0.14.x install to its own release though no config names it', async () => {
  // Up to 0.14.x it shipped from this repository at the CLI's version, as a
  // companion. It is not a plugin, so no `plugins` block names it and its
  // releases carry no plugin manifest: held to the CLI's version it would
  // ask npm for a release that no longer exists, and swept only from the
  // config it would never move again.
  const home = await freshHome();
  const env = { homeDir: home, cwd: home, processEnv: {} };
  await runStateMigrations(env, { exclusive: true });
  const asked: string[] = [];
  const streams = createStreams();
  const code = await runCli({
    argv: ['update', '--check'],
    streams: streams.streams,
    env: {
      ...env,
      serviceRunner: runningServiceRunner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => CLI_VERSION,
      installedVersionReader: async (specifier) => (specifier === '@stratusagent/dashboard' ? '0.14.23' : undefined),
      pluginReleaseReader: async (name) => {
        asked.push(name);
        return name === '@stratusagent/dashboard' ? pageRelease('0.15.0') : { status: 'unknown' };
      },
    },
  });
  assert.equal(code, 1, streams.output.stdout);
  assert.deepEqual(asked, ['@stratusagent/dashboard']);
  assert.match(streams.output.stdout, /@stratusagent\/dashboard 0\.14\.23 → 0\.15\.0/);
  assert.doesNotMatch(streams.output.stdout, /alongside the CLI/);
  assert.doesNotMatch(streams.output.stdout, /held/);
});

test('update leaves the dashboard alone when it is not installed, and when it is current', async () => {
  const home = await freshHome();
  const env = { homeDir: home, cwd: home, processEnv: {} };
  await runStateMigrations(env, { exclusive: true });
  const check = async (installed: string | undefined) => {
    const asked: string[] = [];
    const streams = createStreams();
    const code = await runCli({
      argv: ['update', '--check'],
      streams: streams.streams,
      env: {
        ...env,
        serviceRunner: runningServiceRunner, serviceSleep: noServiceWait,
        packageVersionFetcher: async () => CLI_VERSION,
        installedVersionReader: async (specifier) => (specifier === '@stratusagent/dashboard' ? installed : undefined),
        pluginReleaseReader: async (name) => {
          asked.push(name);
          return pageRelease('0.15.0');
        },
      },
    });
    return { code, asked, stdout: streams.output.stdout };
  };
  const absent = await check(undefined);
  assert.equal(absent.code, 0, absent.stdout);
  assert.deepEqual(absent.asked, [], 'nothing installed, nothing to ask npm about');
  const current = await check('0.15.0');
  assert.equal(current.code, 0, current.stdout);
  assert.doesNotMatch(current.stdout, /@stratusagent\/dashboard/);
  assert.match(current.stdout, /Nothing to do/);
});

test('update installs each plugin that lags, pinned to the checked release, while the daemon is stopped', async () => {
  const home = await freshHome();
  const events: string[] = [];
  const runner: ServiceRunner = async (command, args) => {
    if (command === 'systemctl' && args.includes('stop')) {
      events.push('stop');
    } else if (command === 'systemctl' && (args.includes('restart') || args.includes('start') || args.includes('--now'))) {
      events.push('start');
    }
    return runningServiceRunner(command, args);
  };
  await installService(
    { platform: 'linux', homeDir: home, cwd: home, execPath: path.join(home, 'node'), scriptPath: path.join(home, 'bin.js'), execArgv: [], run: runner, sleep: noServiceWait },
    {},
  );
  events.length = 0;
  await writePluginsConfig(home, { '@stratusagent/plugin-spawn': {}, '@stratusagent/plugin-peer': {} });
  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['update'],
    streams,
    env: {
      homeDir: home,
      cwd: home,
      processEnv: {},
      servicePlatform: 'linux',
      serviceRunner: runner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => CLI_VERSION,
      installedVersionReader: async (specifier) => ({ '@stratusagent/plugin-spawn': '0.1.0', '@stratusagent/plugin-peer': '0.1.0', '@stratusagent/dashboard': '0.14.23' } as Record<string, string>)[specifier],
      // The dashboard is not configured and not a plugin; it is swept all the same.
      pluginReleaseReader: async (name) => (name === '@stratusagent/dashboard' ? pageRelease('0.15.0') : releaseOf('0.2.0')),
      packageInstaller: async (packages) => {
        events.push(`install ${packages.join(' ')}`);
        // One plugin's broken release must not hold back the others.
        return packages[0]?.startsWith('@stratusagent/plugin-peer@')
          ? { ok: false, message: 'npm exited with code 1' }
          : { ok: true, message: '' };
      },
    },
  });
  assert.equal(code, 1, 'a plugin left behind is a failed update');
  const installs = events.filter((event) => event.startsWith('install'));
  assert.deepEqual(installs.sort(), ['install @stratusagent/dashboard@0.15.0', 'install @stratusagent/plugin-peer@0.2.0', 'install @stratusagent/plugin-spawn@0.2.0']);
  const stop = events.indexOf('stop');
  const start = events.indexOf('start', stop);
  assert.ok(stop >= 0 && start > stop, events.join(', '));
  for (const install of installs) {
    const at = events.indexOf(install);
    assert.ok(at > stop && at < start, `${install} ran outside the stop: ${events.join(', ')}`);
  }
  assert.match(output.stdout, /Upgrading @stratusagent\/plugin-spawn 0\.1\.0 → 0\.2\.0/);
  assert.match(output.stderr, /Could not upgrade @stratusagent\/plugin-peer: npm exited with code 1 — it stays at 0\.1\.0/);
  // The rest of the update still ran.
  assert.equal((await readStateStamp({ homeDir: home })).schemaVersion, STATE_SCHEMA_VERSION);
  assert.match(output.stdout, /Rewriting the service unit/);
});

test('on a CLI upgrade the new build updates the plugins, since it is the one that loads them', async () => {
  const home = await freshHome();
  await writePluginsConfig(home, { '@stratusagent/plugin-spawn': {} });
  const installs: string[][] = [];
  const handoffs: string[] = [];
  const { streams, output } = createStreams();
  const env = (): CliEnvironment => ({
    homeDir: home,
    cwd: home,
    processEnv: {},
    serviceRunner: runningServiceRunner, serviceSleep: noServiceWait,
    packageVersionFetcher: async () => '99.0.0',
    installedVersionReader: async (specifier) => (specifier === '@stratusagent/plugin-spawn' ? '0.1.0' : undefined),
    pluginReleaseReader: async () => releaseOf('0.2.0'),
    packageInstaller: async (packages) => {
      installs.push(packages);
      return { ok: true, message: '' };
    },
    updateContinuation: async (resume) => {
      handoffs.push(resume);
      return continueInProcess(streams, env)(resume);
    },
  });
  const code = await runCli({ argv: ['update'], streams, env: env() });
  assert.equal(code, 0, `${output.stdout}\n${output.stderr}`);
  assert.deepEqual(handoffs, ['stopped'], 'handed over once, and the second half does not hand over again');
  assert.deepEqual(installs, [['@stratusagent/cli@latest'], ['@stratusagent/plugin-spawn@0.2.0']]);
});

test('a new build that did not take over leaves the plugins for the next update', async () => {
  const home = await freshHome();
  await writePluginsConfig(home, { '@stratusagent/plugin-spawn': {} });
  const installs: string[][] = [];
  const { streams, output } = createStreams();
  const code = await runCli({
    argv: ['update'],
    streams,
    env: {
      homeDir: home,
      cwd: home,
      processEnv: {},
      serviceRunner: runningServiceRunner, serviceSleep: noServiceWait,
      packageVersionFetcher: async () => '99.0.0',
      installedVersionReader: async (specifier) => (specifier === '@stratusagent/plugin-spawn' ? '0.1.0' : undefined),
      pluginReleaseReader: async () => releaseOf('0.2.0'),
      packageInstaller: async (packages) => {
        installs.push(packages);
        return { ok: true, message: '' };
      },
      updateContinuation: async () => undefined,
    },
  });
  // This process is the build being replaced: it can't say what the new one loads.
  assert.deepEqual(installs, [['@stratusagent/cli@latest']]);
  assert.equal(code, 1);
  assert.match(output.stderr, /Plugins were not updated/);
  assert.equal((await readStateStamp({ homeDir: home })).schemaVersion, STATE_SCHEMA_VERSION);
});
