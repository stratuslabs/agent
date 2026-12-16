import { existsSync } from 'node:fs';
import { mkdir, open, readFile, realpath, rm, stat, writeFile, type FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { escapeControlCharacters } from '@stratusagent/core';
import { CONFIG_INVALID_EXIT_CODE } from './supervisor.ts';

/**
 * Running `stratus serve` as a managed service.
 *
 * `serve` itself stays a plain foreground process — debuggable, drains on
 * SIGTERM, composes with any supervisor. Everything about surviving logout,
 * crashes, and reboots belongs here, in the platform's own service manager,
 * rather than in a hand-rolled daemonizer.
 */

export type ServicePlatform = 'launchd' | 'systemd';

/** Reverse-DNS on macOS, a plain unit name on Linux. */
export const SERVICE_LABEL = 'com.stratusagent.stratusd';
export const SYSTEMD_UNIT = 'stratusd.service';

export interface ServiceCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a service-manager command. Injectable so tests never touch launchctl. */
export type ServiceRunner = (command: string, args: string[]) => Promise<ServiceCommandResult>;

export interface ServiceEnvironment {
  platform?: NodeJS.Platform;
  homeDir?: string;
  /** Directory the install ran from; becomes the unit's working directory. */
  cwd?: string;
  /** Absolute path of the node binary that should run the daemon. */
  execPath?: string;
  /** Absolute path of the CLI entrypoint (bin.js). */
  scriptPath?: string;
  /** Node flags the entrypoint needs. Defaults to this process's own. */
  execArgv?: string[];
  /** User id, for launchctl's `gui/<uid>` domain. */
  uid?: number;
  /** The installing shell's PATH; `serviceEnvFor` reads it from the CLI's environment. */
  path?: string;
  /**
   * Whether systemd is this machine's running init, decided as sd_booted(3)
   * does: `/run/systemd/system` exists. Containers, most Docker and Fly
   * machines, and WSL without systemd have no user manager to install into.
   * Probed on the real host; a test that sets `platform` gets systemd unless
   * it says otherwise.
   */
  systemdBooted?: boolean;
  run?: ServiceRunner;
  /** Waits between asking the manager whether a start took. Injectable so tests do not wait. */
  sleep?: (ms: number) => Promise<void>;
}

export const servicePlatform = (env: ServiceEnvironment = {}): ServicePlatform | undefined => {
  const platform = env.platform ?? process.platform;
  if (platform === 'darwin') {
    return 'launchd';
  }
  if (platform === 'linux') {
    const booted = env.systemdBooted ?? (env.platform === undefined ? existsSync('/run/systemd/system') : true);
    return booted ? 'systemd' : undefined;
  }
  return undefined;
};

/** Said wherever Always on is unavailable because Linux runs without systemd. */
export const SYSTEMD_NOT_RUNNING = "systemd isn't running on this machine";

/** The first sentence of every refusal for want of a service manager. */
export const noServiceManager = (env: ServiceEnvironment = {}): string => {
  const platform = env.platform ?? process.platform;
  return platform === 'linux' ? `No service manager: ${SYSTEMD_NOT_RUNNING}.` : `No service manager for ${platform}.`;
};

const homeOf = (env: ServiceEnvironment): string => env.homeDir ?? os.homedir();

export const serviceUnitPath = (env: ServiceEnvironment = {}): string =>
  servicePlatform(env) === 'launchd'
    ? path.join(homeOf(env), 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`)
    : path.join(homeOf(env), '.config', 'systemd', 'user', SYSTEMD_UNIT);

/** Escapes text for an XML property list value. */
const xml = (value: string): string => value
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;');

export interface ServiceDefinition {
  /** node, then the CLI entrypoint, then the subcommand. */
  argv: string[];
  logDir: string;
  workingDirectory: string;
  /** Start automatically when the user logs in. */
  runAtLogin: boolean;
  /** PATH for the daemon and every command it runs; see `servicePath`. */
  path?: string;
}

export interface ServiceInstallOptions {
  runAtLogin?: boolean;
  /**
   * Config the daemon should load, absolute. The unit runs from the home
   * directory, so a relative path — or none, when setup wrote somewhere
   * other than the discovered location — would start the daemon on a
   * different config than the one just saved, with a different roster.
   */
  configPath?: string;
}

/**
 * How long either service manager waits after SIGTERM before SIGKILL, in
 * seconds. Longer than both of a stop's windows: the 30-second drain
 * (`DEFAULT_STOP_DRAIN_TIMEOUT_MS`), after which a turn still running is
 * aborted by the daemon (its shell commands killed), and the same window
 * again, which the aborted turns' record, the scheduler's drain and the
 * plugins' dispose all share (the gateway holds them to one deadline),
 * plus room for closing the stores and exiting. Without it launchd uses its own
 * default, about five seconds on macOS 15, and its kill of the job does
 * not reach a command's own process group, which runs on as an orphan.
 */
const SERVICE_STOP_TIMEOUT_SECONDS = 75;

export const launchdPlist = (definition: ServiceDefinition): string => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${definition.argv.map((argument) => `    <string>${xml(argument)}</string>`).join('\n')}
  </array>
  <key>RunAtLoad</key>
  <${definition.runAtLogin ? 'true' : 'false'}/>
${definition.runAtLogin ? `  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
` : ''}  <key>WorkingDirectory</key>
  <string>${xml(definition.workingDirectory)}</string>
${definition.path !== undefined ? `  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml(definition.path)}</string>
  </dict>
` : ''}  <key>StandardOutPath</key>
  <string>${xml(path.join(definition.logDir, 'stratusd.out.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${xml(path.join(definition.logDir, 'stratusd.err.log'))}</string>
  <key>ProcessType</key>
  <string>Background</string>
  <key>ExitTimeOut</key>
  <integer>${SERVICE_STOP_TIMEOUT_SECONDS}</integer>
</dict>
</plist>
`;

/**
 * systemd expands `%` specifiers in unit values — including inside quoted
 * ExecStart arguments — so a path containing one (say a directory named
 * `100%`) would silently become something else entirely, or a nonexistent
 * executable. systemd.unit(5) spells a literal percent `%%`.
 */
const systemdValue = (value: string): string => value.replace(/%/g, '%%');

/**
 * ExecStart is a command line, so systemd expands `${VAR}` there on top of
 * the `%` specifiers — and JSON quoting does not disable it. A path
 * containing a literal `${HOME}` would reach the daemon as something else
 * entirely. systemd.service(5) spells a literal dollar `$$`.
 */
const systemdArgument = (value: string): string => systemdValue(value).replace(/\$/g, '$$$$');

/**
 * `KillMode=mixed` because the drain needs a stop's SIGTERM to reach
 * stratusd alone. systemd's default, `control-group`, sends it to every
 * process in the unit at once, so a running turn's children (a provider's
 * harness, a shell command, an MCP server, the browser) died as the drain
 * began and the turn failed instead of finishing. With `mixed`, whatever
 * is still in the unit once stratusd has exited gets SIGKILL.
 */
export const systemdUnit = (definition: ServiceDefinition): string => `[Unit]
Description=Stratus Agent daemon (stratusd)
After=network-online.target

[Service]
Type=simple
ExecStart=${definition.argv.map((argument) => systemdArgument(JSON.stringify(argument))).join(' ')}
WorkingDirectory=${systemdValue(definition.workingDirectory)}
${definition.path !== undefined ? `Environment=${systemdValue(JSON.stringify(`PATH=${definition.path}`))}\n` : ''}Restart=on-failure
RestartPreventExitStatus=${CONFIG_INVALID_EXIT_CODE}
RestartSec=5
KillSignal=SIGTERM
KillMode=mixed
TimeoutStopSec=${SERVICE_STOP_TIMEOUT_SECONDS}

[Install]
WantedBy=default.target
`;

/**
 * The PATH a managed daemon runs with: node's own directory, then the
 * installing shell's PATH, absolute entries only.
 *
 * A service manager does not load a shell profile, so without this the
 * daemon got launchd's `/usr/bin:/bin:/usr/sbin:/sbin` — or systemd's
 * user default — and so did every command an agent ran through it. On a
 * Mac with Homebrew that is no node, no npm, no gh: an agent with a shell
 * had to prepend `/opt/homebrew/bin` to every command, or an operator had
 * to find out why and paste a PATH into `tool-shell`'s `env`.
 *
 * Node's directory first so the interpreter the unit names is also the one
 * a command's `node` or `npx` resolves to — under nvm the shell's PATH may
 * be pointing at a different version by the time anyone asks. Relative
 * entries (`.`, `bin`) are dropped: under a service they would resolve
 * against whatever directory the daemon runs a command from, which is a
 * lookup path an agent's workspace could plant a binary in.
 */
export const servicePath = (env: ServiceEnvironment): string | undefined => {
  const shell = (env.path ?? '').split(path.delimiter).filter((entry) => entry.length > 0 && path.isAbsolute(entry));
  // No PATH to carry — an install run under `env -i`, or automation that
  // strips it — writes no override at all. Node's directory alone would
  // replace the manager's default rather than add to it, and an agent's
  // shell would lose /usr/bin with it.
  if (shell.length === 0) {
    return undefined;
  }
  return [...new Set([path.dirname(env.execPath ?? process.execPath), ...shell])].join(path.delimiter);
};

const servicePathEntry = (env: ServiceEnvironment): { path?: string } => {
  const daemonPath = servicePath(env);
  return daemonPath !== undefined ? { path: daemonPath } : {};
};

/**
 * For a node binary inside a Homebrew keg (`<prefix>/Cellar/<formula>/<version>/bin/node`),
 * the formula's stable link (`<prefix>/opt/<formula>/bin/node`), and
 * whether that link still resolves to this same binary. undefined for a
 * node anywhere else, or one whose formula has no link.
 *
 * Node reports its own path with symlinks resolved, so on a Homebrew Mac
 * `process.execPath` is the versioned keg. A unit naming it breaks on the
 * next `brew upgrade`: the old binary can no longer load the upgraded
 * libraries, and `brew cleanup` deletes it. The opt link is the path brew
 * keeps pointing at whichever version is installed.
 */
export const homebrewNodeLink = async (execPath: string): Promise<{ link: string; current: boolean } | undefined> => {
  const keg = /^(.+)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(execPath);
  if (!keg?.[1] || !keg[2]) {
    return undefined;
  }
  const link = path.join(keg[1], 'opt', keg[2], 'bin', 'node');
  let linked: string;
  try {
    linked = await realpath(link);
  } catch {
    return undefined;
  }
  const current = await realpath(execPath).then((own) => own === linked, () => false);
  return { link, current };
};

/**
 * The node path a unit should name for this interpreter: Homebrew's stable
 * link when it resolves to the same binary, else the path as given.
 */
export const stableNodePath = async (execPath: string): Promise<string> => {
  const brew = await homebrewNodeLink(execPath);
  return brew?.current ? brew.link : execPath;
};

export const serviceDefinition = (
  env: ServiceEnvironment,
  runAtLogin: boolean,
  configPath?: string,
): ServiceDefinition => ({
  // The node binary and script are resolved from the running process, not
  // from PATH: a service manager starts with a minimal environment, and a
  // bare `stratus` would depend on a shell profile it never loads.
  argv: [
    env.execPath ?? process.execPath,
    // The flags this process needed to load its own entrypoint. Running
    // from a source checkout, that is --experimental-strip-types for a
    // .ts bin — drop it and the managed daemon cannot start at all while
    // the foreground command works. Inspector flags are filtered: they
    // would leave the service waiting on a debugger or holding a port.
    ...(env.execArgv ?? process.execArgv).filter((flag) => !flag.startsWith('--inspect')),
    env.scriptPath ?? process.argv[1] ?? 'stratus',
    'serve',
    // launchd redirects stdout to a plain file it holds open, and nothing
    // rotates it — a daemon printing an event line per Slack dispatch
    // would grow that file for its whole lifetime. Every one of those
    // lines is already in ~/.stratus/logs, which DOES rotate and is what
    // `stratus logs` reads, so the managed process keeps stdout to
    // lifecycle and warnings instead of duplicating the stream.
    '--no-events',
    ...(configPath ? ['--config', configPath] : []),
  ],
  logDir: path.join(homeOf(env), '.stratus', 'logs'),
  // Where the install ran, not the home directory: a config's `soul` (and
  // any other relative path in it) resolves against the process working
  // directory, so forcing home would make the service load a different —
  // or missing — soul than `stratus serve --config …` does from the same
  // project. Falls back to home when there is nothing better.
  workingDirectory: env.cwd ?? homeOf(env),
  runAtLogin,
  ...servicePathEntry(env),
});

/** A service command that has not answered by now is not going to. */
export const SERVICE_COMMAND_TIMEOUT_MS = 15_000;

const defaultRunner: ServiceRunner = async (command, args) => {
  const { spawn } = await import('node:child_process');
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result: ServiceCommandResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    // systemctl --user blocks indefinitely without a session bus, and
    // launchctl can wedge on a broken domain. Setup and `stratus service`
    // must report a problem rather than hang on someone's terminal.
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ code: 124, stdout, stderr: `${command} did not respond within ${SERVICE_COMMAND_TIMEOUT_MS / 1000}s` });
    }, SERVICE_COMMAND_TIMEOUT_MS);
    timer.unref?.();
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('error', (error) => finish({ code: 127, stdout, stderr: String(error) }));
    child.on('close', (code) => finish({ code: code ?? 0, stdout, stderr }));
  });
};

const runnerFor = (env: ServiceEnvironment): ServiceRunner => env.run ?? defaultRunner;
const uidOf = (env: ServiceEnvironment): number => env.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 0);

/** What `systemctl is-enabled` prints when it actually knows the answer. */
const KNOWN_ENABLEMENT_STATES = new Set([
  'enabled', 'enabled-runtime', 'linked', 'linked-runtime', 'alias',
  'masked', 'masked-runtime', 'static', 'indirect', 'disabled', 'generated', 'transient',
]);

export interface ServiceStatus {
  platform: ServicePlatform;
  /** A unit file exists on disk. */
  installed: boolean;
  /**
   * The service manager reports it running; undefined when the manager did
   * not answer (a timeout, a broken user bus). "No answer" is not "no":
   * reading it as stopped lets a transient failure justify actions — a
   * rewrite-and-boot-out during `stratus update`, say — that turn a
   * running daemon into an outage.
   */
  running: boolean | undefined;
  /** Starts automatically at login; undefined when the manager could not say. */
  runAtLogin: boolean | undefined;
  unitPath: string;
  /** Present when the platform's status command failed outright. */
  detail?: string;
  /** Why the manager says it is not running, when its answer says. */
  reason?: string;
}

const errorLogPath = (env: ServiceEnvironment): string => path.join(homeOf(env), '.stratus', 'logs', 'stratusd.err.log');

interface RunningAnswer {
  running: boolean | undefined;
  /** Why it is not running, when the manager's answer says. */
  reason?: string;
  /** A state on its way somewhere (systemd's activating); worth asking again. */
  transitional?: boolean;
}

/**
 * Whether a daemon is alive is the manager's answer, never the unit file's.
 * A manager that did not answer is undefined, not false: only a
 * recognizable "no" (a job launchd cannot find, a state word) reads as
 * stopped.
 */
const askRunning = async (env: ServiceEnvironment, platform: ServicePlatform): Promise<RunningAnswer> => {
  const run = runnerFor(env);
  if (platform === 'launchd') {
    const printed = await run('launchctl', ['print', `gui/${uidOf(env)}/${SERVICE_LABEL}`]);
    if (printed.code !== 0) {
      return /could not find|no such/i.test(`${printed.stderr} ${printed.stdout}`)
        ? { running: false, reason: 'launchd has not loaded the job. `stratus service start` loads and starts it.' }
        : { running: undefined };
    }
    // `state = running` appears only while the process is alive; a loaded
    // but stopped job prints `state = not running`. Output with no state
    // line at all is not an answer.
    const state = /^\s*state\s*=\s*(.+?)\s*$/m.exec(printed.stdout)?.[1];
    if (state === undefined) {
      return { running: undefined };
    }
    if (state === 'running') {
      return { running: true };
    }
    // A job loaded at boot that launchd never spawned (seen on a host
    // after a reboot) reads exactly like a stopped one unless its run count
    // is looked at: nothing has exited, nothing has been logged.
    const runs = /^\s*runs\s*=\s*(\d+)/m.exec(printed.stdout)?.[1];
    const exitCode = /^\s*last exit code\s*=\s*(-?\d+)/m.exec(printed.stdout)?.[1];
    const reason = runs === '0'
      ? 'launchd has the job loaded but has not started it since it was loaded (runs = 0). Start it with `stratus service start`.'
      : exitCode !== undefined
        ? `It last exited with code ${exitCode}; see ${errorLogPath(env)}.`
        : undefined;
    return { running: false, ...(reason !== undefined ? { reason } : {}) };
  }
  const active = await run('systemctl', ['--user', 'is-active', SYSTEMD_UNIT]);
  const state = active.stdout.trim();
  // `reloading` is an active unit re-reading its config — running.
  if (state === 'active' || state === 'reloading') {
    return { running: true };
  }
  if (state === 'failed') {
    return { running: false, reason: `systemd reports the unit failed; see \`journalctl --user -u ${SYSTEMD_UNIT}\`.` };
  }
  if (state === 'inactive') {
    return { running: false };
  }
  // Transitional states (activating, deactivating) are neither a "yes"
  // nor a "no" a caller should act on, same as a manager that never
  // answered — but they are worth asking about again.
  return { running: undefined, transitional: state === 'activating' || state === 'deactivating' };
};

/** How often, and how many times, a start is checked on before it is called failed. */
const START_CHECK_INTERVAL_MS = 500;
const START_CHECK_ATTEMPTS = 20;

// Referenced on purpose: between two asks this timer is the only thing
// pending, and an unref'd one let the CLI exit mid-check (code 13, an
// unsettled top-level await) without the retries or the result.
const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Asks the manager, after it accepted a start, whether the daemon is
 * actually running — until it says yes, or for about ten seconds.
 *
 * The manager accepting a job is not the job running: launchd can load a
 * LaunchAgent and never spawn it, and systemd reports a `Type=simple` unit
 * started the moment it forks. A "no" is asked again, since a spawn takes
 * a moment and systemd restarts a failed unit; a manager that did not
 * answer at all is not, because asking twenty more times only multiplies
 * its timeout.
 */
const confirmRunning = async (env: ServiceEnvironment, platform: ServicePlatform): Promise<RunningAnswer> => {
  const sleep = env.sleep ?? defaultSleep;
  let answer = await askRunning(env, platform);
  for (let attempt = 1; attempt < START_CHECK_ATTEMPTS && answer.running !== true; attempt += 1) {
    if (answer.running === undefined && !answer.transitional) {
      break;
    }
    await sleep(START_CHECK_INTERVAL_MS);
    answer = await askRunning(env, platform);
  }
  return answer;
};

/**
 * How many more times a start the manager reported running is checked on,
 * at START_CHECK_INTERVAL_MS: about five seconds.
 */
const SETTLE_CHECKS = 10;

/** How much of what a failed start wrote is shown. */
const STARTUP_OUTPUT_LINES = 20;
const STARTUP_OUTPUT_BYTES = 8192;

/** Where a start began, so only that start's output is shown. */
interface StartMark {
  at: number;
  /** How long the error log already was; what follows is this start's. */
  errorLogBytes: number;
}

/** Taken before the manager is asked to start anything. */
const markStart = async (env: ServiceEnvironment): Promise<StartMark> => {
  const at = Date.now();
  let errorLogBytes = 0;
  try {
    errorLogBytes = (await stat(errorLogPath(env))).size;
  } catch {
    // No log yet: everything in it will be this start's.
  }
  return { at, errorLogBytes };
};

interface StartAnswer extends RunningAnswer {
  /** The manager reported it running, then not: it died during startup. */
  exited?: boolean;
}

/**
 * Whether a start the manager accepted left a daemon that stayed up.
 *
 * The manager's first "running" is not enough: launchd reports a process
 * running from the moment it spawns, before dyld or node has loaded
 * anything, and a host printed "started" over a daemon that had already
 * died. So after that answer it keeps asking for about five
 * seconds. Nothing the daemon writes marks the end of its startup:
 * gateway.json appears once the control API is bound, before the other
 * channels and the scheduler start, and either can still fail and stop
 * it. Neither manager restarts a crashed daemon inside the window (launchd
 * throttles respawns to ten seconds, the unit says RestartSec=5), so a
 * death shows up as a "no", or systemd's activating (auto-restart). One
 * later than the window still goes unseen.
 */
const confirmStarted = async (env: ServiceEnvironment, platform: ServicePlatform): Promise<StartAnswer> => {
  const confirmed = await confirmRunning(env, platform);
  if (confirmed.running !== true) {
    return confirmed;
  }
  const sleep = env.sleep ?? defaultSleep;
  for (let check = 0; check < SETTLE_CHECKS; check += 1) {
    await sleep(START_CHECK_INTERVAL_MS);
    const answer = await askRunning(env, platform);
    if (answer.running === true) {
      continue;
    }
    if (answer.running === undefined && !answer.transitional) {
      // A manager that stops answering has not said the daemon stopped,
      // and its "running" a moment ago stands.
      return confirmed;
    }
    return { ...answer, running: false, exited: true };
  }
  return confirmed;
};

/** The end of what was appended to `file` after `offset` bytes; undefined when it cannot be read. */
const readAppended = async (file: string, offset: number): Promise<string | undefined> => {
  let handle: FileHandle;
  try {
    handle = await open(file, 'r');
  } catch {
    return undefined;
  }
  try {
    const { size } = await handle.stat();
    // Shorter than at the mark: rotated or truncated since, so all of it is new.
    const start = size < offset ? 0 : offset;
    const from = Math.max(start, size - STARTUP_OUTPUT_BYTES);
    const buffer = Buffer.alloc(size - from);
    await handle.read(buffer, 0, buffer.length, from);
    const text = buffer.toString('utf8');
    // Cut mid-file, the first line is a fragment.
    return from > start ? text.slice(text.indexOf('\n') + 1) : text;
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
};

/**
 * The end of a daemon's error output, one indented line each. What lands
 * there is not all Stratus's own: a plugin's stderr, a crash's message.
 * Control characters are spelled out, so a line cannot clear the screen,
 * retitle the terminal, or overwrite itself with a different one.
 */
const lastLines = (text: string): string[] => text
  .split('\n')
  .map((line) => line.trimEnd())
  .filter((line) => line.length > 0)
  .slice(-STARTUP_OUTPUT_LINES)
  .map((line) => `  ${escapeControlCharacters(line)}`);

/**
 * What the daemon wrote, from where its stderr goes: since `mark` for a
 * start that just failed, or the last lines whenever they were written.
 */
const daemonOutput = async (env: ServiceEnvironment, platform: ServicePlatform, mark?: StartMark): Promise<string[]> => {
  if (platform === 'launchd') {
    const logPath = errorLogPath(env);
    const appended = await readAppended(logPath, mark?.errorLogBytes ?? 0);
    const lines = lastLines(appended ?? '');
    if (mark !== undefined) {
      return lines.length > 0 ? [`Written to ${logPath} since this start:`, ...lines] : [`Nothing was written to ${logPath} since this start.`];
    }
    return lines.length > 0 ? [`The last lines of ${logPath}:`, ...lines] : [`Nothing has been written to ${logPath}.`];
  }
  // The unit leaves stderr to the journal. Reading it can fail (no
  // persistent user journal, no permission); the pointer below stands then.
  const journal = await runnerFor(env)('journalctl', [
    '--user', '-u', SYSTEMD_UNIT,
    ...(mark !== undefined ? ['--since', `@${Math.floor(mark.at / 1000)}`] : []),
    '--no-pager', '-o', 'cat', '-n', String(STARTUP_OUTPUT_LINES),
  ]);
  const lines = journal.code === 0 ? lastLines(journal.stdout) : [];
  if (lines.length === 0) {
    return mark !== undefined ? [] : [`Logs: \`journalctl --user -u ${SYSTEMD_UNIT}\`.`];
  }
  return [
    mark !== undefined
      ? `From \`journalctl --user -u ${SYSTEMD_UNIT}\` since this start:`
      : `The last lines from \`journalctl --user -u ${SYSTEMD_UNIT}\`:`,
    ...lines,
  ];
};

/** The end of what an installed stratusd wrote to its error output, for a daemon that is not running. */
export const recentServiceOutput = async (env: ServiceEnvironment, platform: ServicePlatform): Promise<string[]> =>
  daemonOutput(env, platform);

/** The lines to show when a start the manager accepted did not leave a running daemon. */
const notRunningMessages = async (
  env: ServiceEnvironment,
  platform: ServicePlatform,
  answer: StartAnswer,
  mark: StartMark,
): Promise<string[]> => {
  const manager = platform === 'launchd' ? 'launchd' : 'systemd';
  if (answer.running === undefined) {
    return [`${manager} accepted stratusd, but did not say whether it is running. Check \`stratus service status\`.`];
  }
  return [
    answer.exited
      ? `${manager} started stratusd, but it exited during startup.`
      : `${manager} accepted stratusd, but it is not running ${(START_CHECK_INTERVAL_MS * START_CHECK_ATTEMPTS) / 1000}s later.`,
    ...(answer.reason !== undefined ? [answer.reason] : []),
    ...await daemonOutput(env, platform, mark),
    platform === 'launchd'
      ? `Logs: ${errorLogPath(env)}, and \`stratus logs\`.`
      : `Logs: \`journalctl --user -u ${SYSTEMD_UNIT}\`, and \`stratus logs\`.`,
  ];
};

export const readServiceStatus = async (env: ServiceEnvironment = {}): Promise<ServiceStatus | undefined> => {
  const platform = servicePlatform(env);
  if (!platform) {
    return undefined;
  }
  const unitPath = serviceUnitPath(env);
  const run = runnerFor(env);
  const isRunning = async (): Promise<Pick<ServiceStatus, 'running' | 'reason'>> => {
    const { running, reason } = await askRunning(env, platform);
    return { running, ...(reason !== undefined ? { reason } : {}) };
  };
  let contents: string;
  try {
    contents = await readFile(unitPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      // The unit is there and we cannot read it. Reporting "not installed"
      // would hide a live daemon, and asserting it is stopped without
      // asking would do the same — so the manager still gets asked.
      return {
        platform,
        installed: true,
        ...await isRunning(),
        runAtLogin: undefined,
        unitPath,
        detail: `${unitPath} exists but could not be read (${error instanceof Error ? error.message : String(error)})`,
      };
    }
    return { platform, installed: false, running: false, runAtLogin: false, unitPath };
  }
  // A unit on disk that the manager has not been told about is installed
  // but inert, so "installed" and "running" are asked separately.
  // launchd's answer is in the plist; systemd's is the enablement symlink,
  // which the unit file itself says nothing about — a unit installed with
  // --no-login would otherwise be reported as starting at login.
  let runAtLogin: boolean | undefined;
  if (platform === 'launchd') {
    runAtLogin = /<key>RunAtLoad<\/key>\s*<true\/>/.test(contents);
  } else {
    const enabled = await run('systemctl', ['--user', 'is-enabled', SYSTEMD_UNIT]);
    const state = enabled.stdout.trim();
    // is-enabled exits non-zero for "disabled", so the exit code alone
    // cannot separate a real answer from a broken user bus or a timeout.
    // Reading silence as "disabled" would let a transient failure turn an
    // enabled service into a --no-login one on the next save.
    runAtLogin = KNOWN_ENABLEMENT_STATES.has(state) ? state === 'enabled' : undefined;
  }
  return {
    platform,
    installed: true,
    ...await isRunning(),
    runAtLogin,
    unitPath,
  };
};

export interface ServiceActionResult {
  /** The manager did what was asked (wrote, loaded, started or stopped the unit). */
  ok: boolean;
  /** Lines to show the user, in order. */
  messages: string[];
  /**
   * For an install or start the manager accepted: whether it then reported
   * the daemon running. undefined when it did not say. Accepted is not
   * running — a LaunchAgent can be loaded and never spawned.
   */
  running?: boolean | undefined;
}

export interface ServiceCommandInfo {
  /** node, flags, entrypoint, subcommand — as the unit would run them. */
  argv: string[];
  /** The interpreter the unit names: argv[0]. */
  execPath?: string;
  /** The entrypoint: the first argv entry after the interpreter that is not a flag. */
  scriptPath?: string;
  /** The `--config` the unit pins the daemon to, if any. */
  configPath?: string;
  /**
   * The directory the unit runs the daemon from. Relative paths in the
   * pinned config (a `soul`, say) resolve against it, so a rewrite that
   * substituted the rewriting command's own cwd would restart the daemon
   * on different files.
   */
  workingDirectory?: string;
}

const unxml = (value: string): string => value
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&amp;/g, '&');

/**
 * What the installed unit would actually run — parsed back out of the unit
 * file. This is how `stratus update` preserves an existing unit's `--config`
 * across a rewrite, and how it notices the failure that motivates the
 * rewrite in the first place: a unit whose absolute node path (say an nvm
 * version directory) no longer exists, which stops the service without
 * anything saying so.
 */
export const readServiceCommand = async (env: ServiceEnvironment = {}): Promise<ServiceCommandInfo | undefined> => {
  let contents: string;
  try {
    contents = await readFile(serviceUnitPath(env), 'utf8');
  } catch {
    return undefined;
  }
  let argv: string[] = [];
  let workingDirectory: string | undefined;
  if (servicePlatform(env) === 'launchd') {
    const section = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(contents);
    if (!section?.[1]) {
      return undefined;
    }
    argv = [...section[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map((match) => unxml(match[1] ?? ''));
    const directory = /<key>WorkingDirectory<\/key>\s*<string>([\s\S]*?)<\/string>/.exec(contents);
    workingDirectory = directory?.[1] !== undefined ? unxml(directory[1]) : undefined;
  } else {
    const line = /^ExecStart=(.*)$/m.exec(contents);
    if (!line?.[1]) {
      return undefined;
    }
    // Written as systemdArgument(JSON.stringify(arg)): reverse the `%%`
    // and `$$` specifier escapes, then undo the JSON quoting.
    argv = (line[1].match(/"(?:[^"\\]|\\.)*"/g) ?? [])
      .map((token) => JSON.parse(token.replace(/\$\$/g, '$').replace(/%%/g, '%')) as string);
    const directory = /^WorkingDirectory=(.*)$/m.exec(contents);
    // Written with systemdValue (only `%` is escaped in unit values).
    workingDirectory = directory?.[1] !== undefined ? directory[1].replace(/%%/g, '%') : undefined;
  }
  if (argv.length === 0) {
    return undefined;
  }
  // The entrypoint is the argument just before `serve` — that is the shape
  // `serviceDefinition` writes: node, its flags, the script, the
  // subcommand. "First non-flag after node" is not good enough, because a
  // node option can take its value as a separate element (`--require
  // /path/preload.cjs`), and execArgv is copied into the unit verbatim.
  const serveIndex = argv.indexOf('serve');
  const scriptPath = serveIndex > 1
    ? argv[serveIndex - 1]
    : argv.slice(1).find((argument) => !argument.startsWith('-'));
  const configIndex = argv.indexOf('--config');
  const configPath = configIndex !== -1 ? argv[configIndex + 1] : undefined;
  return {
    argv,
    ...(argv[0] !== undefined ? { execPath: argv[0] } : {}),
    ...(scriptPath !== undefined ? { scriptPath } : {}),
    ...(configPath !== undefined ? { configPath } : {}),
    ...(workingDirectory !== undefined ? { workingDirectory } : {}),
  };
};

/**
 * Whose unit the manager has loaded under this user's one stratusd label.
 *
 * The label (`com.stratusagent.stratusd`, `stratusd.service`) belongs to
 * the OS user, but the unit file follows HOME. A CLI run with another HOME
 * — a test, a scratch home, an agent's own shell — names the same job as
 * the user's real daemon, and its bootout or restart stops that daemon.
 * A scratch-home `stratus setup` did exactly that on a live host, then
 * could not load its own replacement. So every command that stops,
 * replaces or restarts the job asks first. A manager that does not say
 * (no path in its answer, a timeout) is acted on as before: only a
 * positive "loaded from somewhere else" refuses.
 */
type LoadedUnit = { from: 'nowhere' | 'here' | 'unknown' } | { from: 'elsewhere'; path: string };

/** The path with symlinks resolved, as far up as it exists: the unit file may not be written yet. */
const canonicalPath = async (target: string): Promise<string> => {
  const resolved = path.resolve(target);
  try {
    return await realpath(resolved);
  } catch {
    const parent = path.dirname(resolved);
    return parent === resolved ? resolved : path.join(await canonicalPath(parent), path.basename(resolved));
  }
};

const loadedUnit = async (env: ServiceEnvironment, platform: ServicePlatform): Promise<LoadedUnit> => {
  const run = runnerFor(env);
  let loaded: string | undefined;
  if (platform === 'launchd') {
    const printed = await run('launchctl', ['print', `gui/${uidOf(env)}/${SERVICE_LABEL}`]);
    if (printed.code !== 0) {
      return { from: /could not find|no such/i.test(`${printed.stderr} ${printed.stdout}`) ? 'nowhere' : 'unknown' };
    }
    // The job's own plist, one tab in; nested sections and `stdout path`
    // lines are not it.
    loaded = /^\tpath = (.+)$/m.exec(printed.stdout)?.[1]?.trim();
  } else {
    const shown = await run('systemctl', ['--user', 'show', '--property=FragmentPath', SYSTEMD_UNIT]);
    const fragment = shown.code === 0 ? /^FragmentPath=(.*)$/m.exec(shown.stdout)?.[1] : undefined;
    if (fragment !== undefined && fragment.trim() === '') {
      // systemd answers for any name; a unit it has no file for is empty here.
      return { from: 'nowhere' };
    }
    // A masked unit points at /dev/null, which is no one's home; systemd
    // refuses to start it by itself.
    loaded = fragment?.trim() === '/dev/null' ? undefined : fragment?.trim();
  }
  if (loaded === undefined || loaded === '') {
    return { from: 'unknown' };
  }
  return await canonicalPath(loaded) === await canonicalPath(serviceUnitPath(env))
    ? { from: 'here' }
    : { from: 'elsewhere', path: loaded };
};

/** The refusal when the loaded job is another home's. */
const loadedElsewhere = (env: ServiceEnvironment, loaded: string, action: string): ServiceActionResult => ({
  ok: false,
  messages: [
    `Not ${action} stratusd: the service loaded for this user runs ${loaded}, not this home's ${serviceUnitPath(env)}.`,
    'It belongs to another home. Run this with the HOME that installed it, or uninstall it from there first.',
  ],
});

/**
 * How many times, at START_CHECK_INTERVAL_MS, launchd is asked whether a
 * job it still has loaded is gone: past the unit's ExitTimeOut, launchd has
 * killed it, so the stop timeout plus a margin.
 */
const UNLOAD_CHECKS = ((SERVICE_STOP_TIMEOUT_SECONDS + 5) * 1000) / START_CHECK_INTERVAL_MS;

const launchctlDetail = (result: ServiceCommandResult): string => result.stderr.trim() || result.stdout.trim();

/** launchd's refusal to bootstrap a label it still has loaded: "Bootstrap failed: 5: Input/output error". */
const stillLoadedRefusal = (result: ServiceCommandResult): boolean =>
  result.code === 5 || /\b5: Input\/output error/i.test(`${result.stderr} ${result.stdout}`);

/**
 * Asks launchd until it no longer has the job: true once it is gone, false
 * if it is still loaded when the wait runs out, undefined when launchd did
 * not answer, since asking again only multiplies its timeout.
 */
const waitUntilUnloaded = async (env: ServiceEnvironment, domain: string): Promise<boolean | undefined> => {
  const run = runnerFor(env);
  const sleep = env.sleep ?? defaultSleep;
  for (let check = 0; check < UNLOAD_CHECKS; check += 1) {
    const printed = await run('launchctl', ['print', `${domain}/${SERVICE_LABEL}`]);
    if (printed.code !== 0) {
      return /could not find|no such/i.test(`${printed.stderr} ${printed.stdout}`) ? true : undefined;
    }
    await sleep(START_CHECK_INTERVAL_MS);
  }
  return false;
};

/**
 * Loads the unit into launchd. launchd refuses a bootstrap with error 5
 * while it still has a job under the label: the bootout before it returned
 * while the old job was still on its way out, or something loaded it again.
 * An install during a node upgrade met that refusal and gave up there,
 * leaving it to manual launchctl work. So that one refusal is
 * booted out again and, once launchd has let go of the label, bootstrapped
 * once more. Any other refusal, or a second one, is reported.
 */
const bootstrapJob = async (
  env: ServiceEnvironment,
  domain: string,
  unitPath: string,
): Promise<{ ok: true; messages: string[] } | { ok: false; message: string }> => {
  const run = runnerFor(env);
  const first = await run('launchctl', ['bootstrap', domain, unitPath]);
  if (first.code === 0) {
    return { ok: true, messages: [] };
  }
  if (!stillLoadedRefusal(first)) {
    return { ok: false, message: `launchctl bootstrap failed: ${launchctlDetail(first)}` };
  }
  await run('launchctl', ['bootout', `${domain}/${SERVICE_LABEL}`]);
  const unloaded = await waitUntilUnloaded(env, domain);
  const second = await run('launchctl', ['bootstrap', domain, unitPath]);
  if (second.code !== 0) {
    return {
      ok: false,
      message: `launchctl bootstrap failed: ${launchctlDetail(second)}, again after booting out the old job`
        + (unloaded === false
          ? `: launchd still had it loaded ${(UNLOAD_CHECKS * START_CHECK_INTERVAL_MS) / 1000}s later. \`launchctl print ${domain}/${SERVICE_LABEL}\` shows what it is doing.`
          : '.'),
    };
  }
  return {
    ok: true,
    messages: [`launchd refused the new unit once (error 5, a job still loaded under ${SERVICE_LABEL}), so the old job was booted out again and the unit loaded on the second try.`],
  };
};

export const installService = async (
  env: ServiceEnvironment = {},
  options: ServiceInstallOptions = {},
): Promise<ServiceActionResult> => {
  const platform = servicePlatform(env);
  if (!platform) {
    return {
      ok: false,
      messages: [`${noServiceManager(env)} Run \`stratus serve\` yourself, or supervise it however you prefer.`],
    };
  }
  // Before anything is written, so a refusal leaves no unit behind either.
  const loaded = await loadedUnit(env, platform);
  if (loaded.from === 'elsewhere') {
    return loadedElsewhere(env, loaded.path, 'replacing');
  }
  const runAtLogin = options.runAtLogin ?? true;
  const unitPath = serviceUnitPath(env);
  // The interpreter by the path that survives its upgrades, where there is
  // one; the daemon's PATH is built from the same value.
  const execPath = await stableNodePath(env.execPath ?? process.execPath);
  const definition = serviceDefinition({ ...env, execPath }, runAtLogin, options.configPath);
  await mkdir(path.dirname(unitPath), { recursive: true });
  await mkdir(definition.logDir, { recursive: true, mode: 0o700 });
  await writeFile(
    unitPath,
    platform === 'launchd' ? launchdPlist(definition) : systemdUnit(definition),
    { mode: 0o644 },
  );

  const run = runnerFor(env);
  const messages = [`Wrote ${unitPath}`];
  if (platform === 'launchd') {
    const domain = `gui/${uidOf(env)}`;
    // Replacing an existing job: bootout first, or bootstrap refuses with
    // "service already loaded" and the new unit never takes effect.
    await run('launchctl', ['bootout', `${domain}/${SERVICE_LABEL}`]);
    const mark = await markStart(env);
    const loaded = await bootstrapJob(env, domain, unitPath);
    if (!loaded.ok) {
      return { ok: false, messages: [...messages, loaded.message] };
    }
    messages.push(...loaded.messages);
    if (!runAtLogin) {
      // RunAtLoad is false, so bootstrap alone loads the job without
      // starting it. KeepAlive is omitted in that case too: launchd's
      // SuccessfulExit condition implies RunAtLoad, which would restart
      // the job at every login and quietly contradict --no-login.
      const started = await run('launchctl', ['kickstart', `${domain}/${SERVICE_LABEL}`]);
      if (started.code !== 0) {
        return { ok: false, messages: [...messages, `launchctl kickstart failed: ${started.stderr.trim() || started.stdout.trim()}`] };
      }
      const confirmed = await confirmStarted(env, platform);
      if (confirmed.running !== true) {
        return { ok: true, running: confirmed.running, messages: [...messages, ...await notRunningMessages(env, platform, confirmed, mark)] };
      }
      messages.push('stratusd is running. It will not start at login, and will not be restarted if it crashes.');
      return { ok: true, running: true, messages };
    }
    const confirmed = await confirmStarted(env, platform);
    messages.push(...(confirmed.running === true
      ? ['stratusd is running, and will start again when you log in.']
      : await notRunningMessages(env, platform, confirmed, mark)));
    // Said plainly rather than left to be discovered: a LaunchAgent is
    // tied to a login session, so a headless machine that reboots without
    // one comes back with no agents running.
    messages.push('Note: a LaunchAgent starts at login, not at power-on. For a machine that should recover from a reboot unattended, turn on automatic login in System Settings.');
    return { ok: true, running: confirmed.running, messages };
  }

  const reload = await run('systemctl', ['--user', 'daemon-reload']);
  if (reload.code !== 0) {
    return { ok: false, messages: [...messages, `systemctl daemon-reload failed: ${reload.stderr.trim()}`] };
  }
  if (!runAtLogin) {
    // A prior `install` left an enablement symlink; `start` alone would
    // leave it in place and the unit would keep starting at login. A
    // failure here has to stop us claiming otherwise.
    const disable = await run('systemctl', ['--user', 'disable', SYSTEMD_UNIT]);
    const notEnabled = /not (?:enabled|found)|No such file/i.test(`${disable.stderr} ${disable.stdout}`);
    if (disable.code !== 0 && !notEnabled) {
      return {
        ok: false,
        messages: [...messages, `Could not remove the login trigger: ${disable.stderr.trim() || disable.stdout.trim()}`],
      };
    }
  }
  const mark = await markStart(env);
  const enable = await run('systemctl', ['--user', ...(runAtLogin ? ['enable', '--now'] : ['start']), SYSTEMD_UNIT]);
  if (enable.code !== 0) {
    return { ok: false, messages: [...messages, `systemctl failed: ${enable.stderr.trim()}`] };
  }
  // `enable --now` and `start` both no-op on an already-active unit, so a
  // rerun would report the new argv as installed while the old process —
  // with the old config path — kept running. launchd needs no equivalent:
  // bootout + bootstrap replaces the job outright.
  const restart = await run('systemctl', ['--user', 'restart', SYSTEMD_UNIT]);
  if (restart.code !== 0) {
    return { ok: false, messages: [...messages, `systemctl restart failed: ${restart.stderr.trim() || restart.stdout.trim()}`] };
  }
  const confirmed = await confirmStarted(env, platform);
  if (confirmed.running !== true) {
    messages.push(...await notRunningMessages(env, platform, confirmed, mark));
  } else {
    messages.push(runAtLogin
      ? 'stratusd is running, and will start again when you log in.'
      : 'stratusd is running. It will not start automatically.');
  }
  if (runAtLogin) {
    messages.push('Note: a user service starts at login. `loginctl enable-linger` keeps it running on a machine you do not stay logged in to.');
  }
  return { ok: true, running: confirmed.running, messages };
};

export const uninstallService = async (env: ServiceEnvironment = {}): Promise<ServiceActionResult> => {
  const platform = servicePlatform(env);
  if (!platform) {
    return { ok: false, messages: [noServiceManager(env)] };
  }
  const loaded = await loadedUnit(env, platform);
  if (loaded.from === 'elsewhere') {
    return loadedElsewhere(env, loaded.path, 'uninstalling');
  }
  const unitPath = serviceUnitPath(env);
  const run = runnerFor(env);
  const stopped = platform === 'launchd'
    ? await run('launchctl', ['bootout', `gui/${uidOf(env)}/${SERVICE_LABEL}`])
    : await run('systemctl', ['--user', 'disable', '--now', SYSTEMD_UNIT]);
  // Removing the unit after a FAILED stop would strand a live daemon with
  // nothing left to stop it by, while telling the user it was shut down.
  // A job that was never loaded is not a failure — there is nothing to stop.
  const alreadyGone = /not (?:find|loaded)|No such process|could not find/i.test(`${stopped.stderr} ${stopped.stdout}`);
  if (stopped.code !== 0 && !alreadyGone) {
    return {
      ok: false,
      messages: [
        `Could not stop stratusd: ${stopped.stderr.trim() || stopped.stdout.trim()}`,
        `${unitPath} was left in place — removing it would leave the daemon running with nothing to stop it by.`,
      ],
    };
  }
  await rm(unitPath, { force: true });
  if (platform === 'systemd') {
    await run('systemctl', ['--user', 'daemon-reload']);
  }
  return { ok: true, messages: [`Removed ${unitPath}. stratusd is stopped and will not start at login.`] };
};

const startedResult = async (env: ServiceEnvironment, platform: ServicePlatform, mark: StartMark): Promise<ServiceActionResult> => {
  const confirmed = await confirmStarted(env, platform);
  return confirmed.running === true
    ? { ok: true, running: true, messages: ['stratusd started.'] }
    : { ok: true, running: confirmed.running, messages: await notRunningMessages(env, platform, confirmed, mark) };
};

export const startService = async (env: ServiceEnvironment = {}): Promise<ServiceActionResult> => {
  const platform = servicePlatform(env);
  if (!platform) {
    return { ok: false, messages: [noServiceManager(env)] };
  }
  const loaded = await loadedUnit(env, platform);
  if (loaded.from === 'elsewhere') {
    return loadedElsewhere(env, loaded.path, 'restarting');
  }
  const run = runnerFor(env);
  if (platform === 'systemd') {
    // Before the restart: the unit file on disk may not be the definition
    // the manager has loaded — a hand edit, or an update rolling back a
    // failed rewrite — and `restart` alone runs the loaded one. A failed
    // reload is therefore a failed start, not a footnote: a restart that
    // "succeeded" afterwards may be running definition the caller just
    // replaced, while reporting the file on disk was started.
    const reload = await run('systemctl', ['--user', 'daemon-reload']);
    if (reload.code !== 0) {
      return {
        ok: false,
        messages: [
          `systemctl daemon-reload failed: ${reload.stderr.trim() || reload.stdout.trim()}`,
          'Without it the manager may run a previously loaded unit definition, not the file on disk.',
        ],
      };
    }
    const mark = await markStart(env);
    const result = await run('systemctl', ['--user', 'restart', SYSTEMD_UNIT]);
    return result.code === 0
      ? startedResult(env, platform, mark)
      : { ok: false, messages: [`Could not start stratusd: ${result.stderr.trim() || result.stdout.trim()}`, 'Is it installed? Run `stratus service install`.'] };
  }

  // `stop` boots the job out of the domain entirely, and kickstart only
  // runs a job that is already there — so start after stop would fail
  // until something bootstrapped the plist again. Bootstrapping first
  // makes the documented stop/start pair work; it is expected to fail
  // when the job is still loaded, which is fine.
  const domain = `gui/${uidOf(env)}`;
  const mark = await markStart(env);
  await run('launchctl', ['bootstrap', domain, serviceUnitPath(env)]);
  // -k restarts a job that is already running, which is what "start"
  // means after a config change.
  const result = await run('launchctl', ['kickstart', '-k', `${domain}/${SERVICE_LABEL}`]);
  return result.code === 0
    ? startedResult(env, platform, mark)
    : { ok: false, messages: [`Could not start stratusd: ${result.stderr.trim() || result.stdout.trim()}`, 'Is it installed? Run `stratus service install`.'] };
};

export const stopService = async (env: ServiceEnvironment = {}): Promise<ServiceActionResult> => {
  const platform = servicePlatform(env);
  if (!platform) {
    return { ok: false, messages: [noServiceManager(env)] };
  }
  const loaded = await loadedUnit(env, platform);
  if (loaded.from === 'elsewhere') {
    return loadedElsewhere(env, loaded.path, 'stopping');
  }
  const run = runnerFor(env);
  // Asked before stopping, while the job is still there to ask about: a
  // unit installed with --no-login will NOT come back at the next login,
  // and telling someone it will leaves their agents offline indefinitely.
  const status = await readServiceStatus(env);
  const result = platform === 'launchd'
    ? await run('launchctl', ['bootout', `gui/${uidOf(env)}/${SERVICE_LABEL}`])
    : await run('systemctl', ['--user', 'stop', SYSTEMD_UNIT]);
  return result.code === 0
    ? {
        ok: true,
        messages: [status?.runAtLogin === undefined
          // The manager could not say, so neither can we — promising either
          // outcome is how agents end up offline while someone waits.
          ? 'stratusd stopped. Whether it starts again at login could not be determined — check `stratus service status`.'
          : status.runAtLogin
            ? 'stratusd stopped. It will start again at your next login unless you uninstall it.'
            : 'stratusd stopped. It will NOT start again on its own — run `stratus service start` when you want it back.'],
      }
    : { ok: false, messages: [`Could not stop stratusd: ${result.stderr.trim() || result.stdout.trim()}`] };
};
