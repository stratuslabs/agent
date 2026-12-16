import path from 'node:path';

import { escapeControlCharacters, type ApprovalPolicy } from '@stratusagent/core';
import { createFileLedger } from '@stratusagent/plugins';
import { agentShellGrantRoot, autonomyDirectory } from '../autonomy.ts';
import type {
  ApprovalTransport,
  GatewayChannelAdapter,
  HomeClaim,
  RestartOutcome,
} from '@stratusagent/gateway';
import {
  createFileCommandWhitelist,
  createPermissionPolicy,
  describeCommandScope,
  describeDestinationGrant,
  describeOriginScope,
  describeToolGrant,
  ReviewFailure,
  type CommandNameGrant,
  type CommandScope,
  type OriginScope,
  type PermissionDecision,
  type ReviewAnswer,
  type ReviewOptions,
  type ReviewSettings,
  type DestinationGrant,
  type ToolGrant,
  unboundStandingChannels,
} from '@stratusagent/permissions';
import {
  agentsDirPath,
  stratusHomePath,
  loadChannelCredentials,
  readProcessEnv,
  logsDirPath,
  createAgentWorkspaces,
  resolveAgentApprovals,
  resolveAgentPrincipals,
  resolveAgentSlack,
  repairWorkspacesIfPending,
  surfaceAgentsHome,
  runStateMigrations,
  describeStateBackup,
  servedRuntimes,
  describeRuntimeEffort,
  discoverIgnoredUntrustedConfig,
  bindsLoopback,
  trustedConfigError,
  grantReadSerializer,
  grantWriteSerializer,
  type EventsConfig,
} from '@stratusagent/state';
import { createLogWriter, truncateRedirectLogs, type LogRecord, type LogWriter } from '../logs.ts';
import { agentsOnPluginChannels, describePrincipals, describePosture, describeRemoteMode, describeReviewPosture, describeUnmatchablePeople, describeUnmatchableRules, describeUnreachable } from '../approvals.ts';
import { createOperatorCommands } from '../operator-commands.ts';
import { HomeHeldError, legacyDaemonServing, describeHeldHome, exposedApiWarning } from '../daemon.ts';
import type { CliStreams, CliEnvironment, DashboardSession } from '../environment.ts';
import { createTurnClock, formatEvent, eventDetail } from '../events.ts';
import { writeError, writeLine } from '../io.ts';
import { STOP_SIGNALS } from '../interrupt.ts';
import { hostChannelClaimsFor, loadSlackAdapter, type GatewayFactory, loadControlApi, loadEventListener } from '../loaders.ts';
import { companionsBehindMessage, readCompanions } from '../companions.ts';
import { providerPackagesMissingMessage, missingProviderPackages } from '../provider-packages.ts';
import { CLI_VERSION } from '../npm.ts';
import { startupConfigFiles } from '../config-digest.ts';
import { holdsForVersion, recordPromotedVersion } from '../promotion.ts';
import type { ParsedServeCommand } from '../parse.ts';
import { warnOnCredentialOverride, warnOnUntrustedConfig, warnOnIgnoredConfig } from '../runtime.ts';
import {
  CONFIG_INVALID_EXIT_CODE,
  RESTART_EXIT_CODE,
  UNDRAINED_RESTART_EXIT_CODE,
  SUPERVISED_ENV,
  BOUND_API_PORT_ENV,
  defaultSupervisorLink,
  superviseRestarts,
} from '../supervisor.ts';
import {
  loadServeApprovals,
  loadServePrincipals,
  loadSlackPeople,
  type SlackPeople,
  loadServeSlack,
  loadServeApi,
  loadServeEvents,
  loadServePlugins,
  loadServeRuntimeSelection,
  loadServeAgentMaxTurns,
  loadServeTurnMinutes,
  loadServeAutoContinue,
  loadServeConcurrentScheduledTurns,
  loadServeTasks,
  loadServeMaxTurns,
} from '../trusted-config.ts';

/**
 * The daemon's line for a refusal. It leads with the check that refused
 * (`[scope]`, `[grant]`, `[gate]`...), so the operator knows which setting
 * to change without decoding the wording. A decision from a policy that
 * names no layer logs as it always did.
 */
/**
 * What the gateway takes from the trusted `events` block: the webhook
 * sources, and the body limit, which also holds plugin-fed events,
 * so it goes through even when no webhook source is configured.
 */
export const gatewayEventOptions = (
  events: EventsConfig,
): { sources?: NonNullable<EventsConfig['sources']>; maxBodyBytes?: number } | undefined => {
  const sources = events.sources ?? {};
  const hasSources = Object.keys(sources).length > 0;
  if (!hasSources && events.maxBodyBytes === undefined) {
    return undefined;
  }
  return {
    ...(hasSources ? { sources } : {}),
    ...(events.maxBodyBytes !== undefined ? { maxBodyBytes: events.maxBodyBytes } : {}),
  };
};

/**
 * The review posture's fixed fields, for counting decisions from the log:
 * the verdict and the reviewer's code, never its words.
 */
const reviewFields = (decision: PermissionDecision): string =>
  `${decision.verdict === undefined ? '' : ` verdict=${decision.verdict}`}${decision.reviewCode === undefined ? '' : ` code=${decision.reviewCode}`}`;

/** Longest reviewer line a shadow log line carries; the policy already cuts it to 300. */
const SHADOW_WHY_LIMIT = 300;

/**
 * A shadow review's own reason, as ` why="..."`: one line, quoted as JSON so
 * a quote or backslash in it can't break the fields around it. Shadow only;
 * an enforced line never carries the reviewer's words.
 */
const shadowWhy = (decision: PermissionDecision): string => {
  if (decision.reviewReason === undefined) {
    return '';
  }
  const line = decision.reviewReason.replace(/\s+/g, ' ').trim();
  if (line.length === 0) {
    return '';
  }
  return ` why=${JSON.stringify(line.length > SHADOW_WHY_LIMIT ? `${line.slice(0, SHADOW_WHY_LIMIT)}…` : line)}`;
};

export const refusalLogLine = (decision: PermissionDecision): string =>
  `${decision.agentId}: ${decision.layer === undefined ? '' : `[${decision.layer}] `}${decision.reason}${reviewFields(decision)} (session ${decision.sessionId})`;

/**
 * The daemon log's line for a decision that isn't a grant record, or
 * nothing. A refusal is a warning; a call a rule or the reviewer allowed is
 * logged so an unattended run can be reconstructed; a shadow decision is
 * logged, marked, and never as a refusal, since nothing was refused. An
 * ordinary allowed call logs nothing, as before.
 */
export const decisionLogLine = (decision: PermissionDecision): { level: 'log' | 'warn'; line: string } | undefined => {
  if (decision.shadow === true) {
    return {
      level: 'log',
      line: `${decision.agentId}: shadow ${decision.layer === undefined ? '' : `[${decision.layer}] `}${decision.reason}${reviewFields(decision)}${shadowWhy(decision)} (session ${decision.sessionId})`,
    };
  }
  if (!decision.allowed) {
    return { level: 'warn', line: refusalLogLine(decision) };
  }
  if (decision.verdict !== undefined) {
    return { level: 'log', line: refusalLogLine(decision) };
  }
  return undefined;
};

/**
 * Which agent, and which session, a daemon line is about, when it is about
 * one. They become the record's own fields, which is what `stratus logs
 * --agent` and `--session` filter on: a line without them shows only in
 * the unfiltered log.
 */
export interface DaemonLineAbout {
  agentId?: string;
  sessionId?: string;
}

/** A daemon line's record in `stratusd.jsonl`. */
export const daemonLogRecord = (level: 'info' | 'warn', msg: string, about: DaemonLineAbout | undefined, at: Date = new Date()): LogRecord => ({
  ts: at.toISOString(),
  level,
  msg,
  ...(about?.agentId !== undefined ? { agentId: about.agentId } : {}),
  ...(about?.sessionId !== undefined ? { sessionId: about.sessionId } : {}),
});

type DaemonLine = (line: string, about?: DaemonLineAbout) => void;

/**
 * The daemon log's lines for one permission decision, each filed under
 * the decision's agent and session.
 *
 * An allowed call is logged only when it ran because somebody once said
 * "always": that is how something happened unattended, which is what an
 * incident reconstruction needs to tell apart from a tool that was simply
 * safe. Name and date, never input. Refusals, reviews and shadow decisions
 * follow `decisionLogLine`.
 */
export const logDecision = (decision: PermissionDecision, log: DaemonLine, warn: DaemonLine): void => {
  const about = { agentId: decision.agentId, sessionId: decision.sessionId };
  if (decision.allowed) {
    if (decision.grant) {
      const by = decision.grant.grantedBy ? ` by ${decision.grant.grantedBy}` : '';
      log(`${decision.agentId}: ${decision.toolName} ran under a standing grant (${describeToolGrant(decision.grant)}, granted ${decision.grant.grantedAt}${by}) (session ${decision.sessionId})`, about);
    }
    if (decision.destinationGrant) {
      const by = decision.destinationGrant.grantedBy ? ` by ${decision.destinationGrant.grantedBy}` : '';
      log(`${decision.agentId}: ${decision.toolName} ran under a standing grant (${describeDestinationGrant(decision.destinationGrant)}, granted ${decision.destinationGrant.grantedAt}${by}) (session ${decision.sessionId})`, about);
    }
  }
  const entry = decisionLogLine(decision);
  if (entry !== undefined) {
    (entry.level === 'warn' ? warn : log)(entry.line, about);
  }
};

export const runServe = async (
  command: ParsedServeCommand,
  streams: CliStreams,
  env: CliEnvironment = {},
): Promise<number> => {
  // First, before anything that can throw. A broken install makes the
  // gateway import below fail, the manager restarts, and the CLI's error
  // and help text append to the redirect file again — the crash loop this
  // bounding exists for. Running it after the import would skip exactly
  // that case.
  if (command.logToFile !== false) {
    await truncateRedirectLogs(logsDirPath(env)).catch(() => undefined);
  }

  // Refused before anything else reads it. Every trusted block degrades on
  // its own when the file will not load — no plugins, the built-in soul, no
  // approvers, every Slack sender refused — so a daemon started on a broken
  // config answered in Slack with no persona and no tools, and looked
  // healthy while doing it; one install lost an hour to a stray comma that
  // only stratusd.err.log mentioned (#214). Only at start: a file broken
  // mid-edit under a running daemon is the gateway's to ride out on its
  // last good snapshot, and stopping a fleet over a half-saved file is the
  // worse failure there.
  const configError = await trustedConfigError(env, command.configPath);
  if (configError) {
    writeError(streams.stderr, configError.message);
    writeLine(
      streams.stderr,
      'stratusd will not start on a config it cannot read: every agent would come up without its soul, plugins, '
      + 'and approvers. Fix the file (`stratus doctor` names the problem), then start it again.',
    );
    return CONFIG_INVALID_EXIT_CODE;
  }

  // Loaded lazily: the gateway pulls in node:sqlite, which every other CLI
  // command neither needs nor should pay for (Node still prints an
  // experimental warning for it).
  const { createGateway, claimHome, HomeClaimedError } = await import('@stratusagent/gateway');

  // Before anything of this daemon's is written or opened: a second daemon
  // on this home is refused here, with no log line, no store, and no sweep
  // or firing of its own.
  let claim: HomeClaim;
  try {
    claim = claimHome(env);
  } catch (error) {
    if (error instanceof HomeClaimedError) {
      throw new HomeHeldError(await describeHeldHome(env));
    }
    throw error;
  }
  let outcome: ServeOutcome;
  try {
    // The one daemon the claim cannot see: one that predates it.
    if (await legacyDaemonServing(env)) {
      throw new HomeHeldError(await describeHeldHome(env));
    }
    outcome = await serveHeldHome(command, streams, env, createGateway);
  } finally {
    // After everything: the store closed by stop(), or whatever a throw
    // reached — a preflight that rejected before the gateway existed
    // included, so a host that calls runServe again is not refused for a
    // daemon that never started. And never sooner, so a replacement cannot
    // open the store while this one still writes.
    claim.release();
  }
  // An announced restart, once the home is let go — the replacement claims
  // it next. A daemon the supervisor started asks it for the next one by
  // exiting; the first daemon becomes the supervisor itself. Either way the
  // process the service manager (or the terminal) started is what stays.
  if (outcome.code === RESTART_EXIT_CODE && !readProcessEnv(env)[SUPERVISED_ENV]) {
    return superviseRestarts(
      command,
      { ...(outcome.boundApiPort !== undefined ? { boundApiPort: outcome.boundApiPort } : {}), sessions: outcome.sessions },
      streams,
      env,
    );
  }
  return outcome.code;
};

/** Everything `stratus serve` does once it holds the home. */
/** How a served daemon ended, and what a replacement should know. */
interface ServeOutcome {
  code: number;
  /** The control API port this daemon bound, if it served one. See BOUND_API_PORT_ENV. */
  boundApiPort?: number;
  /** The dashboard sessions live when it stopped, for the replacement. See RestartHandoff. */
  sessions: DashboardSession[];
}

const serveHeldHome = async (
  command: ParsedServeCommand,
  streams: CliStreams,
  env: CliEnvironment,
  createGateway: GatewayFactory,
): Promise<ServeOutcome> => {
  // Under a service manager the daemon's stdout is gone, so everything it
  // says is also written to ~/.stratus/logs — that file is what `stratus
  // logs` reads, and the only record of an overnight run.
  const jsonOut = command.logFormat === 'json';
  const logWriter: LogWriter | undefined = command.logToFile === false
    ? undefined
    : createLogWriter({
        dir: logsDirPath(env),
        // Under `--log-format json` a failing file is reported as a record
        // on stdout like every other warning: a full disk is exactly when a
        // shipper must not be handed a line it cannot parse.
        onError: (error) => {
          const message = `could not write the log file (${error instanceof Error ? error.message : String(error)}); continuing.`;
          if (jsonOut) {
            writeLine(streams.stdout, JSON.stringify({ ts: new Date().toISOString(), level: 'warn', msg: message } satisfies LogRecord));
          } else {
            writeLine(streams.stderr, `Warning: ${message}`);
          }
        },
      });
  // `--log-format json` puts the file's records on stdout as well — the
  // same objects, built once, so what a log shipper sees can never say more
  // than the file does (a trace, not a transcript). The human lines go:
  // a container runtime or journald reads stdout line by line, and one line
  // that is not JSON breaks the parser for everything after it. Warnings go
  // with them rather than to stderr, because both streams land in the same
  // `docker logs` and the warning is already a record.
  const record = (entry: LogRecord): Promise<void> => {
    if (jsonOut) {
      writeLine(streams.stdout, JSON.stringify(entry));
    }
    return logWriter?.write(entry) ?? Promise.resolve();
  };
  // The terminal's copy of a line spells out its control characters, as
  // `stratus logs` does (see `formatLogRecord`); the record keeps the text
  // as written.
  const log: DaemonLine = (line, about) => {
    if (!jsonOut) {
      writeLine(streams.stdout, escapeControlCharacters(line));
    }
    void record(daemonLogRecord('info', line, about));
  };
  // What this start met, for `GET /health` and so for `stratus doctor`: a
  // daemon that started on a broken config keeps running on it after the
  // file is fixed, and doctor reading the file alone said "No problems".
  const startupWarnings: string[] = [];
  let starting = true;
  const warn: DaemonLine = (line, about) => {
    if (starting) {
      startupWarnings.push(line);
    }
    if (!jsonOut) {
      writeLine(streams.stderr, `Warning: ${escapeControlCharacters(line)}`);
    }
    void record(daemonLogRecord('warn', line, about));
  };

  // With the home claim in hand, this daemon is the exclusive holder of the
  // state a migration would move — which is the bracket the marked ones
  // wait for. Every ordinary command defers them (see `requiresExclusive`),
  // so for an install that is never updated through `stratus update` this
  // is where the move actually happens: before the stores are opened, so
  // nothing here reads a path the migration is still populating.
  //
  // A line only for a migration that changed something, as every other
  // command's pass does: on a new home all of them run with nothing to do,
  // and naming each by what it would have done reads as an upgrade.
  for (const migration of await runStateMigrations(env, { exclusive: true, onBackup: (backup) => log(describeStateBackup(backup)) })) {
    if (migration.detail !== undefined) {
      log(`state migration ${migration.id}: ${migration.detail}`);
    }
  }

  // And then the workspace pass again, unconditionally, whatever the schema
  // stamp says. It is registered as `0004` and runs once as a migration, but
  // the stamp is not what makes that move safe: ordinary commands take no
  // home lock, so a command of an *older* build can create
  // `workspaces/<id>` by pathname at any moment — including after the
  // migration that was meant to be the last word on it. With nothing looking
  // there afterwards, those files and every provenance label in them were
  // stranded where no build reads, silently.
  //
  // Here is the right moment for it: the home claim is held, so no second
  // daemon is racing, and the stores are not open yet, so nothing is reading
  // a path this may still be populating. Costs one `readdir` on a home that
  // has finished moving, which is every home eventually.
  // Gated, because the pass opens by finishing any interrupted move — which
  // asks every agent and reads each provenance ledger whole. Append-only
  // files on a fleet that has been up for months are not something to parse
  // on every start. The gate asks whether anything is actually pending
  // rather than whether the directory exists: an ordinary home keeps it
  // forever, since a collision leaves a workspace's files in it by design.
  const repaired = await repairWorkspacesIfPending(env);
  if (repaired !== undefined) {
    log(`workspace layout: ${repaired}`);
  }

  // Then souls and workspaces still kept as real files in the hidden home
  // move to the visible agents folder, with links left where they were.
  // Here for the reason the repair above is: the home claim is held and the
  // stores are not open yet. No stamp, so a soul dropped into
  // ~/.stratus/agents by hand becomes visible on the next start too.
  const surfaced = await surfaceAgentsHome(env);
  if (surfaced !== undefined) {
    log(`agents folder: ${surfaced}`);
  }

  // Agents with stored Slack tokens go live in Slack automatically — the
  // tokens are gateway infrastructure secrets in the channels namespace of
  // ~/.stratus/credentials.json (see @stratusagent/channel-slack's README
  // for the 2-minute per-agent app setup).
  // The approval policy and the Slack approver sets come from the same
  // config block, resolved once here: the daemon must not answer "who can
  // approve this" differently from "is anyone being asked at all".
  // Digested just before the blocks below read them, so they name the bytes
  // this daemon runs on: every file a start consults, present or not, so
  // doctor can tell an edit, a new file, or a removed one apart from none.
  const startupConfigs = await startupConfigFiles(command.configPath, env);
  const approvalsConfig = await loadServeApprovals(env, command.configPath, warn);
  // What the operator declared in approvals.commands, matched as scopes
  // ahead of what was remembered, and reported by the control API so
  // `stratus grants` shows this daemon's list rather than its own config's.
  const operatorCommands = createOperatorCommands(approvalsConfig, warn);
  const approvalMode = command.approvals ?? approvalsConfig.mode ?? 'headless';
  const principalsConfig = await loadServePrincipals(env, command.configPath, warn);
  const slackConfig = await loadServeSlack(env, command.configPath, warn);

  // Read here rather than inside the gateway for the same reason as the two
  // blocks above: the trust boundary is a property of *which file* said it,
  // and this is where the file precedence is already understood.
  const pluginsConfig = await loadServePlugins(env, command.configPath, warn);
  // Which of the loaded plugins' executors and memory stores serve this
  // daemon — the same trust rule, one step on, and refused by the gateway
  // at start when the name is nobody's.
  const executorName = await loadServeRuntimeSelection('executor', env, command.configPath, warn);
  const memoryStoreName = await loadServeRuntimeSelection('memoryStore', env, command.configPath, warn);
  // How long a loop one message may buy. Same trust rule, and the last
  // thing the daemon could not say for itself — `--max-turns` is a
  // `stratus run` flag, so a served fleet was held to the kernel default
  // with no override.
  const maxTurns = await loadServeMaxTurns(env, command.configPath, warn);
  const agentMaxTurns = await loadServeAgentMaxTurns(env, command.configPath, warn);
  const { turnMinutes, agentTurnMinutes } = await loadServeTurnMinutes(env, command.configPath, warn);
  const autoContinue = await loadServeAutoContinue(env, command.configPath, warn);
  const concurrentScheduledTurns = await loadServeConcurrentScheduledTurns(env, command.configPath, warn);
  const tasks = await loadServeTasks(env, command.configPath, warn);

  // Every kind of grant an agent holds — command scopes, origins, standing
  // tool grants — in one file per agent beside its soul, through one store
  // instance for the whole daemon. One instance, because the store caches
  // each file for the life of the process: the control API's list and
  // revoke go through this same object, which is what lets a revoke take
  // effect on the policy's very next decision rather than at the next
  // restart. A whitelist that exists and will not read is said here, once,
  // and never written over — the daemon's log is where a grant list going
  // quiet would otherwise go unnoticed.
  // Each grant file read, and each grant change, under the lock a
  // file-fallback revoke takes: a daemon never caches a grant mid-revoke,
  // and never writes a revoked one back from its cache (#184).
  const grantStore = createFileCommandWhitelist({
    directory: agentsDirPath(env),
    stateHome: stratusHomePath(env),
    warn,
    serializeRead: grantReadSerializer(env),
    serializeWrite: grantWriteSerializer(env),
  });

  // The control API is a channel adapter like any other: started after the
  // roster loads, stopped before the store drains. It is optional because
  // installing it is how an operator says they want a port open.
  const apiConfig = await loadServeApi(env, command.configPath, warn);
  const apiWanted = command.api ?? apiConfig.enabled ?? true;
  // Typed as the seam, not as whatever the first push happens to be: the
  // list holds the control API and the Slack adapter alike.
  const controlApiChannels: GatewayChannelAdapter[] = [];
  /** The API adapter itself, for what the seam does not carry: its address, and the sessions it hands across a restart. */
  let boundApi: {
    readonly url: string | undefined;
    adoptSessions(sessions: DashboardSession[]): void;
    sessionsAtStop(): DashboardSession[];
  } | undefined;
  if (apiWanted) {
    const createControlApi = await loadControlApi();
    // Resolved into locals first. Inlined, `a ?? b !== undefined` parses as
    // `a ?? (b !== undefined)` — so an explicit `--api-port 0`, which is how
    // you ask for any free port, was falsy and fell through to the default.
    // Everything still bound and every test still passed, on whichever port
    // nobody happened to be using.
    const apiHost = command.apiHost ?? apiConfig.host;
    const requestedPort = command.apiPort ?? apiConfig.port;
    // The port the last daemon bound, from the supervisor that started
    // this one — taken only where this daemon's own request is still for
    // any free port. See BOUND_API_PORT_ENV.
    const hinted = Number(readProcessEnv(env)[BOUND_API_PORT_ENV]);
    const apiPort = requestedPort === 0 && Number.isInteger(hinted) && hinted > 0 ? hinted : requestedPort;
    if (createControlApi) {
      const api = createControlApi({
        env,
        ...(apiHost !== undefined ? { host: apiHost } : {}),
        ...(apiPort !== undefined ? { port: apiPort } : {}),
        ...(command.configPath ? { configPath: command.configPath } : {}),
        ...(apiConfig.publicUrl !== undefined ? { publicUrl: apiConfig.publicUrl } : {}),
        grants: grantStore,
        configCommands: (agentId: string) => operatorCommands.declaredFor(agentId),
        startup: () => ({
          warnings: [...startupWarnings],
          configs: startupConfigs.map((file) => ({ ...file })),
        }),
        log,
        warn,
      });
      boundApi = api;
      controlApiChannels.push(api);
      // Said every start, flag or config alike: the default is loopback, so
      // this is always someone's choice, and the one place it is visible.
      if (apiHost !== undefined && !(await bindsLoopback(apiHost))) {
        warn(exposedApiWarning(apiHost));
      }
    } else if (command.api === true || apiConfig.enabled === true) {
      // Only when someone asked for it explicitly. A daemon that was never
      // told to serve an API should not complain about not having one.
      warn(
        'the control API was requested, but @stratusagent/control-api is not installed. '
        + 'Run `npm install -g @stratusagent/control-api` to bring it online; starting without it.',
      );
    }
  }

  // The events listener: its own port, opened only when the
  // trusted config names a source, from the same optional package as the
  // control API. An adapter like the API, so it starts after the roster
  // loads, stops before the stores drain, and waits out a held start.
  const eventsConfig = await loadServeEvents(env, command.configPath, warn);
  const eventSources = eventsConfig.sources ?? {};
  const gatewayEvents = gatewayEventOptions(eventsConfig);
  if (Object.keys(eventSources).length > 0) {
    const createEventListener = await loadEventListener();
    if (createEventListener) {
      const eventsHost = command.eventsHost ?? eventsConfig.listen?.host;
      const eventsPort = eventsConfig.listen?.port;
      controlApiChannels.push(createEventListener({
        ...(eventsHost !== undefined ? { host: eventsHost } : {}),
        ...(eventsPort !== undefined ? { port: eventsPort } : {}),
        ...(eventsConfig.maxBodyBytes !== undefined ? { maxBodyBytes: eventsConfig.maxBodyBytes } : {}),
        log,
        warn,
      }));
    } else {
      warn(
        'the config names event sources, but @stratusagent/control-api is not installed (or predates the events '
        + 'listener), so nothing listens for them. Run `npm install -g @stratusagent/control-api` to bring it online.',
      );
    }
  }
  // `--events-host` without a source is not warned about: like `--api-host`
  // beside `--no-api`, it is a bind address for a listener that isn't
  // running, and a container image passes it on every start.

  // `--held` holds every start; `--hold-new-version` only a start of a
  // version this home has not promoted yet, so an upgrade proves itself and
  // a crash restart of the same version serves at once.
  const held = command.held === true
    || (command.holdNewVersion === true && await holdsForVersion(env, CLI_VERSION));

  // Held, the control API is the only way out: without one nothing could
  // ever promote this daemon, and it would sit there answering nobody.
  // Only a start that is actually held: a version already promoted serves
  // at once, API or not, and must not be refused on a crash restart.
  if (held && boundApi === undefined) {
    throw new Error(
      `${command.held === true ? '--held' : '--hold-new-version'} needs the control API, which is how a held daemon is promoted (POST /api/v1/promote), `
      + 'and this daemon will not serve one (--no-api, api.enabled: false, or @stratusagent/control-api not installed).',
    );
  }

  // Listening before anything else is awaited: what the supervisor hands
  // this daemon is queued in the channel until then, and the API keeps it
  // until it is serving.
  const supervised = Boolean(readProcessEnv(env)[SUPERVISED_ENV]);
  const link = env.supervisorLink ?? defaultSupervisorLink;
  if (supervised) {
    link.receive((message) => {
      if (message.type === 'stratusd.sessions') {
        boundApi?.adoptSessions(message.sessions);
      }
    });
  }

  // Every start, not only `stratus update`: an upgrade that went around it
  // leaves the adapters this daemon is about to load at their old version,
  // and a Slack adapter from before thread follow-through answers mentions
  // and nothing else, with no error anywhere to say why.
  const behind = (await readCompanions(CLI_VERSION, env)).filter((entry) => entry.stale);
  if (behind.length > 0) {
    warn(companionsBehindMessage(behind));
  }

  const missingProviders = await missingProviderPackages(env, command.configPath);
  if (missingProviders.length > 0) {
    warn(providerPackagesMissingMessage(missingProviders));
  }

  const channelCredentials = await loadChannelCredentials(env);
  const slackAgents = Object.entries(channelCredentials.slack ?? {});
  const channels = [...controlApiChannels];
  // Tracked on its own, never as `channels.length`: the list now holds the
  // control API too, and "can anyone be asked for an approval" is a question
  // about the Slack adapter specifically. Reading it off the list length
  // would tell a daemon with an API and no Slack app that every agent is
  // reachable, and its gated calls would park with nobody rendering them.
  let slackAdapterUp = false;
  if (slackAgents.length > 0) {
    // Channel packages are optional peers: the CLI never bundles a
    // transport nobody asked for (the Slack SDKs alone are ~9 MB). A
    // missing one degrades like a broken app does — the daemon serves
    // every other channel — with an actionable line instead of a
    // module-not-found stack.
    const adapter = await loadSlackAdapter();
    if (adapter) {
      slackAdapterUp = true;
      // One agent's Slack settings. How it presents itself comes from the
      // config this daemon started with; who it answers to (`principals`,
      // and the approvers and approval channel in `approvals`) from
      // `people`, which a reload reads again, so a teammate added or
      // removed reaches a connected app without a restart.
      const slackAgentConfig = (people: SlackPeople) => ([agentId, tokens]: [string, { appToken: string; botToken: string }]) => {
        const route = resolveAgentApprovals(people.approvals, agentId);
        const principals = resolveAgentPrincipals(people.principals, agentId);
        const presentation = resolveAgentSlack(slackConfig, agentId);
        const { homeChannels } = presentation;
        return {
          agentId,
          appToken: tokens.appToken,
          botToken: tokens.botToken,
          ...(route.slackApprovers ? { approvers: route.slackApprovers } : {}),
          ...(route.slackChannel ? { approvalChannel: route.slackChannel } : {}),
          ...(principals.slackUsers ? { principals: principals.slackUsers } : {}),
          ...(principals.admit ? { admit: principals.admit } : {}),
          replies: presentation.replies,
          ...(presentation.linkPreviews ? {} : { linkPreviews: false }),
          ...(presentation.busyReaction ? {} : { busyReaction: false }),
          ...(homeChannels.length > 0 ? { homeChannels } : {}),
          ...(homeChannels.length > 0 && !presentation.homeThreads ? { homeThreads: false } : {}),
          ...(presentation.agentMentions
            ? {
              agentMentions: {
                ...(slackConfig?.team ? { team: slackConfig.team } : {}),
                ...(presentation.agentMentionsFrom ? { only: presentation.agentMentionsFrom } : {}),
              },
            }
            : {}),
        };
      };
      channels.push(adapter({
        agents: slackAgents.map(slackAgentConfig({ approvals: approvalsConfig, principals: principalsConfig })),
        // Read again on every roster reload, so an app stored while the
        // daemon runs (`stratus channel set`, setup, the dashboard) connects
        // without a restart, and one removed disconnects; and so do the
        // people lists, from the trusted config, under the rules start used.
        loadAgents: async () => {
          const people = await loadSlackPeople(env, command.configPath, warn);
          return Object.entries((await loadChannelCredentials(env)).slack ?? {}).map(slackAgentConfig(people));
        },
        attachmentStore: (() => {
          const workspaces = createAgentWorkspaces(env);
          return { workspaces, ledger: createFileLedger((id) => workspaces.forAgent(id), (id) => workspaces.prepare(id)) };
        })(),
        // Messages addressed to an agent while this daemon restarts, kept
        // for the next one (see docs/guides/always-on.md).
        pendingIntakePath: path.join(stratusHomePath(env), 'slack-pending-intake.json'),
        log,
        warn,
      }));
    } else {
      warn(
        `Slack tokens are stored for ${slackAgents.length} agent(s), but @stratusagent/channel-slack is not installed. `
        + `Run \`npm install -g @stratusagent/channel-slack@${CLI_VERSION}\` to bring them online; starting without the Slack channel.`,
      );
    }
  }

  // A daemon is the costliest place for a silently demoted subscription:
  // every dispatch for as long as it runs, with nobody watching. The
  // gateway resolves each agent's soul independently on dispatch, so an
  // agent pinning anthropic can pick up an environment key even when the
  // daemon's own default is openai — checking only the default selection
  // would miss exactly the agent that is being billed. Each distinct
  // selection is resolved once here, and duplicate warnings are collapsed
  // so a ten-agent roster does not print ten identical lines.
  {
    const warned = new Set<string>();
    const collect = (line: string): void => {
      if (warned.has(line)) {
        return;
      }
      warned.add(line);
      // Through `warn`, not straight to stderr: under a service manager
      // stderr is gone, and a cost warning that only exists there is
      // invisible in exactly the deployment it matters for. `warn` adds
      // its own prefix, so the one already on the line comes off.
      warn(line.replace(/^Warning: /, ''));
    };
    const captured: CliStreams = {
      stdout: { write: () => true },
      stderr: { write: (chunk: string) => { collect(chunk.replace(/\n$/, '')); return true; } },
    };
    // The same notice `run` and `chat` give, from config discovery rather
    // than from a resolved runtime: servedRuntimes drops a pass that fails
    // to resolve — a real provider with no usable credential — and that
    // daemon still starts, with nothing saying why the clone's persona is
    // not in force. The per-runtime record below repeats it for a pass
    // that did resolve; the dedupe above collapses the two to one line.
    // `serve` takes no --soul, so the notice names the global config instead.
    warnOnIgnoredConfig(await discoverIgnoredUntrustedConfig(command.configPath ? { configPath: command.configPath } : {}, env), captured, false);
    // A pinned soul does not merely add a provider — the gateway DEMOTES
    // the daemon-wide defaults it outranks, including STRATUS_PROVIDER, so
    // each served runtime is resolved the way a dispatch resolves it.
    for (const served of await servedRuntimes(env, command.configPath)) {
      warnOnUntrustedConfig(served.runtime, captured, false);
      await warnOnCredentialOverride(served.runtime, captured, served.env);
      // One line per agent whose soul sets an effort: what each of its
      // models is actually sent. Agents without one print nothing.
      const effort = describeRuntimeEffort(served.runtime);
      if (effort !== undefined) {
        log(effort);
      }
    }
  }

  // The daemon once had no policy at all: createGateway fell back to
  // AllowAllApprovalPolicy, so every tool call from every agent
  // auto-approved, indefinitely, with nobody watching. That was survivable
  // while `serve` was something you ran in a terminal you were sitting at;
  // it is not, now that setup installs it under launchd by default.
  //
  // There is no terminal behind a service manager, so the choice is
  // between refusing every gated call (`headless`) and parking the turn to
  // ask through a channel (`remote`). Headless stays the default: a daemon
  // that starts waiting on people who were never told they are on the hook
  // hangs turns instead of refusing them. Every refusal is logged — an
  // unattended denial that appears nowhere reads like an agent that decided
  // not to bother.
  const onDecision = (decision: PermissionDecision): void => logDecision(decision, log, warn);
  // A factory, not a policy: remote mode parks turns on a transport the
  // gateway owns, so the policy cannot exist until the gateway is building
  // it. Headless takes the same path so there is one construction site.
  // The command-scope engine, which only has a caller once a shell pack is
  // installed. Wired unconditionally because it costs nothing without one:
  // a tool that carries no command string is judged by its risk exactly as
  // before. The whitelist lives beside the agent's soul, per agent.
  // Only the read is widened: an "always allow" still lands in the
  // whitelist file, and the file's own methods (list, revoke) still see
  // only what is in it.
  const commands = {
    whitelist: {
      scopesFor: async (agentId: string) => [...operatorCommands.scopesFor(agentId), ...await grantStore.scopesFor(agentId)],
      remember: (agentId: string, scope: CommandScope) => grantStore.remember(agentId, scope),
    },
    // Commands granted by name, kept inside the agent's workspace.
    names: grantStore,
    grantRootFor: (agentId: string) => agentShellGrantRoot(pluginsConfig, env, agentId),
    // Workspace autonomy: the agent's own workspace, for the agents config
    // turns it on for. Resolved per call so the answer always matches the
    // config this daemon started with.
    workspace: {
      // The directory the shell resolves for the agent; see `autonomyDirectory`.
      directoryFor: (agentId: string) => autonomyDirectory(approvalsConfig, pluginsConfig, env, agentId),
      branchPrefixesFor: (agentId: string) => resolveAgentApprovals(approvalsConfig, agentId).branchPrefixes,
    },
    onScopeRemembered: ({ agentId, scope }: { agentId: string; scope: CommandScope }) => {
      // An approval that widens what runs unattended, for every future
      // session, is precisely the decision that must not be the one leaving
      // no trace.
      log(`${agentId}: "${describeCommandScope(scope)}" now runs without asking`, { agentId });
    },
    onCommandNameRemembered: ({ agentId, grant }: { agentId: string; grant: CommandNameGrant }) => {
      log(`${agentId}: "${grant.command}" now runs without asking inside its workspace`, { agentId });
    },
  };
  // The origin-scope engine, whose grants live in the same file as the
  // command scopes: one place an operator looks to see what an agent may
  // do unattended. Wired unconditionally for the same reason — a tool that
  // names no origin is judged by its risk exactly as before.
  const origins = {
    whitelist: grantStore,
    // Read through the resolver per call, like the external-content gate.
    trustedDomainsFor: (agentId: string) => resolveAgentApprovals(approvalsConfig, agentId).trustedDomains ?? [],
    onScopeRemembered: ({ agentId, scope }: { agentId: string; scope: OriginScope }) => {
      log(`${agentId}: ${describeOriginScope(scope)} is now acted on without asking`, { agentId });
    },
  };
  // Read through the shared resolver on every call rather than a set built
  // here, so the per-agent override and the top-level default can never
  // disagree about which one wins.
  const gateExternalContent = (agentId: string): boolean =>
    resolveAgentApprovals(approvalsConfig, agentId).externalContent === 'gate';
  const openFor = (agentId: string): boolean =>
    resolveAgentApprovals(approvalsConfig, agentId).posture === 'open';
  // The review posture, read per call through the same resolver: an agent
  // on `review` gets its merged rules, shadow and timeout; any other
  // posture gets nothing, so its rules are ignored.
  const reviewSettingsFor = (agentId: string): ReviewSettings | undefined => {
    const resolved = resolveAgentApprovals(approvalsConfig, agentId);
    if (resolved.posture !== 'review') {
      return undefined;
    }
    return {
      ...(resolved.rules !== undefined ? { rules: resolved.rules } : {}),
      ...(resolved.review?.shadow === true ? { shadow: true } : {}),
      ...(resolved.review?.timeoutMs !== undefined ? { timeoutMs: resolved.review.timeoutMs } : {}),
    };
  };
  const approvals = (transport: ApprovalTransport): ApprovalPolicy => {
    // The reviewer is the gateway's side call; a review it couldn't run
    // becomes a `ReviewFailure`, which the policy turns into an ask.
    const review: ReviewOptions = {
      settingsFor: reviewSettingsFor,
      reviewer: async (request) => {
        const model = resolveAgentApprovals(approvalsConfig, request.session.agent.id).review?.model;
        const outcome = await transport.review({ ...request, ...(model !== undefined ? { model } : {}) });
        if ('failed' in outcome) {
          throw new ReviewFailure(outcome.failed);
        }
        // Checked field by field by the policy (`readReviewAnswer`).
        return outcome.reply as unknown as ReviewAnswer;
      },
      secretsFor: (agentId) => transport.secretsFor(agentId),
      // A shadow review, so the daemon's shutdown waits for it.
      offPath: (task) => transport.offPath(task),
    };
    // The standing-grant engine, in the same file again — and the tool's
    // contributor from the gateway, so a grant records which package's
    // tool the operator said yes to and stops applying when that changes.
    const grants = {
      store: grantStore,
      contributorOf: transport.contributorOf,
      onGranted: ({ agentId, grant }: { agentId: string; grant: ToolGrant }) => {
        log(`${agentId}: ${describeToolGrant(grant)} now runs without asking, until revoked${grant.grantedBy ? ` (granted by ${grant.grantedBy})` : ''}`, { agentId });
      },
    };
    // The schedule carve-out from the gateway, plus the per-conversation
    // grants an approver's "always" makes on a read or a send, in the same
    // file again.
    const destinations = {
      ...transport.destinations,
      whitelist: grantStore,
      // The operator's standing channel authorization, read per call.
      standingChannelsFor: (agentId: string) => resolveAgentApprovals(approvalsConfig, agentId).channels ?? [],
      onGranted: ({ agentId, grant }: { agentId: string; grant: DestinationGrant }) => {
        log(`${agentId}: ${describeDestinationGrant(grant)} now runs without asking, until revoked${grant.grantedBy ? ` (granted by ${grant.grantedBy})` : ''}`, { agentId });
      },
    };
    return createPermissionPolicy(
      // The destination scope rides along in BOTH modes — it is what lets a
      // scheduled turn report to the channel a human approved with the
      // schedule, and headless (where every other gated call is refused) is
      // exactly the deployment it exists for. So do the grants: a standing
      // grant is the only path a scope-less gated tool has to running
      // unattended, and headless is where that matters.
      approvalMode === 'remote'
        ? { mode: 'remote', request: transport.request, onDecision, commands, origins, grants, destinations, gateExternalContent, openFor, review }
        : { mode: 'headless', onDecision, commands, origins, grants, destinations, gateExternalContent, openFor, review },
    );
  };

  // Said the way the resolver decides it: a top-level default with its
  // opt-outs named, or the agents that opted in.
  const overrides = Object.entries(approvalsConfig.agents ?? {});
  const autonomous = approvalsConfig.autonomy === 'workspace'
    ? (() => {
        const optedOut = overrides.filter(([, agent]) => agent.autonomy === 'off').map(([agentId]) => agentId);
        return optedOut.length > 0 ? `every agent except ${optedOut.join(', ')}` : 'every agent';
      })()
    : overrides.filter(([, agent]) => agent.autonomy === 'workspace').map(([agentId]) => agentId).join(', ');
  if (autonomous.length > 0) {
    log(`approvals: autonomy workspace for ${autonomous} (reads inside their own workspace run without asking)`);
  }
  const standingChannels = [...new Set([...Object.keys(approvalsConfig.agents ?? {}), ...slackAgents.map(([agentId]) => agentId)])]
    .map((agentId) => [agentId, resolveAgentApprovals(approvalsConfig, agentId).channels ?? []] as const)
    .filter(([, channels]) => channels.length > 0);
  if (standingChannels.length > 0) {
    log(`approvals: message.read/send run without asking in ${standingChannels.map(([agentId, channels]) => `${channels.join(', ')} for ${agentId}`).join('; ')} (approvals.channels; DMs still ask)`);
    // A bare id names no workspace, so it covers nothing (see
    // matchesStandingChannel). Said once here rather than refused, so a
    // config written before the workspace was required still starts.
    const unbound = [...new Set(standingChannels.flatMap(([, channels]) => unboundStandingChannels(channels)))];
    if (unbound.length > 0) {
      log(`approvals: ${unbound.join(', ')} in approvals.channels name${unbound.length === 1 ? 's' : ''} no workspace and cover${unbound.length === 1 ? 's' : ''} nothing; write slack:<workspace id>/<channel id> (the workspace id is the T… id), or slack:*`);
    }
  }
  const declared = operatorCommands.describe();
  if (declared) {
    log(declared);
  }
  if (Object.keys(agentMaxTurns).length > 0) {
    log(`maxTurns: ${Object.entries(agentMaxTurns).map(([agentId, turns]) => `${agentId} ${turns}`).join(', ')}; ${maxTurns ?? 'the default'} for the rest (agentMaxTurns)`);
  }
  if (Object.keys(autoContinue).length > 0) {
    log(`autoContinue: ${Object.entries(autoContinue).map(([agentId, setting]) => `${agentId} ${setting === true ? 'no cap' : `up to ${setting} more`}`).join(', ')} (the codex runtime is not covered and wraps up as before)`);
  }
  if (Object.keys(concurrentScheduledTurns).length > 0) {
    log(`scheduled turns at once: ${Object.entries(concurrentScheduledTurns).map(([agentId, limit]) => `${agentId} ${limit}`).join(', ')}; 1 for the rest (concurrentScheduledTurns; one schedule still never overlaps itself)`);
  }
  if (slackAdapterUp) {
    // Said at startup, because the failure it names is silent otherwise: a
    // daemon with no principals serves every Slack message as `unknown`,
    // and the operator finds out when their agent's memory reads that way.
    log(`provenance: ${describePrincipals(principalsConfig, slackAgents.map(([agentId]) => agentId))}`);
  }

  /**
   * The one signal handler this daemon has, for the whole of its life —
   * installed by the wait below, removed in the finally after the drain.
   * See the wait for why it is never `once` and never removed sooner.
   */
  let stopSignal: (() => void) | undefined;
  let repeatWarned = false;

  // The gateway's restart hands the process back here once it has stopped:
  // the outcome is kept and the wait below released, and the tail of this
  // function decides what "come back" means for this process.
  let restart: RestartOutcome | undefined;
  /** A signal or the host's abort asked for a stop — set when the wait ends for that reason. */
  let stopRequested = false;
  let requestShutdown: () => void = () => {};
  const shutdownRequested = new Promise<void>((resolve) => {
    requestShutdown = resolve;
  });

  const gateway = createGateway({
    env,
    approvals,
    ...(held ? { held: true } : {}),
    ...(command.holdNewVersion === true ? { onPromoted: () => recordPromotedVersion(env, CLI_VERSION) } : {}),
    onRestart: (outcome) => {
      restart = outcome;
      requestShutdown();
    },
    // The replacement asks the same question at its start and exits 78 on
    // the answer, which systemd will not retry — so a restart over a
    // half-saved file is refused here, while this daemon can stay up on its
    // last good snapshot, rather than drained into an outage.
    restartPreflight: async () => {
      const configError = await trustedConfigError(env, command.configPath);
      if (configError) {
        throw new Error(
          `${configError.message} A restarted stratusd would refuse to start on it, so this one keeps serving. `
          + 'Fix the file (`stratus doctor` names the problem), then restart again.',
        );
      }
    },
    ...(Object.keys(pluginsConfig).length > 0
      ? {
          plugins: pluginsConfig,
          // Resolved from *here*, not from inside the gateway.
          // `import.meta.resolve` answers relative to the module that calls
          // it, and a plugin is installed alongside the thing the operator
          // installed — this CLI. Letting the gateway resolve from its own
          // location works only where the layout happens to be flat.
          pluginHost: {
            resolve: (specifier: string) => import.meta.resolve(specifier),
            import: (specifier: string) => import(specifier),
          },
        }
      : {}),
    ...(executorName !== undefined ? { executor: executorName } : {}),
    ...(memoryStoreName !== undefined ? { memoryStore: memoryStoreName } : {}),
    ...(approvalsConfig.timeoutMs !== undefined ? { approvalTimeoutMs: approvalsConfig.timeoutMs } : {}),
    ...(command.configPath ? { selection: { configPath: command.configPath } } : {}),
    ...(command.idleTimeoutMs !== undefined ? { idleTimeoutMs: command.idleTimeoutMs } : {}),
    ...(gatewayEvents !== undefined ? { events: gatewayEvents } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    ...(Object.keys(agentMaxTurns).length > 0 ? { maxTurnsFor: (agentId: string) => agentMaxTurns[agentId] } : {}),
    ...(turnMinutes !== undefined ? { turnTimeLimitMs: turnMinutes * 60_000 } : {}),
    ...(Object.keys(agentTurnMinutes).length > 0
      ? {
          turnTimeLimitMsFor: (agentId: string) =>
            (Object.hasOwn(agentTurnMinutes, agentId) ? agentTurnMinutes[agentId]! * 60_000 : undefined),
        }
      : {}),
    ...(Object.keys(autoContinue).length > 0 ? { autoContinueFor: (agentId: string) => autoContinue[agentId] } : {}),
    ...(Object.keys(concurrentScheduledTurns).length > 0 ? { schedules: { maxConcurrentByAgent: concurrentScheduledTurns } } : {}),
    tasks,
    ...(channels.length > 0 ? { channels } : {}),
    // The Slack adapter is host-wired, so its (agent, kind) claims are
    // declared here; a plugin channel claiming one of them is refused at
    // load rather than started beside it.
    ...(slackAdapterUp ? { hostChannelClaims: hostChannelClaimsFor(slackAgents.map(([agentId]) => agentId), slackAdapterUp) } : {}),
    log,
    warn,
  });

  if (command.events && !jsonOut) {
    gateway.bus.subscribe((event) => {
      const line = formatEvent(event);
      if (line) {
        writeLine(streams.stdout, line);
      }
    });
  }

  if (logWriter || jsonOut) {
    // Only session.created carries the agent id, so it seeds a map the
    // later events in that session read from. A session resumed after a
    // restart never re-creates, so an unmapped id falls back to the
    // durable store — which is exactly the case where attribution matters.
    const agentBySession = new Map<string, string>();
    const turnClock = createTurnClock();
    // EventBus.emit awaits its subscribers, and a streaming provider awaits
    // the delta sink — so anything awaited here lands on the critical path
    // of every streamed token. This handler is deliberately synchronous:
    // provider.delta is dropped outright (it carries no detail worth
    // keeping, one record per token), the timestamp is taken now, and the
    // write is queued without awaiting it.
    gateway.bus.subscribe((event) => {
      if (event.type === 'provider.delta') {
        return;
      }
      const at = new Date();
      const ts = at.toISOString();
      if (event.type === 'session.created') {
        agentBySession.set(event.sessionId, event.agentId);
      }
      // A turn's end carries how long it took, so `stratus logs` shows
      // reply times without reading any session.
      const timing = turnClock.observe(event, at.getTime());
      const detail = timing ? { ...eventDetail(event), ...timing } : eventDetail(event);
      const base = {
        ts,
        level: 'event' as const,
        event: event.type,
        sessionId: event.sessionId,
        ...(detail ? { detail } : {}),
      };
      const known = agentBySession.get(event.sessionId);
      if (known) {
        void record({ ...base, agentId: known });
      } else {
        // A session resumed after a restart never re-creates, so its agent
        // is only in the store. That lookup is deferred off this path; the
        // timestamp above keeps ordering honest.
        void gateway.store.get(event.sessionId)
          .then((session) => {
            const agentId = session?.agent.id;
            if (agentId) {
              agentBySession.set(event.sessionId, agentId);
            }
            return record({ ...base, ...(agentId ? { agentId } : {}) });
          })
          .catch(() => record(base));
      }
      if (event.type === 'session.completed' || event.type === 'session.failed') {
        agentBySession.delete(event.sessionId);
      }
    });
  }

  await gateway.start();

  // Read now, while the API is bound: its stop forgets the address, and
  // a restart's respawn needs it (see ServeOutcome).
  const boundApiPort = boundApi?.url !== undefined ? Number(new URL(boundApi.url).port) : undefined;
  if (supervised && boundApiPort !== undefined && Number.isInteger(boundApiPort) && boundApiPort > 0) {
    link.send({ type: 'stratusd.bound-api-port', port: boundApiPort });
  }

  // Under one finally from here: a throw anywhere after the start — a
  // host's writable refusing a line, say — must still stop the gateway
  // before the claim on the home is released, or a live gateway would be
  // left behind a lock the next daemon can take.
  let redirectTimer: NodeJS.Timeout | undefined;
  try {
    // The roster is only known once the gateway has loaded it, and in remote
    // mode an agent no channel can ask for is the quietest failure this
    // feature has: its gated calls park with nobody rendering them and wait
    // out the whole timeout before being denied. No channel can detect this
    // on its own — a request is a broadcast, and no adapter knows whether
    // another one is about to answer — so it is reported here, where the
    // roster and the channel list are both in view.
    // The posture lines wait for the roster too: an override left behind
    // for an agent no longer served changes nothing the daemon does.
    const served = gateway.agents().map((agent) => agent.id);
    log(`approvals: ${describePosture(approvalsConfig, approvalMode, served)}`);
    for (const line of describeReviewPosture(approvalsConfig, approvalMode, served)) {
      log(`approvals: ${line}`);
    }
    for (const line of describeUnmatchableRules(approvalsConfig, gateway.tools(), served)) {
      warn(`approvals: ${line}`);
    }
    for (const line of describeUnmatchablePeople(principalsConfig, approvalsConfig)) {
      warn(line);
    }
    if (approvalMode === 'remote') {
      // Only agents whose channel actually came up can be asked: tokens on
      // disk with the Slack package missing means nothing renders the
      // request, and the turn discovers that by hanging.
      const askable = slackAdapterUp ? slackAgents.map(([agentId]) => agentId) : [];
      // A served agent Slack can't ask for may still be on a plugin's
      // channel, which may ask by itself: those are named with their
      // channel rather than warned about as agents nobody can ask for.
      const onPluginChannels = agentsOnPluginChannels(gateway.plugins(), served, askable);
      log(describeRemoteMode(approvalsConfig, askable, served, onPluginChannels));
      const unreachable = served.filter((id) => !askable.includes(id) && !onPluginChannels.has(id));
      if (unreachable.length > 0) {
        warn(describeUnreachable(approvalsConfig, unreachable));
      }
    }

    starting = false;

    // And periodically, for a long-running daemon that warns steadily
    // without ever writing enough records to rotate. Unref'd, so it never
    // holds the process open. Armed only once the daemon is actually
    // serving: every step above can throw, and runServe is an exported
    // function as much as a process entry point — in a host that survives
    // the failure, a timer armed before the throw would outlive the call
    // and go on truncating that environment's redirect logs. The finally
    // below takes it down on every other exit path.
    if (logWriter) {
      redirectTimer = setInterval(() => void truncateRedirectLogs(logsDirPath(env)), 5 * 60_000);
      redirectTimer.unref?.();
    }

    // Hold the event loop open until a shutdown request, then drain: new
    // dispatches are refused while in-flight turns finish.
    await new Promise<void>((resolve) => {
      const keepAlive = setInterval(() => {}, 2_147_000_000);
      let settled = false;
      const shutdown = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearInterval(keepAlive);
        resolve();
      };
      stopSignal = (): void => {
        if (!settled) {
          shutdown();
          return;
        }
        // A signal while a drain is already running — a repeat, or a stop
        // arriving during a restart's drain. Either way the drain goes on,
        // and a daemon told to stop does not come back.
        stopRequested = true;
        if (!repeatWarned) {
          repeatWarned = true;
          // Said from signal dispatch, outside the promise and its finally:
          // a stream that throws on write (a host's injected stderr) would
          // otherwise end the process from here — mid-drain, the very
          // thing this handler exists to prevent. The word is best effort.
          try {
            warn('stop signal received while draining; still draining, and this daemon will not come back (SIGKILL ends it at once)');
          } catch {
            // Nothing to say it to; the drain is what matters.
          }
        }
      };
      // `on`, never `once`, and not removed until the drain is over (the
      // finally below). `once` drops the listener before running it, Node
      // uninstalls its native handler the moment no listener is left, and
      // a second SIGTERM landing in that window ends the process by the
      // default action — mid-drain, with nothing said. The second signal
      // is the normal case, not an edge: a stop delivered to the process
      // group, as systemd's KillMode=control-group and a terminal's Ctrl+C
      // deliver it, reaches a supervised daemon once from the kernel and
      // once more forwarded by its supervisor. Reproduced two runs in
      // three: the replacement died and the supervisor exited 1 on a
      // `stratus service stop` after a restart. SIGKILL still ends the
      // process at once.
      for (const signal of STOP_SIGNALS) {
        process.on(signal, stopSignal);
      }
      // Said once Ctrl+C does what it says, not a moment before: a stop
      // sent the instant this line is read (a script, a test) would
      // otherwise land before the handler and end the process by the
      // default action, undrained.
      if (!jsonOut) {
        try {
          writeLine(streams.stdout, 'Press Ctrl+C to stop.');
        } catch (error) {
          // A stream that throws fails the start, as it did before this
          // line moved here, and the timer holding the process open goes
          // with it. The finally below takes the handlers down.
          settled = true;
          clearInterval(keepAlive);
          throw error;
        }
      }
      void shutdownRequested.then(shutdown);
      if (env.shutdownSignal?.aborted) {
        shutdown();
      } else {
        env.shutdownSignal?.addEventListener('abort', shutdown, { once: true });
      }
    });

    // Decided now, before the stop below: a restart's drain can still be
    // running when a stop signal releases this wait, and `onRestart` then
    // fires during that stop. A daemon told to stop does not come back,
    // whatever it was told before. Nor does one whose drain was asked to
    // end in a stop (`stratus update`, which starts it again itself).
    if (!restart || restart.stop === true) {
      stopRequested = true;
    }
    if (restart?.stop === true) {
      // Drained and stopped like any restart, and done: this process exits
      // as a stopped one does, with status 0, which neither unit restarts
      // (launchd's KeepAlive is SuccessfulExit false, systemd's
      // Restart=on-failure) — so the caller that asked owns what starts next.
      log(`stopping stratusd after the drain${restart.reason ? ` (${restart.reason})` : ''}`);
    } else if (restart) {
      // Already stopped: the gateway drained and closed before handing the
      // process over, and the stop() below finds nothing to do. Said here,
      // while the structured log still takes writes — the next lines
      // belong to a process that has none.
      if (!restart.drained) {
        // A turn that ignored its abort is still running in this process,
        // possibly still writing sessions. Starting a fresh daemon beside
        // it would be two processes on one store; exiting instead leaves
        // the service manager, where there is one, to bring it back.
        warn(`restart: something did not let go; exiting with status ${UNDRAINED_RESTART_EXIT_CODE} for the service manager to restart, instead of starting a new daemon beside it`);
      } else {
        log(`restarting stratusd${restart.reason ? ` (${restart.reason})` : ''}`);
      }
    } else if (!jsonOut) {
      writeLine(streams.stdout, 'Stopping — draining in-flight turns.');
    }
  } finally {
    try {
      await gateway.stop();
      // Writes are queued and dropped on the hot path so logging never sits
      // on a streamed token. That makes the tail of the log the part most
      // likely to be lost — and the tail is the shutdown reason, the last
      // warning, the line explaining a restart.
      await logWriter?.flush();
    } finally {
      // The shutdown is over, the flush included: a stop signal from here
      // on is the process's to handle by default again — and a host that
      // calls runServe repeatedly (the tests) must not accumulate handlers.
      // Last, and under its own finally, because the listener is on the
      // global process: taken off before the flush, a repeated signal
      // landing during it would end the process by the default action
      // (which a supervisor reports as a failure, and a service manager
      // set to restart on failure would then bring back a daemon an
      // operator just stopped); left on by a stop() that rejects (its last
      // log line can throw through an injected stream), a settled handler
      // would swallow the host's next signal.
      if (stopSignal) {
        for (const signal of STOP_SIGNALS) {
          process.off(signal, stopSignal);
        }
      }
      if (redirectTimer) {
        clearInterval(redirectTimer);
      }
    }
  }

  const bound = boundApiPort !== undefined && Number.isInteger(boundApiPort) && boundApiPort > 0
    ? { boundApiPort }
    : {};
  if (!restart || stopRequested) {
    return { code: 0, ...bound, sessions: [] };
  }
  if (!restart.drained) {
    (env.exitProcess ?? process.exit)(UNDRAINED_RESTART_EXIT_CODE);
    return { code: UNDRAINED_RESTART_EXIT_CODE, ...bound, sessions: [] };
  }
  // Coming back: the browser sessions live at the stop go to the
  // replacement — up the channel to the supervisor when this daemon has
  // one, else with the outcome to the supervisor this process becomes.
  const sessions = boundApi?.sessionsAtStop() ?? [];
  if (supervised && sessions.length > 0) {
    link.send({ type: 'stratusd.sessions', sessions });
  }
  // Asked to come back. Whether this process starts the next daemon or
  // exits for its supervisor to is `runServe`'s decision, after the home
  // is released: the claim is held until this returns, and a daemon
  // started before that would be refused as a second one on the home.
  return { code: RESTART_EXIT_CODE, ...bound, sessions };
};
