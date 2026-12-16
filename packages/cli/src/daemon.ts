import { readFile } from 'node:fs/promises';
import {
  fileLockHeld,
  homeLockPath,
  updateLockPath,
  readNonEmptyString,
  readProcessEnv,
  readWorkingDirectory,
  gatewayInfoPath,
  gatewayTokenPath,
  withoutTrailingSlashes,
} from '@stratusagent/state';
import { packageInstalled } from './loaders.ts';
import { CLI_VERSION } from './npm.ts';
import { asSentence } from './io.ts';
import type { ServiceEnvironment } from './service.ts';

/**
 * How `serve`'s warning about a control API bound beyond loopback begins.
 * `doctor` reads it off the daemon's startup warnings by this prefix and shows
 * it as a note rather than a problem: the container image binds `0.0.0.0` on
 * purpose (its port is published on the host's loopback), and an operator who
 * binds a LAN or Tailscale address chose to, so neither should fail doctor.
 */
export const EXPOSED_API_WARNING_PREFIX = 'the control API binds ';

/** `serve`'s warning for an API bound to `host`, a non-loopback address. */
export const exposedApiWarning = (host: string): string =>
  `${EXPOSED_API_WARNING_PREFIX}${host}, so other machines can reach it unless a firewall or a container's `
  + 'port mapping stops them. Everything but the liveness check still needs the gateway token or a single-use link '
  + 'the daemon issued, and no Host name is checked. To keep it on this machine, bind '
  + '127.0.0.1 and reach it from elsewhere through a tunnel, with api.publicUrl set to the tunnel\'s address.';
import type { CliEnvironment } from './environment.ts';

/**
 * What brings back the token file of a daemon running without one. A
 * daemon reads its token, and writes one if there is none, only when it
 * starts, so only starting it again makes a new one.
 */
export const RESTART_FOR_TOKEN_ADVICE = 'A daemon writes its token when it starts, so start it again: '
  + '`stratus service stop` then `stratus service start`, or Ctrl+C where it runs and `stratus serve`. '
  + '`stratus restart` needs the token too.';

/**
 * No token was given and the home has no token file. `daemonRunning` when
 * a daemon holds this home all the same: the file went missing after it
 * started, and `stratus serve` would be refused.
 */
export class GatewayTokenMissingError extends Error {
  readonly daemonRunning: boolean;

  constructor(message: string, daemonRunning: boolean) {
    super(message);
    this.daemonRunning = daemonRunning;
  }
}

/**
 * The bearer token for a gateway: an explicit flag, the environment, or the
 * token file this machine's daemon wrote.
 *
 * The file is the normal case and the reason `--gateway` needs no ceremony
 * locally. It is not always right, though: a gateway reached through a tunnel
 * has its own token, which is what the flag and the variable are for.
 */
export const gatewayToken = async (
  env: CliEnvironment,
  explicit: string | undefined,
): Promise<string> => {
  const fromEnv = readNonEmptyString(readProcessEnv(env).STRATUS_GATEWAY_TOKEN);
  if (explicit || fromEnv) {
    return String(explicit ?? fromEnv);
  }
  const tokenPath = gatewayTokenPath(env);
  try {
    return (await readFile(tokenPath, 'utf8')).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
    // The home lock, not the update's: `stratus update` holds both while
    // the daemon is stopped.
    if (fileLockHeld(homeLockPath(env)) === true && fileLockHeld(updateLockPath(env)) !== true) {
      throw new GatewayTokenMissingError(
        `No gateway token: stratusd is running for this home, but ${tokenPath} is missing, `
        + `and neither --token nor STRATUS_GATEWAY_TOKEN was set. ${RESTART_FOR_TOKEN_ADVICE} `
        + 'For a remote gateway, pass its token instead.',
        true,
      );
    }
    throw new GatewayTokenMissingError(
      `No gateway token: ${tokenPath} does not exist, and neither --token nor STRATUS_GATEWAY_TOKEN was set. `
      + 'Start the daemon with `stratus serve` (or `stratus service install`) to create one, or pass the remote gateway\'s token.',
      false,
    );
  }
};

/** Builds the service view of the CLI environment (home, exec paths, runner). */
export const serviceEnvFor = (env: CliEnvironment): ServiceEnvironment => ({
  ...(env.homeDir !== undefined ? { homeDir: env.homeDir } : {}),
  cwd: readWorkingDirectory(env),
  // The shell this was typed in, so an injected processEnv (tests, the
  // control API) decides the unit's PATH rather than this process.
  ...(readProcessEnv(env).PATH !== undefined ? { path: String(readProcessEnv(env).PATH) } : {}),
  ...(env.serviceRunner !== undefined ? { run: env.serviceRunner } : {}),
  ...(env.serviceSleep !== undefined ? { sleep: env.serviceSleep } : {}),
  ...(env.servicePlatform !== undefined ? { platform: env.servicePlatform } : {}),
  ...(env.serviceSystemdBooted !== undefined ? { systemdBooted: env.serviceSystemdBooted } : {}),
});

/** Where a command aimed at "the running daemon" is pointed. */
interface RunningGatewayTarget {
  gateway?: string;
  token?: string;
}

/**
 * The control API base a command should talk to: `--gateway` when given,
 * else whatever daemon `~/.stratus/gateway.json` says is serving, else
 * nothing — the file is written when the API binds and removed when it
 * stops, so its absence means no daemon has said where it is.
 */
export const runningGatewayBase = async (env: CliEnvironment, target: RunningGatewayTarget): Promise<string | undefined> => {
  if (target.gateway) {
    return withoutTrailingSlashes(target.gateway);
  }
  const info = await readGatewayInfo(env);
  return info ? withoutTrailingSlashes(info.url) : undefined;
};

/**
 * How long a read from a daemon may take when its caller sets no limit.
 * A daemon that took the connection and never answers would otherwise
 * hold the command until fetch's own five-minute limit, saying nothing.
 */
const GATEWAY_READ_TIMEOUT_MS = 10_000;

/**
 * How long a change asked of a daemon may take when its caller sets no
 * limit. Longer than a read, since running out leaves the change neither
 * done nor undone as far as the command knows; every write route answers
 * at once on a daemon that is working. Without one, fetch's own
 * five-minute limit ends the wait and reads as a daemon that could not be
 * reached.
 */
const GATEWAY_WRITE_TIMEOUT_MS = 30_000;

/**
 * How long a roster reload may take. The daemon reloads its channels one
 * at a time and gives each up to 30 seconds (the gateway's
 * DEFAULT_CHANNEL_RELOAD_TIMEOUT_MS), so a write's usual limit would cut
 * off a reload that is only slow.
 */
const ROSTER_RELOAD_TIMEOUT_MS = 120_000;

/**
 * A control-API call that got no usable answer: no connection, no answer
 * in time, the token refused, or the request refused with the API's reason.
 * `message` is the whole sentence for a command that prints it on its own;
 * `reason` is only the cause, for a caller that writes its own sentence
 * around it, so the address and the advice are not said twice.
 */
export class GatewayCallError extends Error {
  readonly reason: string;
  /**
   * No answer came within the call's time limit. A POST may or may not
   * have done what it asked: the request may have landed and only the
   * answer been lost.
   */
  readonly timedOut: boolean;

  constructor(message: string, reason: string, timedOut = false) {
    super(message);
    this.reason = reason;
    this.timedOut = timedOut;
  }
}

/** One authenticated call to a daemon's control API, with the network and auth failures said plainly. */
export const callRunningGateway = async (
  env: CliEnvironment,
  target: RunningGatewayTarget,
  base: string,
  pathname: string,
  body?: Record<string, unknown>,
  method: 'GET' | 'POST' = 'POST',
  /**
   * Gives up on the call after this long: GATEWAY_READ_TIMEOUT_MS for a
   * GET and GATEWAY_WRITE_TIMEOUT_MS for a POST when none is given.
   */
  timeoutMs: number = method === 'GET' ? GATEWAY_READ_TIMEOUT_MS : GATEWAY_WRITE_TIMEOUT_MS,
): Promise<Response> => {
  const token = await gatewayToken(env, target.token);
  const fetchImpl = env.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch is unavailable, so this runtime cannot reach a daemon.');
  }
  let response: Response;
  try {
    response = await fetchImpl(`${base}${pathname}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      // A change may have landed with only its answer lost, so it is not
      // called undone; a read changed nothing, so that is not said of it.
      throw new GatewayCallError(
        `The gateway at ${base} did not answer within ${timeoutMs / 1000}s`
        + `${method === 'POST' ? ', so this may or may not have taken effect' : ''}. `
        + 'If stratusd is running there, it may be stuck or busy: `stratus logs` shows what it is doing.',
        `timed out after ${timeoutMs / 1000}s`,
        true,
      );
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new GatewayCallError(
      `Could not reach the gateway at ${base} (${detail}). `
      + 'Is stratusd running, and does it have @stratusagent/control-api installed?',
      detail,
    );
  }
  if (response.status === 403) {
    // A wrong token is a 401. The control API's own 403s are about the
    // request instead, like a Host it does not answer to (a tunnel with no
    // api.publicUrl), and its sentence says what to change. A 403 without
    // one came from something in front of it, and is read as before.
    const said = await apiErrorSentence(response);
    if (said !== undefined) {
      throw new GatewayCallError(`The gateway at ${base} refused this request: ${asSentence(said)}`, said);
    }
  }
  if (response.status === 401 || response.status === 403) {
    throw new GatewayCallError(
      `The gateway at ${base} rejected this token. Check --token, STRATUS_GATEWAY_TOKEN, or ~/.stratus/gateway-token.`,
      'it refused the token',
    );
  }
  return response;
};

/**
 * Why a call to a running daemon failed, for a warning that already names
 * the daemon and says what to do next: a GatewayCallError's bare reason, so
 * the address and the call's own advice are not said twice, else the
 * error's message, which may be the daemon's own sentence. Either way it
 * ends in a full stop, so an answer like `HTTP 500` does not run into the
 * caller's next sentence.
 */
export const gatewayFailureReason = (error: unknown): string => asSentence(
  error instanceof GatewayCallError ? error.reason : error instanceof Error ? error.message : String(error),
);

/** The control API's own sentence for a failure, if the answer carries one. */
const apiErrorSentence = async (response: Response): Promise<string | undefined> => {
  try {
    const payload = await response.json() as { error?: { message?: unknown } };
    const message = payload?.error?.message;
    return typeof message === 'string' && message.trim() !== '' ? message : undefined;
  } catch {
    // Not JSON: not the control API's answer.
    return undefined;
  }
};

/** The API's own sentence for a failure, or the status when it sent none. */
export const gatewayErrorMessage = async (response: Response): Promise<string> => (
  await apiErrorSentence(response) ?? `HTTP ${response.status}`
);

const CONTROL_API_PACKAGE = '@stratusagent/control-api';

/**
 * What is on this home when no daemon has published a control API.
 *
 * The discovery file appears only once a control API binds, and a daemon
 * from a plain `npm install -g @stratusagent/cli` has none: the package is
 * optional. That daemon still holds the home lock for its whole life, so
 * the lock, not the file, says whether one is running. `unknown` when this
 * process cannot read the lock, as in a sandboxed shell: no holder seen is
 * not no holder. `updating` when the holder is `stratus update` migrating
 * the home, with the daemon stopped until it finishes: it holds the same
 * lock, and its own beside it.
 */
export type UnpublishedDaemon =
  | { state: 'none' }
  | { state: 'without-api'; packageMissing: boolean }
  | { state: 'updating' }
  | { state: 'unknown' };

export const unpublishedDaemon = (env: CliEnvironment): UnpublishedDaemon => {
  const held = fileLockHeld(homeLockPath(env));
  if (held === undefined) {
    return { state: 'unknown' };
  }
  if (!held) {
    return { state: 'none' };
  }
  if (fileLockHeld(updateLockPath(env)) === true) {
    return { state: 'updating' };
  }
  return { state: 'without-api', packageMissing: !packageInstalled(CONTROL_API_PACKAGE, env) };
};

/** What to say while `stratus update` has the home. */
export const UPDATING_MESSAGE = '`stratus update` is migrating this home, and stratusd is stopped until it finishes. '
  + 'Try again once the update is done.';

/** Why a daemon holding the home cannot be asked anything, and what to do. */
export const withoutApiMessage = (packageMissing: boolean): string =>
  packageMissing
    ? `stratusd is running, but without a control API: ${CONTROL_API_PACKAGE} isn't installed, so commands that ask the daemon `
      + '(health, sessions, tasks, restart, dashboard) can\'t reach it. '
      + `Install it with \`npm install -g ${CONTROL_API_PACKAGE}@${CLI_VERSION}\`, then restart stratusd: `
      + '`stratus service stop` and `stratus service start`, or Ctrl+C where it runs and `stratus serve` again.'
    : 'stratusd is running but has not published a control API: it is still starting or restarting, '
      + 'or it runs with --no-api or api.enabled: false. Try again in a moment, or check `stratus logs`.';

/**
 * The error for a command that asks the running daemon and found no
 * discovery file: every such command says this, in these words. The home
 * lock tells a daemon running without a control API, and `stratus update`
 * holding the home, from no daemon at all. When this process can't read the
 * lock (a sandboxed shell), it says what the missing file could mean rather
 * than that nothing is running. `note` is a sentence about that one
 * command, added after the shared text.
 */
export const noRunningDaemonMessage = (env: CliEnvironment, note?: string): string => {
  const daemon = unpublishedDaemon(env);
  if (daemon.state === 'without-api') {
    return withoutApiMessage(daemon.packageMissing);
  }
  if (daemon.state === 'updating') {
    return UPDATING_MESSAGE;
  }
  const missing = daemon.state === 'none'
    ? 'stratusd is not running for this home'
    : `stratusd is not serving — ${gatewayInfoPath(env)} does not exist, so no daemon has said where it is `
      + '(none is running, or one is still starting, restarting, or running without a control API)';
  return `${missing}, and no --gateway was given. Start it with \`stratus serve\` or \`stratus service start\`.`
    + (note ? ` ${note}` : '');
};

/** What a running daemon published about itself, if one is running. */
interface GatewayInfo {
  url: string;
  pid?: number;
}

export const readGatewayInfo = async (env: CliEnvironment): Promise<GatewayInfo | undefined> => {
  try {
    const parsed = JSON.parse(await readFile(gatewayInfoPath(env), 'utf8')) as Partial<GatewayInfo>;
    return typeof parsed.url === 'string' ? { url: parsed.url, ...(parsed.pid ? { pid: parsed.pid } : {}) } : undefined;
  } catch {
    // No file, or one left behind by a daemon that died without cleaning up.
    // Either way there is nothing to talk to until the health check says so.
    return undefined;
  }
};

/**
 * How long a daemon on this machine gets to answer /health before it counts
 * as not answering. A busy daemon on loopback answers well inside it.
 */
const GATEWAY_PROBE_TIMEOUT_MS = 3_000;

/**
 * Whether something is actually answering there, as opposed to a stale file.
 * An address that takes the connection and never answers (a stuck daemon,
 * or a port something else now holds) is not answering, once
 * GATEWAY_PROBE_TIMEOUT_MS has passed.
 */
export const gatewayAnswering = async (
  env: CliEnvironment,
  base: string,
  fetchImpl: typeof fetch,
): Promise<boolean> => {
  try {
    const token = await gatewayToken(env, undefined);
    const response = await fetchImpl(`${base}/api/v1/health`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(GATEWAY_PROBE_TIMEOUT_MS),
    });
    return response.ok;
  } catch {
    return false;
  }
};

/**
 * Whether a process with this pid exists. EPERM is an answer — the process
 * is there, it is just not ours to signal.
 */
const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/**
 * The error for a home another daemon holds (see `claimHome` in
 * @stratusagent/gateway — the claim is what decides; this only says who).
 *
 * The discovery file names the holder when it has one to name: a daemon
 * that has bound its API. Read for the message alone, and only trusted as
 * far as a live pid — a daemon still starting has not written it, a
 * daemon draining its last turn has already removed it, and a SIGKILLed
 * one leaves it behind for the next pid to inherit. Not probed over HTTP:
 * a `STRATUS_GATEWAY_TOKEN` exported for some remote gateway would answer
 * 401 for the local one, and the claim needs no second opinion.
 */
/**
 * `stratus serve` refused because another daemon holds the home. Its own
 * type so `stratus dashboard` can tell "a daemon is there, wait for it to
 * publish" from "the daemon could not start".
 */
export class HomeHeldError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HomeHeldError';
  }
}

/**
 * Whether a daemon from before the lock existed is serving this home.
 *
 * Such a daemon — alive across an upgrade that did not stop it — never
 * took the claim, so the claim alone cannot see it. The discovery file it
 * published is its only trace, held to the two proofs the lock made
 * unnecessary for everything since: the pid it names is alive, and its
 * URL answers `/health` with this home's own token file — never the
 * `STRATUS_GATEWAY_TOKEN` override, which names some other gateway and
 * would make a live daemon read as absent. A stale file fails either
 * proof and refuses nothing.
 */
export const legacyDaemonServing = async (env: CliEnvironment): Promise<boolean> => {
  const info = await readGatewayInfo(env);
  if (info?.pid === undefined || info.pid === process.pid || !processAlive(info.pid)) {
    return false;
  }
  const fetchImpl = env.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return false;
  }
  try {
    const token = (await readFile(gatewayTokenPath(env), 'utf8')).trim();
    const response = await fetchImpl(`${info.url}/api/v1/health`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(2_000),
    });
    return response.ok;
  } catch {
    return false;
  }
};

export const describeHeldHome = async (env: CliEnvironment): Promise<string> => {
  const info = await readGatewayInfo(env);
  const holder = info?.pid !== undefined && processAlive(info.pid)
    ? ` (pid ${info.pid}, ${info.url})`
    : ' — one that is still starting, or still draining its last turns';
  return `stratusd is already running for this home${holder}. Two daemons on one ~/.stratus `
    + 'would each fire the other\'s schedules and re-ask its approvals. Stop it first: `stratus service stop` '
    + 'if it is the installed service, otherwise Ctrl+C where it runs — and let it finish; it holds the home until '
    + 'its last turn is written.';
};

/** What a running daemon said each channel did with a reload; see `reloadRunningDaemonChannels`. */
export interface DaemonChannelReload {
  base: string;
  channels: Array<{ name: string; outcome: string; reason?: string }>;
}

/**
 * After channel secrets were stored or removed: if a daemon says it is
 * running, reload its roster, which reloads every channel that can,
 * and return what each did. Undefined when no daemon says so, so the
 * caller keeps its own line about the next start. A daemon that answers
 * with an error gives a warning, never a failure: the secret is stored
 * either way.
 */
export const reloadRunningDaemonChannels = async (
  env: CliEnvironment,
): Promise<DaemonChannelReload | { warning: string } | undefined> => {
  const info = await readGatewayInfo(env);
  if (!info) {
    return undefined;
  }
  const base = withoutTrailingSlashes(info.url);
  try {
    const response = await callRunningGateway(env, {}, base, '/api/v1/roster/reload', undefined, 'POST', ROSTER_RELOAD_TIMEOUT_MS);
    if (!response.ok) {
      throw new Error(await gatewayErrorMessage(response));
    }
    const { channels } = await response.json() as { channels?: unknown };
    // A daemon from before reloadable channels answers with no list: it
    // reloads nothing, so it reads secrets at its next start.
    return {
      base,
      channels: Array.isArray(channels)
        ? channels.filter((entry): entry is { name: string; outcome: string; reason?: string } =>
          typeof entry === 'object' && entry !== null && typeof (entry as { name?: unknown }).name === 'string'
          && typeof (entry as { outcome?: unknown }).outcome === 'string')
        : [],
    };
  } catch (error) {
    return {
      warning: `${gatewayInfoPath(env)} names a daemon at ${base}, but `
        + (error instanceof GatewayCallError && error.timedOut
          // It may have reloaded with only the answer lost; a restart
          // applies the change either way.
          ? `its reload ${error.reason}, so it may or may not have picked this up.`
          : `it did not reload: ${gatewayFailureReason(error)}`)
        + ' If it is running, apply this with: stratus restart',
    };
  }
};

/** Whether `kind` picked up a reload, as one line for the operator. */
export const channelReloadLine = (reload: DaemonChannelReload, kind: string): string => {
  // Every adapter of the kind, since two can carry disjoint agents of one
  // kind: it applies now only if each of them reloaded.
  const entries = reload.channels.filter((channel) => channel.name === kind);
  const entry = entries.find((channel) => channel.outcome !== 'reloaded') ?? entries[0];
  if (entry?.outcome === 'reloaded') {
    return `The running daemon (${reload.base}) reloaded ${kind}, so this applies now, with no restart. \`stratus logs\` shows each app as it connects.`;
  }
  if (entry?.outcome === 'still-reloading') {
    return `The running daemon (${reload.base}) is still reloading ${kind}; \`stratus logs\` shows when it's done, and \`stratus restart\` applies it if it doesn't finish.`;
  }
  if (entry?.outcome === 'failed') {
    return `The running daemon (${reload.base}) could not reload ${kind}${entry.reason ? ` (${entry.reason})` : ''}, so this applies at its next start: \`stratus restart\`.`;
  }
  return `The running daemon (${reload.base}) doesn't reload ${kind}, so this applies at its next start: \`stratus restart\`.`;
};
