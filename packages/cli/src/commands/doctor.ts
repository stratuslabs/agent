import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  agentsDirPath,
  AGENTS_FOLDER_RECORD,
  planAgentsHome,
  defaultApiKeyEnvName,
  globalConfigPath,
  selectedConfigFile,
  loadChannelCredentials,
  loadCredentials,
  loadRosterSouls,
  loadSoulFile,
  bindsLoopback,
  isSignedInRuntime,
  parseProviderName,
  readNonEmptyString,
  readProcessEnv,
  readWorkingDirectory,
  soulLocation,
  DEFAULT_CONFIG_FILENAME,
  ignoredConfigKeys,
  ConfigFileError,
  loadConfigFile,
  parseConfigText,
  resolveAgentPrincipals,
  trustedConfigError,
  gatewayInfoPath,
  gatewayTokenPath,
  resolveRuntimeConfig as resolveStateRuntimeConfig,
  signedInProviders,
  CREDENTIAL_PROVIDER_NAMES,
  chatgptSignInLocation,
  describeChatGPTSignIn,
  openChatGPTSignInFile,
  type ChatGPTSignInSummary,
  type CredentialProviderName,
  type RosterEntry,
  type RuntimeConfig,
  type StratusConfigFile,
  ignoredUntrustedConfigKeys,
  legacyWorkspacesDirPath,
  surveyLegacyWorkspaces,
  type LegacyWorkspaceState,
  quoteShellArg,
  verifyProviderKey,
  probeProviderModel,
  withoutTrailingSlashes,
} from '@stratusagent/state';
import { escapeControlCharacters } from '@stratusagent/core';
import { homebrewNodeLink, readServiceCommand, readServiceStatus, recentServiceOutput, type ServiceEnvironment } from '../service.ts';
import { callRunningGateway, EXPOSED_API_WARNING_PREFIX, GatewayCallError, gatewayErrorMessage, RESTART_FOR_TOKEN_ADVICE, serviceEnvFor, unpublishedDaemon } from '../daemon.ts';
import { configDigest } from '../config-digest.ts';
import type { CliStreams, CliEnvironment } from '../environment.ts';
import { writeLine, writeWarning, pathExists } from '../io.ts';
import { ignoredConfigRemedy } from '../runtime.ts';
import { loadSlackAdapter } from '../loaders.ts';
import { companionsBehindMessage, readCompanions } from '../companions.ts';
import { providerPackagesMissingMessage, missingProviderPackages } from '../provider-packages.ts';
import { CLI_VERSION } from '../npm.ts';
import type { ParsedDoctorCommand } from '../parse.ts';
import { loadServeApprovals, loadServePrincipals } from '../trusted-config.ts';
import { describeUnmatchablePeople } from '../approvals.ts';

export interface DoctorKeyCheck {
  provider: CredentialProviderName;
  role: 'default' | 'fallback';
  status: 'accepted' | 'rejected' | 'unreachable' | 'not checked';
  detail?: string;
  /**
   * Once the key is accepted: what the run's model said to a one-token call.
   * `refused` is the provider declining it (unknown model, no credit);
   * `no answer` is offline, rate-limited or overloaded and judges nothing.
   */
  model?: { id: string; status: 'answered' | 'refused' | 'no answer' | 'not checked'; detail?: string };
}

/** The key and endpoint a run would send, or why there is none to check. */
const keyToCheck = (
  provider: CredentialProviderName,
  runtime: { apiKey?: string; authToken?: string; baseUrl?: string },
): { key: string; baseUrl?: string } | { skip: string } => {
  if (runtime.apiKey) {
    // codex verifies against OpenAI's default endpoint; its baseUrl is not a key endpoint.
    return { key: runtime.apiKey, ...(provider !== 'codex' && runtime.baseUrl ? { baseUrl: runtime.baseUrl } : {}) };
  }
  if (runtime.authToken || provider === 'codex') {
    return { skip: 'subscription sign-in, which has no key to check' };
  }
  return { skip: 'no key' };
};

/** A provider's models list or a one-token reply comes back in seconds; past this, doctor reports no answer instead of hanging. */
const KEY_CHECK_TIMEOUT_MS = 10_000;

/**
 * `fetchImpl` with a deadline. The signal stops a real request; the race
 * also covers a transport that ignores it, so doctor always finishes.
 */
const withDeadline = (fetchImpl: typeof fetch): typeof fetch => (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`no answer within ${KEY_CHECK_TIMEOUT_MS / 1000}s`));
    }, KEY_CHECK_TIMEOUT_MS);
  });
  try {
    const response = await Promise.race([fetchImpl(input, { ...init, signal: controller.signal }), expired]);
    // Read the body under the same deadline, so a reply that stalls
    // mid-body cannot hang doctor either.
    const body = await Promise.race([response.text(), expired]);
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  } finally {
    clearTimeout(timer);
  }
}) as typeof fetch;

/**
 * `--live`: the one part of doctor that leaves the machine. Each provider a
 * run consults is asked whether it accepts the key that run would send —
 * the same free models-list call setup makes when the key is entered. An
 * accepted key is then used for a one-token call to the run's model, which
 * catches an unknown model or an account the provider will not bill. Only
 * a refusal is a problem: no answer says nothing about the key or model.
 */
const checkKeys = async (
  resolved: RuntimeConfig,
  env: CliEnvironment,
  problems: string[],
): Promise<DoctorKeyCheck[]> => {
  type Target = { provider: CredentialProviderName; role: DoctorKeyCheck['role']; model: string; runtime: { apiKey?: string; authToken?: string; baseUrl?: string } };
  const targets: Target[] = [];
  if (isSignedInRuntime(resolved)) {
    targets.push({ provider: resolved.provider, role: 'default', model: resolved.model, runtime: resolved as Target['runtime'] });
  }
  const fallback = resolved.provider !== 'demo' ? resolved.fallback : undefined;
  if (fallback && (CREDENTIAL_PROVIDER_NAMES as readonly string[]).includes(fallback.provider)) {
    targets.push({ provider: fallback.provider as CredentialProviderName, role: 'fallback', model: fallback.model, runtime: fallback });
  }
  const fetchImpl = withDeadline(env.fetch ?? globalThis.fetch);
  const checks: DoctorKeyCheck[] = [];
  for (const target of targets) {
    const plan = keyToCheck(target.provider, target.runtime);
    if ('skip' in plan) {
      checks.push({ provider: target.provider, role: target.role, status: 'not checked', detail: plan.skip });
      continue;
    }
    const verdict = await verifyProviderKey(target.provider, plan.key, plan.baseUrl, fetchImpl);
    const status = verdict.status === 'ok' ? 'accepted' : verdict.status;
    const check: DoctorKeyCheck = { provider: target.provider, role: target.role, status, ...(verdict.detail ? { detail: verdict.detail } : {}) };
    checks.push(check);
    if (status === 'accepted') {
      if (target.provider === 'codex') {
        check.model = { id: target.model, status: 'not checked', detail: 'codex runs it through its own harness' };
      } else {
        const reply = await probeProviderModel(target.provider, plan.key, target.model, plan.baseUrl, fetchImpl);
        check.model = { id: target.model, status: reply.status, ...(reply.detail ? { detail: reply.detail } : {}) };
        if (reply.status === 'refused') {
          problems.push(
            `${target.provider} accepted the key but would not run ${target.model} (${reply.detail ?? 'refused'}), so every such run fails. `
            + 'Choose a model the account can use with `stratus setup` → Model, or check the account\'s billing.',
          );
        }
      }
    }
    if (status === 'rejected') {
      problems.push(
        `${target.provider} refused the key ${target.role === 'default' ? 'your runs' : 'fallback runs'} send (${verdict.detail ?? 'auth failed'}), so every such run fails. `
        + 'Sign in again with `stratus setup` → Providers, or fix the environment variable that supplies it.',
      );
    }
  }
  return checks;
};

/** One resolved setting, with the thing that decided it. */
interface DoctorSetting {
  value: string;
  source: string;
}

export interface DoctorReport {
  configInUse?: string;
  /** Config files that exist but lost to `configInUse`, nearest first. */
  configShadowed: string[];
  /** The project config discovery passed over because it can't be read or parsed. */
  configSkipped?: string;
  provider: DoctorSetting;
  model?: DoctorSetting;
  soul?: DoctorSetting;
  /**
   * Set instead of `soul` when the config in use can't be used and nothing
   * that outranks it names a soul: which default soul a run would use is
   * unknown, not unset. Says which file and what is wrong with it.
   */
  soulUnknown?: string;
  agent?: string;
  /** The model a failing run retries on, when one is configured. */
  fallback?: { provider: string; model: string };
  signIns: Array<{ provider: CredentialProviderName | 'chatgpt'; status: string }>;
  /**
   * With `--live` only: what each provider a run uses said about its key.
   * `accepted`/`rejected` are the provider's answer; `unreachable` means no
   * answer (offline, or an endpoint with no key check); `not checked` is a
   * sign-in with no key to send, such as a subscription.
   */
  keyChecks?: DoctorKeyCheck[];
  slackAgents: string[];
  slackPackageInstalled: boolean;
  rosterCount: number;
  /**
   * The visible folder souls and workspaces live in (`~/Agents`, or
   * `~/Stratus` when `~/Agents` belongs to something else, or what
   * `STRATUS_AGENTS_DIR` names), as `planAgentsHome` decides it for `serve`
   * too. `claimed` is false for a folder the next start would create.
   * Absent when there is none, with the reason.
   */
  agentsFolder?: { path: string; claimed: boolean; pending: number } | { reason: string };
  /** The running daemon, as it reports itself. */
  daemon: DoctorDaemon;
  problems: string[];
}

/**
 * The daemon is asked rather than inferred: it read its config once, at
 * start, and runs on that until it restarts, so the file being healthy now
 * says nothing about the process. A real install had doctor report "No
 * problems found" while the daemon ran with no plugins and no soul.
 */
export type DoctorDaemon =
  /**
   * No control API published and nothing holds the home. `lockUnreadable`
   * when this process may not read the home lock (a sandboxed shell), so
   * a daemon may be there after all.
   */
  | { state: 'no-api'; lockUnreadable?: true }
  /**
   * Holding the home with no control API published: the package is not
   * installed (`packageMissing`), or the daemon is starting, restarting, or
   * runs with the API off.
   */
  | { state: 'without-api'; packageMissing: boolean }
  /** `stratus update` holds the home to migrate it; the daemon is stopped until it finishes. */
  | { state: 'updating' }
  /**
   * Published an address doctor got no answer from. `tokenUnreadable` when
   * doctor could not read the home's token file, so it never asked.
   */
  | { state: 'unreachable'; url: string; tokenUnreadable?: true }
  | {
    state: 'running';
    url: string;
    version?: string;
    startedAt?: string;
    configPath?: string;
    exposedOn?: string;
    /**
     * Each agent the daemon serves, with the provider and model it reports
     * for it. Under serve a soul's provider pin outranks the daemon's
     * environment, so this can differ from what a `stratus run` here would
     * use. Absent for a daemon that does not list its agents.
     */
    agents?: DaemonAgent[];
  };

/** One agent a running daemon serves; `provider` is absent when it did not say. */
export interface DaemonAgent {
  id: string;
  name: string;
  default: boolean;
  provider?: string;
  model?: string;
}

/** Long enough for a busy daemon on loopback, short enough that doctor never hangs on a wedged one. */
const DAEMON_TIMEOUT_MS = 3_000;

interface DaemonHealth {
  ok?: boolean;
  version?: string;
  startedAt?: string;
  startup?: { warnings?: unknown; configs?: unknown };
  intake?: { paused?: unknown; unreadable?: unknown };
  agents?: unknown;
}

const VALUE_TYPE_PHRASE = {
  object: 'an object',
  array: 'an array',
  number: 'a number',
  string: 'a string',
  'empty string': 'an empty string',
  boolean: 'true or false',
  null: 'null',
} as const;

/**
 * Keys the config carries that loading leaves unused (#843): one the loader
 * drops for its type, and one it never reads. Each is named by key and JSON
 * type, never by value, since a value can be a secret pasted in the wrong
 * place. The file is read again rather than threaded out of
 * `loadConfigFile`, whose result is the resolved config; if it changed in
 * between, this describes it as it is now.
 */
const ignoredConfigKeyProblems = async (configPath: string): Promise<string[]> => {
  let parsed: unknown;
  try {
    parsed = parseConfigText(await readFile(configPath, 'utf8'));
  } catch {
    return [];
  }
  const problems: string[] = [];
  const unknown: string[] = [];
  for (const entry of ignoredConfigKeys(parsed, configPath)) {
    if (entry.reason === 'unknown') {
      unknown.push(JSON.stringify(entry.key));
    } else {
      problems.push(
        `${configPath} sets ${JSON.stringify(entry.key)} to ${VALUE_TYPE_PHRASE[entry.valueType]}, but Stratus doesn't accept that value there, `
        + 'so it is ignored and runs go on as if it were not set.',
      );
    }
  }
  if (unknown.length === 1) {
    problems.push(`${configPath} has a key Stratus doesn't read: ${unknown[0]}. It does nothing, so check its spelling or remove it.`);
  } else if (unknown.length > 1) {
    problems.push(`${configPath} has keys Stratus doesn't read: ${unknown.join(', ')}. They do nothing, so check their spelling or remove them.`);
  }
  return problems;
};

/**
 * How the gateway begins every intake warning it logs at start (an intake
 * file it could not read, so it started paused). Unlike the rest of the
 * start, that one is repaired live: resuming intake rewrites the file, and
 * a restart would only read the same broken one and pause again.
 */
const INTAKE_WARNING_PREFIX = 'intake: ';
/**
 * How the gateway's start-up line for an empty roster begins. Judged by what
 * the daemon serves now (`agents` in /health), not by the files: making an
 * agent does not reload a running daemon, so a soul on disk can still leave
 * it serving nobody. Once it serves one the line is history.
 */
const NO_AGENTS_WARNING_PREFIX = 'no agents yet: ';

/** The agents a daemon's /health lists, keeping only well-formed entries; undefined when it lists none at all. */
const servedAgents = (raw: unknown): DaemonAgent[] | undefined =>
  Array.isArray(raw)
    ? raw.flatMap((entry) => {
        const { id, name, default: isDefault, runsOn } = (entry ?? {}) as { id?: unknown; name?: unknown; default?: unknown; runsOn?: unknown };
        if (typeof id !== 'string') {
          return [];
        }
        const { provider, model } = (runsOn ?? {}) as { provider?: unknown; model?: unknown };
        return [{
          id,
          name: typeof name === 'string' ? name : id,
          default: isDefault === true,
          ...(typeof provider === 'string' ? { provider } : {}),
          ...(typeof provider === 'string' && typeof model === 'string' ? { model } : {}),
        }];
      })
    : undefined;

/** What a daemon's /health said about each config file at start, keeping only well-formed entries. */
const startedConfigs = (raw: unknown): Array<{ path: string; sha256: string | null }> =>
  Array.isArray(raw)
    ? raw.flatMap((entry) => {
        const { path: file, sha256 } = (entry ?? {}) as { path?: unknown; sha256?: unknown };
        return typeof file === 'string' && (typeof sha256 === 'string' || sha256 === null) ? [{ path: file, sha256 }] : [];
      })
    : [];

const inspectDaemon = async (env: CliEnvironment, problems: string[], agentsOnDisk: boolean): Promise<DoctorDaemon> => {
  // Read here rather than through readGatewayInfo, which folds a damaged
  // file into "none": only a missing file is the benign case.
  const infoPath = gatewayInfoPath(env);
  let raw: string;
  try {
    raw = await readFile(infoPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      // Information, not a problem: `stratus run` needs no daemon, and a
      // daemon with no control API publishes no file either. The home lock
      // tells those apart, since a daemon holds it from start to exit.
      const unpublished = unpublishedDaemon(env);
      return unpublished.state === 'without-api'
        ? { state: 'without-api', packageMissing: unpublished.packageMissing }
        : unpublished.state === 'updating'
          ? { state: 'updating' }
          : unpublished.state === 'unknown' ? { state: 'no-api', lockUnreadable: true } : { state: 'no-api' };
    }
    problems.push(`${infoPath} cannot be read (${(error as Error).message}), so doctor cannot find the running daemon. Check its permissions, or remove it and \`stratus restart\`.`);
    return { state: 'no-api' };
  }
  let url: string | undefined;
  try {
    const parsed = JSON.parse(raw) as { url?: unknown };
    url = typeof parsed.url === 'string' ? parsed.url : undefined;
  } catch {
    url = undefined;
  }
  if (url === undefined) {
    problems.push(`${infoPath} is damaged (no daemon address in it), so no command can find the running daemon. Run \`stratus restart\` to have it written again.`);
    return { state: 'no-api' };
  }
  url = withoutTrailingSlashes(url);

  // The token this machine's daemon wrote, never STRATUS_GATEWAY_TOKEN:
  // that names a remote gateway, and the address here is the local one.
  // Read apart from the call, since without it the daemon was never asked:
  // "did not answer" would send someone after a dead daemon.
  const tokenPath = gatewayTokenPath(env);
  let token: string;
  try {
    token = (await readFile(tokenPath, 'utf8')).trim();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const notAsked = 'so doctor could not ask it anything.';
    problems.push(code === 'ENOENT'
      ? `A daemon published ${url} in ${infoPath}, but ${tokenPath} is missing, ${notAsked} ${RESTART_FOR_TOKEN_ADVICE}`
      // A start would not mend this one: the daemon fails reading it too.
      : `A daemon published ${url} in ${infoPath}, but ${tokenPath} cannot be read `
        + `(${code ?? (error instanceof Error ? error.message : String(error))}), ${notAsked} `
        + 'Check its owner and permissions: it should be a file the user the daemon runs as can read.');
    return { state: 'unreachable', url, tokenUnreadable: true };
  }

  let health: DaemonHealth;
  try {
    const response = await callRunningGateway(env, { token }, url, '/api/v1/health', undefined, 'GET', DAEMON_TIMEOUT_MS);
    if (!response.ok) {
      throw new Error(await gatewayErrorMessage(response));
    }
    health = await response.json() as DaemonHealth;
    // Anything else answering 200 on a reused port is not this daemon.
    if (health?.ok !== true) {
      throw new Error('the answer was not a Stratus health response');
    }
  } catch (error) {
    // Only the cause: the call's own sentence would say the address again
    // and give advice meant for other commands.
    const reason = error instanceof GatewayCallError
      ? error.reason
      : error instanceof Error ? error.message : String(error);
    problems.push(
      `A daemon published ${url} in ${infoPath} but did not answer /health `
      + `(${reason}). If one is running, check \`stratus logs\`; `
      + 'if none is, the file is left over from one that did not stop cleanly.',
    );
    return { state: 'unreachable', url };
  }

  // A daemon from before `startup` existed reports none; nothing to compare.
  const startup = health.startup;
  const warnings = Array.isArray(startup?.warnings)
    ? startup.warnings.filter((line): line is string => typeof line === 'string')
    : [];
  // The pause an unreadable file started is over once intake was resumed,
  // or paused again (a pause writes a good file), even if a later pause is
  // still on. A daemon that reports no intake state, or does not say which
  // pause this is, gives no evidence either way, so the warning stays.
  const intake = health.intake;
  const startupPauseOver = intake?.paused === false || (intake?.paused === true && intake.unreadable === false);
  for (const line of warnings) {
    // Quoted into a sentence of doctor's own, so it stays on one line: a
    // start warning can carry a skill's requires: entry or a plugin's
    // error text, and a line break in it would add a line to the report
    // that doctor never wrote.
    const quoted = escapeControlCharacters(line);
    // A note under Daemon, not a problem: see EXPOSED_API_WARNING_PREFIX.
    if (line.startsWith(EXPOSED_API_WARNING_PREFIX)) {
      continue;
    }
    if (line.startsWith(NO_AGENTS_WARNING_PREFIX)) {
      // This build always reports the agents it serves; a daemon that
      // printed this line is this build.
      const served = Array.isArray(health.agents) ? health.agents.length : 0;
      if (served === 0) {
        problems.push(agentsOnDisk
          ? 'The running daemon started with no agents and has not loaded any since. '
            + 'Run `stratus restart` so it serves the ones you made.'
          : 'No agents yet, so the running daemon fails every turn it is handed. '
            + 'Create one with `stratus setup` or `stratus agent new`.');
      }
      continue;
    }
    if (line.startsWith(INTAKE_WARNING_PREFIX)) {
      if (!startupPauseOver) {
        problems.push(
          `The running daemon started with intake paused and is still refusing new work: ${escapeControlCharacters(line.slice(INTAKE_WARNING_PREFIX.length))} `
          + 'Resume it with PUT /api/v1/intake {"paused": false}; a restart reads the same file and pauses again.',
        );
      }
      continue;
    }
    problems.push(`The running daemon warned at start: ${quoted}. It runs on what it loaded until \`stratus restart\`.`);
  }
  const configs = startedConfigs(startup?.configs);
  const current = await Promise.all(configs.map(async (file) => (await configDigest(file.path)) ?? null));
  // The file each turn resolves its runtime from now: the first one there.
  // A file behind it (a global config behind a project one) feeds only the
  // daemon-level blocks, so a change to it never reaches a turn.
  const activeIndex = current.findIndex((digest) => digest !== null);
  // A turn that cannot load it keeps the daemon's last known-good config.
  const activeLoads = activeIndex >= 0
    ? await loadConfigFile(configs[activeIndex]!.path).then(() => true, () => false)
    : false;
  configs.forEach((file, index) => {
    const now = current[index];
    if (now === file.sha256) {
      return;
    }
    // Runtime settings are re-resolved on every turn, discovery included;
    // daemon-level ones only at start. Which of those a change touched is
    // not knowable from a digest, so the message says which part a restart
    // is for rather than guessing.
    const restart = 'Daemon-level settings (plugins, executor, memory store, Slack, approvals, principals, turn limits, control API) stay as they were until `stratus restart`.';
    const split = index !== activeIndex
      ? restart
      : activeLoads
        ? `Runtime settings (provider, model, system prompt and the rest of the runtime config) follow it from the next turn. ${restart}`
        : `It does not load, so turns keep the last config that did; fix it first. ${restart}`;
    if (file.sha256 === null) {
      problems.push(`${file.path} appeared after the daemon started. ${split}`);
    } else if (now === null) {
      problems.push(`${file.path}, which the running daemon read at start, is gone or unreadable. ${split}`);
    } else {
      problems.push(`${file.path} changed since the daemon started. ${split}`);
    }
  });
  const configPath = configs.find((file) => file.sha256 !== null)?.path;
  // The host it published, resolved as `listen` resolved it (a URL brackets
  // an IPv6 address; `listen` is given it bare).
  const bound = URL.parse(url)?.hostname;
  const exposedOn = bound !== undefined && !(await bindsLoopback(bound.replace(/^\[(.*)\]$/, '$1'))) ? bound : undefined;
  const agents = servedAgents(health.agents);
  return {
    state: 'running',
    url,
    ...(exposedOn !== undefined ? { exposedOn } : {}),
    ...(typeof health.version === 'string' ? { version: health.version } : {}),
    ...(typeof health.startedAt === 'string' ? { startedAt: health.startedAt } : {}),
    ...(configPath !== undefined ? { configPath } : {}),
    ...(agents !== undefined ? { agents } : {}),
  };
};

/**
 * Minutes, in UTC, as doctor prints an expiry: `2026-11-13 03:00 UTC`. Split
 * at the `T`, since a year past 9999 is written `+010000`.
 */
const utcMinute = (epochMs: number): string => {
  const [date, time] = new Date(epochMs).toISOString().split('T');
  return `${date} ${String(time).slice(0, 5)} UTC`;
};

/**
 * The chatgpt Sign-ins line: whose sign-in, whether it may use the plan,
 * and when the access token runs out. A run renews an expired access token
 * on the refresh token, so expiry alone is not a problem.
 */
const chatgptSignInLine = (signIn: ChatGPTSignInSummary, now: number): string => {
  if (signIn.status === 'none') {
    return signIn.account === undefined ? 'not signed in' : `signed out (${signIn.account})`;
  }
  const who = `ChatGPT sign-in (${signIn.account})`;
  if (signIn.status === 'plan_usage_not_granted') {
    return `${who} without plan usage, so no run can use it`;
  }
  if (signIn.expiresAt === undefined) {
    return `${who}, plan usage allowed`;
  }
  return signIn.expiresAt > now
    ? `${who}, plan usage allowed; access token valid until ${utcMinute(signIn.expiresAt)}, renewed as it runs out`
    : `${who}, plan usage allowed; access token expired ${utcMinute(signIn.expiresAt)}, the next run renews it`;
};

/**
 * How one problem goes on over lines of its own (the service-down
 * problem's log excerpt): the only line break doctor's text output keeps
 * inside a problem. Everything between these breaks is spelled out.
 */
const PROBLEM_CONTINUATION = '\n    ';

/**
 * An installed service the manager says is stopped, with why and the end of
 * what it wrote, as one finding. Undefined when there is no unit (a daemon
 * run by hand, or none at all, is not a fault) or when the manager did not
 * answer, which is not the same as saying it stopped.
 */
const serviceDownProblem = async (env: ServiceEnvironment): Promise<string | undefined> => {
  const status = await readServiceStatus(env);
  if (status === undefined || !status.installed || status.running !== false) {
    return undefined;
  }
  const manager = status.platform === 'launchd' ? 'launchd' : 'systemd';
  const reason = status.reason ?? (manager === 'launchd' ? 'launchd has the job loaded but not running.' : 'systemd reports the unit inactive.');
  return [
    `The stratusd service is installed (${status.unitPath}), but ${manager} says it is not running. ${reason}`,
    ...await recentServiceOutput(env, status.platform),
    // Some reasons already end with it.
    ...(reason.includes('`stratus service start`') ? [] : ['`stratus service start` starts it again, and says why if it fails.']),
  ].join(PROBLEM_CONTINUATION);
};

/**
 * `stratus doctor` — what a run would resolve to right now, and which file
 * or variable decided each part. Every "why is it using X" question needs
 * the precedence chain, and reading it out of the source is not something
 * anyone should have to do.
 */
export const collectDoctorReport = async (
  command: ParsedDoctorCommand,
  warn: (message: string) => void,
  env: CliEnvironment = {},
): Promise<DoctorReport> => {
  const processEnv = readProcessEnv(env);
  const cwd = readWorkingDirectory(env);
  const problems: string[] = [];

  // Config discovery, spelled out rather than delegated: doctor has to
  // report the files that LOST as well as the one in use, which is the
  // whole point when a stray project config is the answer.
  // Which of the two named it, not just that one did: telling someone to
  // fix STRATUS_CONFIG when --config is what is set leaves the real
  // override in place — the same mistake as provider and key attribution,
  // in the one place a typo is most likely.
  const selected = selectedConfigFile(command.configPath !== undefined ? { configPath: command.configPath } : {}, env);
  const candidates = selected
    ? [{ path: selected.path, label: selected.source }]
    : [
        { path: path.join(cwd, DEFAULT_CONFIG_FILENAME), label: 'project' },
        { path: globalConfigPath(env), label: 'global' },
      ];
  const present: Array<{ path: string; label: string }> = [];
  let unreadable: { path: string; label: string } | undefined;
  // A file --config or STRATUS_CONFIG names that is not there. A real run
  // loads it and stops, so like an unreadable one it is the config in use,
  // not the built-in defaults, and nothing past it resolves.
  let missingNamed: { path: string; label: string } | undefined;
  // A project file that won't load, which discovery passes over for the
  // next candidate (`discoverConfigLocation`): it is not the config in use.
  let skippedProject: { path: string; reason: string } | undefined;
  for (const candidate of candidates) {
    if (candidate.label === 'project') {
      try {
        await loadConfigFile(candidate.path);
        present.push(candidate);
      } catch (error) {
        if ((error as ConfigFileError).code !== 'ENOENT') {
          const reason = error instanceof ConfigFileError
            ? error.reason
            : error instanceof Error ? error.message : String(error);
          skippedProject = { path: candidate.path, reason };
        }
      }
      continue;
    }
    try {
      await readFile(candidate.path, 'utf8');
      present.push(candidate);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && present.length > 0) {
        // Discovery stopped at the project file, which loaded, so a run
        // started here never reads this one: it is neither the config in
        // use nor a reason runs fail. Serve does read it, for approvers,
        // and its refusal to start is reported below.
        continue;
      }
      if (code !== 'ENOENT') {
        // resolveConfigLocation throws here rather than trying the next
        // candidate, so discovery stops: a lower-priority file that a real
        // run never reaches must not be reported as the config in use.
        unreadable = candidate;
        problems.push(`${candidate.path} exists but cannot be read (${new ConfigFileError(candidate.path, error).reason}). Every run fails here — discovery never reaches a lower-priority config.`);
        break;
      }
      if (selected) {
        // Discovery treats a missing candidate as "try the next one", but
        // an explicitly named config has no next one: a real run calls
        // loadConfigFile on it and fails. Reporting built-in defaults here
        // would describe a run that cannot happen, and hide the typo.
        missingNamed = candidate;
        problems.push(
          `${candidate.path} does not exist, but ${candidate.label} names it — every run with this setting fails. `
          + 'Fix the path, or drop the setting to fall back to config discovery.',
        );
      }
    }
  }
  const winner = unreadable ?? missingNamed ?? present[0];
  const shadowed = unreadable ? [] : present.slice(1);
  if (skippedProject !== undefined) {
    problems.push(
      `${skippedProject.path} can't be used (${skippedProject.reason}), so runs started in this directory skip it`
      + `${unreadable ? '' : ` and use ${winner?.path ?? 'the built-in defaults'}`}. Fix it or remove it.`,
    );
  }
  if (winner && shadowed.length > 0 && winner.label.startsWith('project')) {
    problems.push(
      `${winner.path} outranks ${shadowed.map((entry) => entry.path).join(' and ')} for runs started in this directory. `
      + 'Run from elsewhere, or pass --config to pick one explicitly.',
    );
  }

  let fileConfig: StratusConfigFile = {};
  // The resolver below would only repeat the finding already made for
  // these, as "No run can start".
  let configFatal = unreadable !== undefined || missingNamed !== undefined;
  if (winner && !configFatal) {
    try {
      fileConfig = await loadConfigFile(winner.path);
    } catch (error) {
      // resolveRuntimeConfig propagates this — no run reaches provider or
      // credential resolution, so presenting defaults as resolved settings
      // would describe a run that cannot happen.
      configFatal = true;
      const reason = error instanceof ConfigFileError
        ? error.reason
        : error instanceof Error ? error.message : String(error);
      problems.push(`${winner.path} can't be used (${reason}). Every run fails until it is fixed or removed.`);
      warn(`ignoring ${winner.path}, which can't be used (${reason})`);
    }
  }
  if (winner && !configFatal) {
    problems.push(...await ignoredConfigKeyProblems(winner.path));
  }

  // Readable by other users: the file holds whatever plugin config carries,
  // tool-shell's `env` tokens included, and the CLI writes it 0600 for that
  // reason (#204) — but only from the next write, so a file an older build
  // left at the umask's mode stays loose until something saves it. Only a
  // trusted config: a project-local one sits in a checkout at whatever mode
  // git gave it, and cannot set a plugin's config anyway. Every trusted one
  // that is there, not only the one in use: a global config a project file
  // shadows for this run still holds its secrets on disk. Asked of the
  // candidates themselves rather than of what discovery reached, since a
  // project file that cannot be read stops discovery before the global one.
  // The global one even when --config or STRATUS_CONFIG names another: the
  // selection decides what a run reads, not what sits on disk, so someone
  // who always runs doctor that way would otherwise never hear about it.
  // Once per file, so an explicit path that is the global one (or links to
  // it) is not reported twice. Windows has no mode bits to read.
  if (process.platform !== 'win32') {
    const audited = [
      ...candidates.filter((entry) => entry.label !== 'project'),
      ...(selected ? [{ path: globalConfigPath(env), label: 'global' }] : []),
    ];
    const seen = new Set<string>();
    for (const candidate of audited) {
      let mode: number;
      try {
        const stats = await stat(candidate.path);
        // A directory where the file belongs is reported above as
        // unreadable; `chmod 600` on it would only take away its search bit.
        if (!stats.isFile()) {
          continue;
        }
        const identity = `${stats.dev}:${stats.ino}`;
        if (seen.has(identity)) {
          continue;
        }
        seen.add(identity);
        mode = stats.mode & 0o777;
      } catch {
        // Not there, or not something to stat: reported above if it matters.
        continue;
      }
      if ((mode & 0o077) !== 0) {
        problems.push(
          `${candidate.path} can be read by other users on this machine (mode ${mode.toString(8)}), and it holds `
          + "any secret in your plugin config, such as tool-shell's env block. "
          + `Run \`chmod 600 ${quoteShellArg(candidate.path)}\`; Stratus writes it that way from now on.`,
        );
      }
    }
  }

  // Which variable supplied a value, not just the value: naming the wrong
  // one sends the reader to unset something that was never the cause,
  // leaving the real override in place.
  const envPick = (name: string): { name: string; value: string } | undefined => {
    const value = readNonEmptyString(processEnv[name]);
    return typeof value === 'string' ? { name, value } : undefined;
  };

  /**
   * The verdict comes from the resolver, not from a second copy of its
   * rules. Everything below only *attributes* values to the file or
   * variable that supplied them — which the resolver does not report —
   * while whether a run works at all, and what it bills, is whatever
   * resolveRuntimeConfig actually returns or throws.
   */
  const envSoul = envPick('STRATUS_SOUL');
  // The file's soul under the resolver's trust rule: a project-local file
  // does not name one, so doctor must not attribute one to it.
  const soulValue = envSoul?.value ?? (winner?.label === 'project' ? undefined : fileConfig.soul);
  const soulSource = envSoul ? envSoul.name : (winner ? winner.path : '');
  const soulPath = typeof soulValue === 'string' ? soulLocation(env, soulValue) : undefined;
  // Loaded here for ATTRIBUTION only — the soul's frontmatter is what
  // explains a provider nobody wrote in a config file. Whether a run works
  // is still the resolver's verdict below.
  const soul = soulPath ? await loadSoulFile(soulPath).catch(() => undefined) : undefined;
  // A config doctor can't use is not an empty one: what it sets stays
  // unknown, and fileConfig's empty stand-in must not be reported as its
  // settings. Only what outranks the file can still be attributed. A
  // project-local file names no soul in any case.
  const unusableConfig = configFatal && winner
    ? { path: winner.path, state: winner === missingNamed ? 'does not exist' : "can't be used" }
    : undefined;
  const soulUnknown = unusableConfig && envSoul === undefined && winner?.label !== 'project'
    ? `${unusableConfig.path} ${unusableConfig.state}`
    : undefined;

  let resolved: RuntimeConfig | undefined;
  if (!configFatal) {
    try {
      resolved = await resolveStateRuntimeConfig(
        command.configPath ? { configPath: command.configPath } : {},
        env,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      problems.push(`No run can start: ${message}`);
      if (soulPath && /soul/i.test(message)) {
        // Worth saying explicitly: a soul that fails to load is fatal, not
        // a quiet downgrade to the built-in agent.
        problems.push(
          `Every run fails until ${soulPath} is fixed or the soul setting is removed — the built-in agent is not substituted.`,
        );
      }
    }
  }

  // A refused persona is a finding, not a silence: the file asks for a soul
  // or a preamble, no run started here will use it, and a doctor that said
  // "no soul configured" would be hiding the trust decision it exists to
  // explain. The resolver's own record is the verdict — it already leaves
  // out a key the environment outranked, which is not refused but beaten —
  // and only when no run could resolve at all is the same rule applied
  // here, so the finding still appears beside the failure that hid it.
  const refusedByTrust = resolved?.ignoredFromUntrustedConfig
    ?? ignoredUntrustedConfigKeys({}, fileConfig, winner ? { path: winner.path, trusted: winner.label !== 'project' } : undefined, env);
  if (refusedByTrust) {
    problems.push(
      `${refusedByTrust.path} sets ${refusedByTrust.keys.join(' and ')}, which an auto-discovered config does not get to choose — `
      + `every run started here ignores ${refusedByTrust.keys.length === 1 ? 'it' : 'them'}. `
      + ignoredConfigRemedy(refusedByTrust, false),
    );
  }

  const envProviderPick = envPick('STRATUS_PROVIDER');
  // Nothing named a provider: the resolver takes the only stored sign-in.
  // Worked out here too, so a run that picked it and then failed still
  // reports it rather than "none".
  const namedProvider = envProviderPick?.value ?? soul?.provider ?? fileConfig.provider;
  const providerUnknown = namedProvider === undefined ? unusableConfig : undefined;
  const soleSignIn = resolved?.inferredProvider
    ?? (!resolved && namedProvider === undefined && !providerUnknown
      ? await signedInProviders(env).then((names) => (names.length === 1 ? names[0] : undefined)).catch(() => undefined)
      : undefined);
  const providerSource = envProviderPick
    ? envProviderPick.name
    : soul?.provider
      ? `${soulPath} (soul frontmatter)`
      : fileConfig.provider
        ? (winner?.path ?? 'config')
        : providerUnknown
          ? `${providerUnknown.path}, which ${providerUnknown.state}`
          : soleSignIn !== undefined
            ? 'the only provider signed in — nothing set one'
            // Read after "from", like every source above it.
            : 'nowhere — no STRATUS_PROVIDER, soul or config file names one';
  // When resolution fails the intended provider is still worth reporting:
  // "why is it anthropic" is exactly the question, and the problems below
  // already say no run can start.
  const intendedProvider = namedProvider ?? soleSignIn ?? (providerUnknown ? 'unknown' : 'none');
  const provider: DoctorSetting = resolved
    ? { value: resolved.provider, source: providerSource }
    : { value: `${intendedProvider} (unreachable)`, source: providerSource };

  if (provider.value === 'demo') {
    // Setup writes the config file, which is the LOWEST precedence of the
    // three — so when an env var or a soul chose demo, "run setup" is
    // advice that changes nothing and leaves every run on demo.
    //
    // The variable outranks a soul only for a run. The daemon serves every
    // agent from one environment, so there it is the default for agents
    // that pin nothing, and a pinned soul demotes it (`applySoulPins`).
    const fix = envProviderPick
      ? `Unset ${envProviderPick.name}; it outranks your config file, and in \`stratus run\` any soul too. `
        + 'Under `stratus serve` an agent whose soul pins a provider runs on its pin instead.'
      : soul?.provider === 'demo'
        ? `Change or remove the provider pin in ${soulPath}; a soul outranks the config file.`
        : fileConfig.provider === 'demo'
          ? `Change "provider" in ${winner?.path}, or run \`stratus setup\` → Providers.`
          : 'Run `stratus setup` → Providers and sign in, then Save & finish.';
    problems.push(`Provider is the offline demo model, so replies are canned. ${fix}`);
  }

  let model: DoctorSetting | undefined;
  if (resolved && resolved.provider !== 'demo') {
    const envModel = envPick('STRATUS_MODEL');
    // A soul's model belongs to the soul's provider, and the config's model
    // to the config's provider — either can be stranded by an override.
    // The soul's pin in resolved form, so a soul saying `ollama` matches
    // the `plugin:ollama` the run resolved to.
    const soulModelApplies = soul?.provider === undefined || parseProviderName(soul.provider, 'soul file') === resolved.provider;
    const configModelApplies = (fileConfig.provider ?? 'openai') === resolved.provider;
    model = {
      value: resolved.model ?? 'the provider\'s own default',
      source: envModel
        ? envModel.name
        : soulModelApplies && soul?.model === resolved.model
          ? `${soulPath} (soul frontmatter)`
          : configModelApplies && fileConfig.model === resolved.model
            ? (winner?.path ?? 'config')
            : 'built-in default for this provider',
    };
  }

  const credentials = await loadCredentials(env);
  const signIns: DoctorReport['signIns'] = [];
  const usedKeyEnvVar = resolved && isSignedInRuntime(resolved) ? resolved.apiKeyEnvVar : undefined;
  const usesAuthToken = resolved?.provider === 'anthropic' && resolved.authToken !== undefined;
  const fallback = resolved && resolved.provider !== 'demo' ? resolved.fallback : undefined;

  for (const target of CREDENTIAL_PROVIDER_NAMES) {
    const stored = credentials[target];
    const label = stored?.type === 'oauth_token'
      ? (target === 'codex' ? 'ChatGPT sign-in (codex login)' : 'Claude subscription (Pro/Max)')
      : 'API key';
    const isDefault = resolved?.provider === target;
    const isFallback = fallback?.provider === target;

    // A provider no resolved run consults is reported, never diagnosed:
    // flagging an override on a credential nothing reads is a false alarm.
    if (!isDefault && !isFallback) {
      signIns.push({
        provider: target,
        status: stored
          ? `${label} (unused — ${resolved ? resolved.provider : 'nothing'} serves your runs)`
          : 'not signed in',
      });
      continue;
    }

    const envVar = isDefault ? usedKeyEnvVar : defaultApiKeyEnvName(target);
    const viaEnv = isDefault
      ? usedKeyEnvVar !== undefined
      : fallback?.apiKey !== undefined && fallback.apiKey === readNonEmptyString(processEnv[String(envVar)]);
    const where = isDefault ? 'runs are' : 'fallback runs are';

    if (stored && viaEnv) {
      signIns.push({ provider: target, status: `${label}, overridden by ${envVar} in your environment` });
      // The costly case: an env key silently demotes a subscription to
      // per-token billing, and nothing in a normal run says so.
      problems.push(stored.type === 'oauth_token'
        ? `${envVar} in your environment outranks your saved ${target} subscription sign-in, so ${where} billed per token instead of through your plan. Unset it (check your shell profile) to use the subscription.`
        : `${envVar} in your environment outranks your saved ${target} sign-in. Unset it to use the one \`stratus setup\` stored.`);
      continue;
    }
    if (viaEnv) {
      signIns.push({ provider: target, status: `using ${envVar} from your environment` });
      continue;
    }
    if (stored) {
      signIns.push({ provider: target, status: isDefault && usesAuthToken ? `${label} — runs go through the Claude Code runtime` : label });
      continue;
    }
    signIns.push({ provider: target, status: 'not signed in' });
  }

  // chatgpt's sign-in is a file of its own, not a credentials.json entry,
  // and no environment variable stands in for it. Read as a run reads it.
  try {
    const signIn = await describeChatGPTSignIn(openChatGPTSignInFile(chatgptSignInLocation(env)));
    const used = resolved?.provider === 'chatgpt' || fallback?.provider === 'chatgpt';
    const line = chatgptSignInLine(signIn, Date.now());
    signIns.push({
      provider: 'chatgpt',
      status: signIn.status === 'ready' && !used ? `${line} (unused — ${resolved ? resolved.provider : 'nothing'} serves your runs)` : line,
    });
  } catch (error) {
    signIns.push({ provider: 'chatgpt', status: `unreadable: ${error instanceof Error ? error.message : String(error)}` });
  }

  // A fallback the resolver dropped is the quiet failure: the config still
  // names one, but a failing primary has nothing to retry on.
  if (fileConfig.fallbackModel !== undefined && resolved && resolved.provider !== 'demo' && !fallback) {
    problems.push(
      `A fallback model (${fileConfig.fallbackModel}) is configured but could not be resolved — usually no sign-in for its provider, or an endpoint its saved key is not sent to. `
      + 'A failing primary model has nothing to retry on.',
    );
  }

  const channels = await loadChannelCredentials(env);
  const slackAgents = Object.keys(channels.slack ?? {}).sort();
  const slackPackageInstalled = (await loadSlackAdapter()) !== undefined;
  if (slackAgents.length > 0 && !slackPackageInstalled) {
    problems.push(
      `Slack tokens are stored for ${slackAgents.length} agent(s) but @stratusagent/channel-slack is not installed, so \`stratus serve\` skips them. `
      + `Install it with: npm install -g @stratusagent/channel-slack@${CLI_VERSION}`,
    );
  }

  // "Installed" is true of a Slack adapter releases behind the daemon
  // loading it, and that was the whole report — see companionsBehindMessage.
  const behind = (await readCompanions(CLI_VERSION, env)).filter((entry) => entry.stale);
  if (behind.length > 0) {
    problems.push(companionsBehindMessage(behind));
  }

  const missingProviders = await missingProviderPackages(env, command.configPath);
  if (missingProviders.length > 0) {
    problems.push(providerPackagesMissingMessage(missingProviders));
  }

  let rosterCount = 0;
  try {
    rosterCount = (await readdir(agentsDirPath(env))).filter((file) => file.endsWith('.md')).length;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  // Tokens keyed to an agent the roster no longer has are loaded and
  // skipped on every start, silently.
  let rosterEntries: RosterEntry[] = [];
  let rosterLoaded = true;
  try {
    rosterEntries = await loadRosterSouls(env, warn);
  } catch (error) {
    // Doctor exists to name problems, so a roster it cannot load is a
    // finding to report — not an exception that replaces the report.
    rosterLoaded = false;
    problems.push(error instanceof Error ? error.message : String(error));
  }
  const rosterIds = new Set(rosterEntries.map((entry) => entry.soul.agent.id));
  if (soul) {
    rosterIds.add(soul.agent.id);
  }
  // Asked here, and reported below: see startRefusal's finding.
  const startRefusal = await trustedConfigError(env, command.configPath);
  // The configured default agent is the one the config's `soul` names, and
  // it can live outside the agents directory. While the config can't be
  // used (the one runs read here, or the one serve reads) or the soul it
  // names didn't load, that agent's id is unknown, so the roster above may
  // be missing it.
  const configuredAgentUnknown = configFatal || startRefusal !== undefined || (soulPath !== undefined && soul === undefined);
  // Only against a roster that actually loaded, with the configured agent
  // known. "No agent has this id" is a claim about the roster, and a refused
  // or partial one cannot support it — the configured agent's own tokens
  // would be reported as orphaned, and this advises clearing them. Advice
  // is not deletion, but an operator who follows it loses the same
  // credentials by hand, when the fix was the config or the soul path.
  const orphans = rosterLoaded && !configuredAgentUnknown ? slackAgents.filter((id) => !rosterIds.has(id)) : [];
  if (orphans.length > 0) {
    problems.push(
      `Slack tokens are stored for ${orphans.join(', ')}, which no agent matches — \`stratus serve\` skips them. `
      + 'Clear them from `stratus setup` → Channels.',
    );
  }

  // `stratus serve` checks the config it reads before anything else and
  // refuses to start on one it can't use, so nothing below happens: what
  // it would warn at start, or an agent that ignores every message,
  // describes a daemon that never comes up. Asked of serve's own gate, not
  // a copy of its rules. A config already reported as fatal above needs
  // nothing more. The global file behind a project config that wins here
  // is the case only this names: runs here never read it, serve does.
  if (startRefusal !== undefined && !configFatal) {
    problems.push(
      `\`stratus serve\` won't start: ${startRefusal.configPath} can't be used (${startRefusal.reason}). `
      + `${winner?.label === 'project' ? 'The daemon reads its approvers, people and plugins from it even when a project config wins here. ' : ''}`
      + 'Fix it before you start the daemon.',
    );
  }

  // Only listed principals get a turn unless an agent says `admit: "anyone"`,
  // so a connected agent with nobody listed ignores every Slack message.
  // Read the way `serve` reads them (`loadServePrincipals`): from a trusted
  // config only, falling back to the global file when an auto-discovered
  // project config wins discovery, and closed when unreadable.
  // Its warnings are what serve would log at start.
  const trustedPrincipals = startRefusal !== undefined
    ? undefined
    : await loadServePrincipals(env, command.configPath, (line) => {
        problems.push(`At start, serve would warn: ${line.replace(/\.$/, '')}.`);
      });
  const unreachable = trustedPrincipals === undefined ? [] : slackAgents.filter((id) => !orphans.includes(id)).filter((id) => {
    const resolved = resolveAgentPrincipals(trustedPrincipals, id);
    return resolved.admit === 'principals' && (resolved.slackUsers ?? []).length === 0;
  });
  // The keys that would change each agent's answer: its own entry wins
  // over the top level key by key (`resolveAgentPrincipals`), so advice to
  // edit the top level does nothing for an agent that overrides it.
  const remedies = new Map<string, { ids: string[]; list: string; admit: string }>();
  for (const id of unreachable) {
    const own = trustedPrincipals?.agents?.[id];
    const list = own?.slackUsers !== undefined ? `principals.agents.${id}.slackUsers` : 'principals.slackUsers';
    const admit = own?.admit !== undefined ? `principals.agents.${id}.admit` : 'principals.admit';
    const key = `${list} ${admit}`;
    const entry = remedies.get(key) ?? { ids: [], list, admit };
    entry.ids.push(id);
    remedies.set(key, entry);
  }
  for (const { ids, list, admit } of remedies.values()) {
    problems.push(
      `Nobody is listed who may talk to ${ids.join(', ')} in Slack, so ${ids.length === 1 ? 'it ignores' : 'they ignore'} every message. `
      + `Add Slack member IDs to ${list} in ${selected ? selected.path : '~/.stratus/config.json'} `
      + `(or set ${admit} to "anyone"), then \`stratus restart\`.`,
    );
  }
  // A list of entries that aren't member IDs isn't empty, so the check
  // above passes it, yet it matches nobody. The approvers are read the way
  // serve reads them, as the principals are, and serve warns the same
  // lines at start.
  if (trustedPrincipals !== undefined) {
    const trustedApprovals = await loadServeApprovals(env, command.configPath, (line) => {
      problems.push(`At start, serve would warn: ${line.replace(/\.$/, '')}.`);
    });
    problems.push(...describeUnmatchablePeople(trustedPrincipals, trustedApprovals));
  }

  // The same plan `serve` acts on: where the folder is (or why there is
  // none here), what the next start would move or re-point, and what is
  // broken. A soul or workspace link whose target is gone and that the next
  // start will not re-point: the soul drops out of the roster with a
  // warning, and a missing workspace in the folder only comes back empty on
  // the next write, so say which. And a soul in the folder nothing links
  // to, which the roster never reads.
  let agentsFolder: DoctorReport['agentsFolder'];
  try {
    const plan = await planAgentsHome(env);
    agentsFolder = plan.agentsHome !== undefined
      ? { path: plan.agentsHome, claimed: plan.claimed, pending: plan.souls.length + plan.workspaces.length + plan.relink.length }
      : { reason: plan.reason ?? 'none available' };
    if (plan.recordUnreadable !== undefined) {
      problems.push(`${plan.recordUnreadable}. Make it readable again: until then no link a copied or restored home carried over is re-pointed, and the record is left as it is.`);
    }
    if (plan.dangling.length > 0) {
      // A folder of the agents folder's shape: a copied home's (with or
      // without its files), or an operator's storage that is offline, and
      // only the record tells the two apart. The operator can, and
      // recording the folder is how they say so. A start re-points a link
      // only into the recorded folder, and only once the file is here.
      const record = path.join(agentsDirPath(env), AGENTS_FOLDER_RECORD);
      const here = plan.agentsHome ?? 'this home\'s agents folder';
      const elsewhere = plan.elsewhere.map(({ folder, links }) => {
        const copy = `make sure ${here} has everything that was in ${folder}, hidden files included,`;
        return folder === plan.recorded
          ? `${links} of them point into ${folder}, the folder this home's links were made into, but ${here} doesn't have those files. `
            + `If this home was copied or restored from there, ${copy} and restart: each link into it is then re-pointed at the same file here.`
          : `${links} of them point into ${folder}. `
            + `If this home was copied or restored from there, rather than linked to storage that is offline, ${copy} then run \`printf '%s\\n' ${quoteShellArg(folder)} > ${quoteShellArg(record)}\` and restart: each link into it is then re-pointed at the same file here.`;
      });
      problems.push(
        `These links point at something that is gone: ${plan.dangling.join(', ')}. `
        + 'Put the agent\'s folder back (or rename it back) to restore it; a missing workspace in the agents folder is recreated empty on the next write.'
        + elsewhere.map((line) => ` ${line}`).join(''),
      );
    }
    if (plan.unlinked.length > 0) {
      problems.push(
        `These souls are in the agents folder but no agent reads them: ${plan.unlinked.join(', ')}. `
        + 'Probably left by an `agent new` or `template add` that was stopped partway: run it again, or delete the folder if you don\'t want the agent.',
      );
    }
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }

  // The invisible failure doctor exists to surface: the service unit embeds
  // absolute node and entrypoint paths, and upgrading node (an nvm version
  // directory, say) leaves the unit pointing at an interpreter that no
  // longer exists. The service stops working and nothing else says so.
  const unitCommand = await readServiceCommand(serviceEnvFor(env));
  if (unitCommand?.execPath !== undefined && !(await pathExists(unitCommand.execPath))) {
    problems.push(
      `The service unit points at a node interpreter that no longer exists (${unitCommand.execPath}), so stratusd cannot start. `
      + 'Run `stratus update` (or `stratus service install`) to rewrite it with current paths.',
    );
  } else if (unitCommand?.execPath !== undefined) {
    // The same failure before it happens: a unit written before install
    // named Homebrew's stable link still pins the versioned keg, and a
    // `brew upgrade` plus cleanup takes that interpreter away.
    const brew = await homebrewNodeLink(unitCommand.execPath);
    if (brew?.current) {
      problems.push(
        `The service unit pins node to a versioned Homebrew path (${unitCommand.execPath}). The next \`brew upgrade\` of node replaces it and \`brew cleanup\` deletes it, which stops stratusd. `
        + `Run \`stratus update\` (or \`stratus service install\`) to rewrite it with ${brew.link}.`,
      );
    } else if (brew !== undefined) {
      problems.push(
        `The service unit runs a Homebrew node that is no longer linked (${unitCommand.execPath}; ${brew.link} now points at another version). It may already fail to load the upgraded libraries, and \`brew cleanup\` deletes it, which stops stratusd. `
        + 'Run `stratus update` (or `stratus service install`) to rewrite it with current paths.',
      );
    }
  }
  if (unitCommand?.scriptPath !== undefined && !(await pathExists(unitCommand.scriptPath))) {
    problems.push(
      `The service unit points at a CLI entrypoint that no longer exists (${unitCommand.scriptPath}), so stratusd cannot start. `
      + 'Run `stratus update` (or `stratus service install`) to rewrite it with current paths.',
    );
  }

  // Workspaces at the pre-schema-4 path. Their files are an agent's own
  // output and their ledger is what says which of them a model did not
  // write, so this is the state somebody stares at when a file has "gone
  // missing" — but only two of the three things that can be sitting there
  // are worth saying, and they need different sentences.
  //
  // Nothing is said about one the new path resolves to through a link: that
  // workspace is read on every call, and calling it unread would be false.
  const legacyName = path.basename(legacyWorkspacesDirPath(env));
  const survey = await surveyLegacyWorkspaces(env);
  const grouped = (state: LegacyWorkspaceState): string[] =>
    [...survey.entries].filter(([, value]) => value === state).map(([name]) => name).sort();
  const repairable = grouped('repairable');
  if (repairable.length > 0) {
    problems.push(
      `${repairable.join(', ')} still ${repairable.length === 1 ? 'has a workspace' : 'have workspaces'} at the `
      + `old ${legacyName}/ path, which this build does not read — most likely left by a command of an older `
      + 'build running during the upgrade. Start the daemon (`stratus serve`, or `stratus service start`) or run '
      + "`stratus update`, and the provenance labels are folded into the agent's live ledger. The files move too "
      + "unless the agent's own workspace already holds files of its own, in which case they stay where they are "
      + 'rather than overwriting newer ones, and the start says so.',
    );
  }
  // Said separately, and without a remedy that would not work: nothing a
  // restart does will move these. Reporting them with the advice above is
  // what would make this check red for good on an ordinary home.
  const retained = grouped('retained');
  if (retained.length > 0) {
    problems.push(
      `${legacyName}/ still holds ${retained.join(', ')}, left there on purpose — either the provenance records `
      + "were already folded into the agent's ledger and the files kept rather than overwriting newer ones, or "
      + 'the name is not an agent\'s. Nothing further will move them: read them where they are, and move or '
      + 'delete them yourself once you are done with them.',
    );
  }

  // A roster that would not load is already a problem above, and no
  // evidence that there are no agents.
  const daemon = await inspectDaemon(env, problems, rosterIds.size > 0 || !rosterLoaded);
  // No soul to answer as and none on the roster: run and chat stop with "No
  // agent to run", and a daemon fails every turn it is handed. A running
  // daemon reports what it serves itself (above), so this speaks only
  // without one, and a roster that would not load is its own finding. Nor
  // while the config naming the default agent can't be used: it may name
  // one, and that finding is the fix.
  const noSoul = resolved ? resolved.soul === undefined : soulPath === undefined;
  if (noSoul && rosterLoaded && !configuredAgentUnknown && rosterIds.size === 0 && daemon.state !== 'running') {
    problems.push(
      'No agents yet, so no run can start: `stratus run` and `stratus chat` have no soul to answer as, '
      + 'and a daemon would fail every turn it is handed. Create your first agent with `stratus setup` or '
      + '`stratus agent new`.',
    );
  }
  // With no daemon answering, a stopped service is the finding the rest
  // wait on, so it goes first. A doctor run on a host whose daemon was down
  // led with a stray-souls warning instead.
  if (daemon.state !== 'running') {
    const down = await serviceDownProblem(serviceEnvFor(env));
    if (down !== undefined) {
      problems.unshift(down);
    }
  }
  const keyChecks = command.live && resolved ? await checkKeys(resolved, env, problems) : undefined;

  return {
    ...(winner ? { configInUse: winner.path } : {}),
    configShadowed: shadowed.map((entry) => entry.path),
    ...(skippedProject ? { configSkipped: skippedProject.path } : {}),
    provider,
    ...(model ? { model } : {}),
    ...(soulPath ? { soul: { value: soulPath, source: soulSource } } : {}),
    ...(soulUnknown ? { soulUnknown } : {}),
    ...(soul ? { agent: `${soul.agent.name} (${soul.agent.id})` } : {}),
    ...(fallback ? { fallback: { provider: fallback.provider, model: fallback.model } } : {}),
    signIns,
    ...(keyChecks ? { keyChecks } : {}),
    slackAgents,
    slackPackageInstalled,
    rosterCount,
    ...(agentsFolder !== undefined ? { agentsFolder } : {}),
    daemon,
    problems,
  };
};

export const runDoctor = async (
  command: ParsedDoctorCommand,
  streams: CliStreams,
  env: CliEnvironment = {},
): Promise<number> => {
  const report = await collectDoctorReport(command, (message) => {
    writeWarning(streams.stderr, message);
  }, env);

  if (command.format === 'json') {
    writeLine(streams.stdout, JSON.stringify(report, null, 2));
    return report.problems.length > 0 ? 1 : 0;
  }

  // Every line below can carry text the operator didn't write: a soul's
  // name, a plugin's error, what the daemon reported on /health. Spelled
  // out the way `stratus logs` does, so none of it can retitle the
  // terminal, rewrite a line or add one. --format json keeps the text as
  // written, apart from a start warning quoted into a problem (see
  // inspectDaemon).
  const show = (text = ''): void => {
    writeLine(streams.stdout, escapeControlCharacters(text));
  };

  const field = (label: string, setting?: DoctorSetting): void => {
    if (!setting) {
      return;
    }
    show(`  ${label.padEnd(10)}${setting.value}`);
    show(`  ${''.padEnd(10)}from ${setting.source}`);
  };

  show('Stratus Agent — what a run would use right now');
  show();
  field('provider', report.provider);
  field('model', report.model);
  field('soul', report.soul);
  if (report.agent) {
    show(`  ${'agent'.padEnd(10)}${report.agent}`);
  } else if (report.soul) {
    // A soul is configured but did not load — saying "built-in" here would
    // describe a run that cannot happen.
    show(`  ${'agent'.padEnd(10)}unresolved — the configured soul could not be read`);
  } else if (report.soulUnknown !== undefined) {
    // Neither "none" line: the config may name one, so setting or creating
    // one is not the fix. The config's own finding below is.
    show(`  ${'agent'.padEnd(10)}unknown — ${report.soulUnknown}, so its default soul isn't known`);
  } else if (report.rosterCount > 0) {
    // Agents exist, just none is the default: making another would not help.
    show(`  ${'agent'.padEnd(10)}none — no default soul is set, so \`stratus run\` and \`stratus chat\` need --soul. \`stratus setup\` → Agent picks one`);
  } else {
    show(`  ${'agent'.padEnd(10)}none — no default soul is set. \`stratus setup\` creates your first agent`);
  }

  show();
  show('Files');
  show(`  config    ${report.configInUse ?? 'none found — built-in defaults apply'}`);
  for (const shadowedPath of report.configShadowed) {
    show(`            (${shadowedPath} exists but is outranked)`);
  }
  if (report.configSkipped !== undefined) {
    show(`            (${report.configSkipped} skipped: it can't be used)`);
  }
  show(`  agents    ${report.rosterCount} soul file${report.rosterCount === 1 ? '' : 's'}`);
  const folder = report.agentsFolder;
  show(`            ${folder === undefined
    ? 'agents folder unknown'
    : 'reason' in folder
      ? `no visible agents folder (${folder.reason}), so souls and workspaces stay in ~/.stratus/agents`
      : folder.claimed
        ? `in ${folder.path}${folder.pending > 0 ? ` (${folder.pending} more to move or re-point there on the next start)` : ''}`
        : `${folder.path} is created on the next start${folder.pending > 0 ? `, and ${folder.pending} soul(s) or workspace(s) move there` : ''}`}`);

  if (report.fallback) {
    show(`  ${'fallback'.padEnd(10)}${report.fallback.provider} · ${report.fallback.model}`);
    show(`  ${''.padEnd(10)}used when the default model errors mid-run`);
  }

  show();
  show('Sign-ins');
  for (const entry of report.signIns) {
    show(`  ${entry.provider.padEnd(10)}${entry.status}`);
  }

  if (report.keyChecks) {
    show();
    show('Live check');
    if (report.keyChecks.length === 0) {
      show('  no provider sign-in to check');
    }
    for (const check of report.keyChecks) {
      const what = check.status === 'accepted'
        ? 'key accepted'
        : check.status === 'rejected'
          ? `key refused (${check.detail ?? 'auth failed'})`
          : check.status === 'unreachable'
            ? `no answer (${check.detail ?? 'unreachable'}); the key was not judged`
            : `not checked: ${check.detail ?? ''}`;
      const model = check.model === undefined
        ? ''
        : check.model.status === 'answered'
          ? ` · ${check.model.id} answered`
          : check.model.status === 'refused'
            ? ` · ${check.model.id} refused (${check.model.detail ?? 'refused'})`
            : check.model.status === 'no answer'
              ? ` · ${check.model.id} did not answer (${check.model.detail ?? 'unreachable'}); the model was not judged`
              : ` · ${check.model.id} not checked: ${check.model.detail ?? ''}`;
      show(`  ${check.provider.padEnd(10)}${what}${model}${check.role === 'fallback' ? ' (fallback)' : ''}`);
    }
  }

  show();
  show('Channels');
  show(`  slack     ${report.slackAgents.length === 0
    ? 'no agents connected'
    : `${report.slackAgents.length} connected (${report.slackAgents.join(', ')})`}`);
  show(`            @stratusagent/channel-slack ${report.slackPackageInstalled ? 'installed' : 'not installed'}`);

  show();
  show('Daemon');
  const daemon = report.daemon;
  if (daemon.state === 'no-api') {
    // Nothing holds the home, or this process may not read the lock (a
    // sandboxed shell), in which case it does not guess.
    show(`  ${'daemon'.padEnd(10)}${daemon.lockUnreadable ? 'none found (no control API published)' : 'none running'}`);
  } else if (daemon.state === 'without-api') {
    show(`  ${'daemon'.padEnd(10)}running without a control API`);
    if (daemon.packageMissing) {
      show(`  ${''.padEnd(10)}@stratusagent/control-api isn't installed, so health, sessions, tasks, restart and dashboard can't reach it.`);
      show(`  ${''.padEnd(10)}To add it: npm install -g @stratusagent/control-api@${CLI_VERSION}, then restart stratusd.`);
    } else {
      show(`  ${''.padEnd(10)}It is still starting or restarting, or runs with --no-api or api.enabled: false.`);
    }
  } else if (daemon.state === 'updating') {
    show(`  ${'daemon'.padEnd(10)}stopped while \`stratus update\` migrates this home`);
  } else if (daemon.state === 'unreachable') {
    writeLine(
      streams.stdout,
      `  ${'daemon'.padEnd(10)}${daemon.tokenUnreadable ? `published at ${daemon.url}, not asked: doctor cannot read its token` : `did not answer at ${daemon.url}`}`,
    );
  } else {
    const facts = [
      ...(daemon.version !== undefined ? [daemon.version] : []),
      ...(daemon.startedAt !== undefined ? [`started ${daemon.startedAt}`] : []),
    ];
    show(`  ${'daemon'.padEnd(10)}running${facts.length > 0 ? ` ${facts.join(', ')}` : ''}`);
    if (daemon.configPath !== undefined) {
      show(`  ${''.padEnd(10)}loaded ${daemon.configPath}`);
    }
    if (daemon.exposedOn !== undefined) {
      show(`  ${''.padEnd(10)}API on ${daemon.exposedOn}: other machines can reach it unless a firewall or port mapping stops them`);
    }
    if (daemon.agents !== undefined) {
      // As the daemon resolves them, pins applied: the top section is what
      // a `stratus run` from this shell would use, which can differ.
      const describe = (agent: DaemonAgent): string => {
        const who = `${agent.name} (${agent.id}${agent.default ? ', default' : ''})`;
        if (agent.provider === undefined) {
          return `${who}: the daemon did not say which provider`;
        }
        if (agent.provider === 'demo') {
          return `${who} on demo (offline)`;
        }
        if (agent.provider === 'none') {
          return `${who} with no provider: run \`stratus setup\``;
        }
        return `${who} on ${agent.provider}${agent.model !== undefined ? ` · ${agent.model}` : ''}`;
      };
      const lines = daemon.agents.length === 0 ? ['none'] : daemon.agents.map(describe);
      lines.forEach((line, index) => {
        show(`  ${(index === 0 ? 'agents' : '').padEnd(10)}${line}`);
      });
    }
  }

  show();
  if (report.problems.length === 0) {
    show('No problems found.');
    return 0;
  }
  show(`${report.problems.length} problem${report.problems.length === 1 ? '' : 's'} found:`);
  for (const problem of report.problems) {
    writeLine(streams.stdout, `  ! ${problem.split(PROBLEM_CONTINUATION).map(escapeControlCharacters).join(PROBLEM_CONTINUATION)}`);
  }
  return 1;
};
