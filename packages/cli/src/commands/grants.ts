import { escapeControlCharacters } from '@stratusagent/core';
import {
  createFileCommandWhitelist,
  describeAgentGrants,
  describeToolGrant,
  resolveWhitelistPath,
  type AgentGrantsListing,
  type ToolGrant,
} from '@stratusagent/permissions';
import {
  agentsDirPath,
  claimFileLock,
  FileLockHeldError,
  gatewayInfoPath,
  globalConfigPath,
  GRANTS_LOCK_WAIT_MS,
  grantsLockPath,
  resolveConfigLocation,
  stratusHomePath,
  withoutTrailingSlashes,
} from '@stratusagent/state';
import { configCovers, createOperatorCommands } from '../operator-commands.ts';
import { loadServeApprovals } from '../trusted-config.ts';
import { callRunningGateway, gatewayErrorMessage, readGatewayInfo } from '../daemon.ts';
import type { CliStreams, CliEnvironment } from '../environment.ts';
import { writeError, writeLine, writeWarning } from '../io.ts';
import type { ParsedGrantsCommand } from '../parse.ts';
import { offRosterLine, offRosterNote } from '../roster.ts';

// Each grant row is printed escaped. A command scope keeps the tokens of
// the command an agent ran and a conversation grant the destination it
// named, stored as written when someone answered "always allow", so a raw
// escape could clear or hide the rows around it and a newline could print
// a grant that doesn't exist, on the surface meant for auditing what an
// agent may do unattended. The same rule `stratus schedules` and `stratus
// sessions` follow. JSON escapes them already.
const row = (text: string): string => `    ${escapeControlCharacters(text)}`;

/** What `GET /agents/:id/grants` answers, and what the files answer when no daemon is serving. */
interface GrantsListing extends AgentGrantsListing {
  agentId: string;
  configCommands?: string[];
  tools: Array<ToolGrant & { stale?: string }>;
  destinations: Array<AgentGrantsListing['destinations'][number] & { stale?: string }>;
}

/**
 * `stratus grants <agent>` and `stratus grants revoke <agent> …` — the
 * operator's view of what an agent may do unattended, and the way to take
 * one back.
 *
 * Through the running daemon when one says it is serving, and only then
 * from the files, because of the daemon's cache: the store reads each
 * agent's file once per process, so a revoke that edited the file behind a
 * live daemon would leave the policy honouring a grant the listing no
 * longer shows until the next restart. Going through `POST
 * /agents/:id/grants/revoke` is what makes a revoke the next call's answer.
 * A daemon that `gateway.json` names but that does not answer falls back
 * to the files with a warning saying exactly that, since the file is still
 * the truth for the next daemon to start.
 */
export const runGrants = async (
  command: ParsedGrantsCommand,
  streams: CliStreams,
  env: CliEnvironment = {},
): Promise<number> => {
  const agentId = command.agentId;
  const encoded = encodeURIComponent(agentId);
  const gatewayUrl = command.gateway ? command.gateway : (await readGatewayInfo(env))?.url;
  const base = gatewayUrl === undefined ? undefined : withoutTrailingSlashes(gatewayUrl);

  const revocation = command.action === 'revoke'
    ? command.tool !== undefined
      ? { tool: command.tool }
      : command.scope !== undefined
        ? { scope: command.scope }
        : command.destination !== undefined
          ? { destination: command.destination }
          : { origin: command.origin ?? '' }
    : undefined;
  // Echoed escaped like the listing: revoking a grant whose text holds an
  // escape means typing that escape, and the confirmation mustn't run it.
  const named = escapeControlCharacters(revocation?.tool ?? revocation?.scope ?? revocation?.destination ?? revocation?.origin ?? '');
  const scopeShown = escapeControlCharacters(revocation?.scope ?? '');

  const fromFiles = async (): Promise<number> => {
    declared = await localDeclared();
    const store = createFileCommandWhitelist({
      directory: agentsDirPath(env),
      stateHome: stratusHomePath(env),
      warn: (line) => writeWarning(streams.stderr, line),
    });
    if (revocation) {
      // Held from the read this revoke decides on until its bytes land. A
      // daemon reading this agent's grants takes the same lock, so it reads
      // before the revoke or after it, never between. One that read between
      // used to cache the revoked grant and honour it until it restarted,
      // after this command had reported it gone (#184). Async under the lock
      // is safe here, and only here: nothing else in this process waits on it.
      let lock;
      try {
        lock = claimFileLock(grantsLockPath(env), { waitMs: env.grantsLockWaitMs ?? GRANTS_LOCK_WAIT_MS });
      } catch (error) {
        if (error instanceof FileLockHeldError) {
          writeLine(
            streams.stderr,
            `${error.lockPath} was held by another process for longer than the revoke waits, so nothing was revoked. `
            + 'Run the command again; if it keeps happening, a stuck `stratus` process is holding it.',
          );
          return 1;
        }
        throw error;
      }
      let revoked: boolean;
      try {
        revoked = revocation.tool !== undefined
          ? await store.forgetTool(agentId, revocation.tool)
          : revocation.scope !== undefined
            ? await store.forgetScope(agentId, revocation.scope)
            : revocation.destination !== undefined
              ? await store.forgetDestination(agentId, revocation.destination)
              : await store.forgetOrigin(agentId, revocation.origin ?? '');
      } finally {
        lock.release();
      }
      return reportRevocation(revoked);
    }
    const listing: GrantsListing = { agentId, ...describeAgentGrants(await store.grantsFor(agentId)) };
    // The file that was actually read, which during an upgrade is the old
    // `<id>.whitelist.json` — see `resolveWhitelistPath`. Naming the new
    // path here would report a source this command did not consult and
    // which may not exist yet, in the one output whose whole job is to say
    // where an agent's standing grants come from.
    return render(listing, await resolveWhitelistPath(stratusHomePath(env), agentsDirPath(env), agentId));
  };

  const coveredByConfig = (scope: string): boolean => configCovers(declared, scope);

  // Whether the answer came from a serving daemon rather than the files.
  let daemonAnswered = false;

  /**
   * After an answer that found nothing for this id: say so if no agent has
   * it, or a typo reads like an agent with no grants. A daemon's answer is
   * checked against the roster that daemon serves, which a `--config` it was
   * started with decides, and nothing is said when it can't be asked. Not
   * for `--gateway`, whose hint would name the wrong `stratus agents`.
   */
  const noteIfOffRoster = async (): Promise<void> => {
    if (command.gateway) {
      return;
    }
    const note = daemonAnswered
      ? await daemonServes() === false ? offRosterLine(agentId) : undefined
      : await offRosterNote(env, agentId, command.configPath ? { configPath: command.configPath } : {});
    if (note !== undefined) {
      writeLine(streams.stderr, note);
    }
  };

  /** Whether the daemon serves an agent by this id, or undefined when it couldn't say. */
  const daemonServes = async (): Promise<boolean | undefined> => {
    try {
      const response = await callRunningGateway(env, command, base as string, '/api/v1/agents', undefined, 'GET');
      if (!response.ok) {
        return undefined;
      }
      const body = await response.json() as { agents?: unknown };
      return Array.isArray(body.agents)
        ? body.agents.some((agent) => (agent as { id?: unknown } | null)?.id === agentId)
        : undefined;
    } catch {
      return undefined;
    }
  };

  const reportRevocation = async (revoked: boolean): Promise<number> => {
    if (revoked && revocation?.scope !== undefined && coveredByConfig(revocation.scope)) {
      // The stored grant is gone, but the command still runs: config says so
      // too, and saying only "Revoked" would leave the operator believing it
      // now asks.
      writeLine(streams.stdout, `Revoked ${named} for ${agentId}.`);
      writeLine(
        streams.stderr,
        `"${scopeShown}" is also in approvals.commands in config, so it still runs without asking. Remove it there and restart the daemon.`,
      );
      return 0;
    }
    if (!revoked && revocation?.scope !== undefined && coveredByConfig(revocation.scope)) {
      writeLine(
        streams.stderr,
        `"${scopeShown}" comes from approvals.commands in config, not from an approval. Remove it there and restart the daemon.`,
      );
      return 1;
    }
    if (!revoked) {
      writeLine(streams.stderr, `${agentId} has no such grant. \`stratus grants ${agentId}\` lists what exists.`);
      await noteIfOffRoster();
      return 1;
    }
    writeLine(streams.stdout, `Revoked ${named} for ${agentId}.`);
    return 0;
  };

  // What config declares runs without asking. Not a grant, but the question
  // this command answers is "what may this agent do unattended", and leaving
  // it out would answer it wrong. A serving daemon reports its own list; only
  // with no daemon is the global config read here, which is where the next
  // daemon to start would read it.
  let declared: string[] = [];
  // Which file the list came from, named in the output: the daemon's own
  // config, or the one a daemon started the same way would read.
  let configSource = 'the daemon\'s config';
  const localDeclared = async (): Promise<string[]> => {
    // --config when one was given, else STRATUS_CONFIG or discovery, as
    // `stratus serve` resolves it. Every warning reaches stderr: a file that
    // could not be read must not look like a file that allows nothing.
    const location = await resolveConfigLocation(command.configPath ? { configPath: command.configPath } : {}, env);
    configSource = location?.path ?? globalConfigPath(env);
    const warn = (line: string): void => writeWarning(streams.stderr, line);
    return createOperatorCommands(await loadServeApprovals(env, command.configPath, warn), warn).declaredFor(agentId);
  };

  const render = async (answered: GrantsListing, source: string): Promise<number> => {
    // A daemon older than destination grants answers without the key. Filled
    // in before either format, so JSON keeps one schema through an upgrade.
    const listing: GrantsListing = { ...answered, destinations: answered.destinations ?? [], commands: answered.commands ?? [] };
    if (command.format === 'json') {
      writeLine(streams.stdout, JSON.stringify({ ...listing, source, configCommands: declared, configSource }, null, 2));
      return 0;
    }
    if (declared.length > 0) {
      writeLine(
        streams.stdout,
        source.startsWith('from the daemon')
          ? `${agentId} runs these without asking, from approvals.commands in the daemon's config:`
          : `${agentId} runs these without asking, from approvals.commands in ${configSource} (a daemon started with another --config reads that file instead):`,
      );
      for (const entry of declared) {
        writeLine(streams.stdout, row(entry));
      }
    }
    const destinations = listing.destinations;
    const total = listing.tools.length + listing.scopes.length + listing.commands.length + listing.origins.length + destinations.length;
    if (total === 0) {
      writeLine(streams.stdout, `${agentId} has no standing grants beyond the built-in safe list (${source}).`);
      writeLine(streams.stdout, 'An "always allow" answered on one of its gated calls creates one.');
      await noteIfOffRoster();
      return 0;
    }
    writeLine(streams.stdout, `${agentId} may do this unattended, beyond the built-in safe list (${source}):`);
    if (listing.tools.length > 0) {
      writeLine(streams.stdout, '  tools');
      for (const grant of listing.tools) {
        const by = grant.grantedBy ? ` by ${grant.grantedBy}` : '';
        const stale = grant.stale ? `  — stale: ${grant.stale}` : '';
        writeLine(streams.stdout, row(`${describeToolGrant(grant)}  (granted ${grant.grantedAt}${by})${stale}`));
      }
    }
    if (listing.commands.length > 0) {
      writeLine(streams.stdout, '  commands by name (any arguments, inside its workspace)');
      for (const grant of listing.commands) {
        const by = grant.grantedBy ? ` by ${grant.grantedBy}` : '';
        writeLine(streams.stdout, row(`${grant.command}  (granted ${grant.grantedAt}${by})`));
      }
    }
    if (listing.scopes.length > 0) {
      writeLine(streams.stdout, '  commands');
      for (const scope of listing.scopes) {
        writeLine(streams.stdout, row(scope.description));
      }
    }
    if (listing.origins.length > 0) {
      writeLine(streams.stdout, '  sites');
      for (const origin of listing.origins) {
        writeLine(streams.stdout, row(origin.description));
      }
    }
    if (destinations.length > 0) {
      writeLine(streams.stdout, '  conversations');
      for (const grant of destinations) {
        const by = grant.grantedBy ? ` by ${grant.grantedBy}` : '';
        const stale = grant.stale ? `  — stale: ${grant.stale}` : '';
        writeLine(streams.stdout, row(`${grant.description}  (granted ${grant.grantedAt}${by})${stale}`));
      }
    }
    writeLine(streams.stdout, `Take one back: stratus grants revoke ${agentId} --tool <name> | --scope "<command>" | --origin <origin> | --destination <channel:id>`);
    return 0;
  };

  if (!base) {
    return fromFiles();
  }

  // The daemon's own approvals.commands, or undefined when it couldn't be
  // asked or its answer couldn't be read: not knowing is not "none".
  const configCommandsFromDaemon = async (): Promise<string[] | undefined> => {
    try {
      const listing = await callRunningGateway(env, command, base as string, `/api/v1/agents/${encoded}/grants`, undefined, 'GET');
      if (!listing.ok) {
        return undefined;
      }
      const body = await listing.json() as GrantsListing;
      return Array.isArray(body.configCommands) ? body.configCommands : [];
    } catch {
      return undefined;
    }
  };

  let response: Response;
  try {
    response = revocation
      ? await callRunningGateway(env, command, base, `/api/v1/agents/${encoded}/grants/revoke`, revocation)
      : await callRunningGateway(env, command, base, `/api/v1/agents/${encoded}/grants`, undefined, 'GET');
  } catch (error) {
    if (command.gateway) {
      throw error;
    }
    // Named by the file, not answering: a daemon that crashed leaves the
    // file behind. The files are still the truth for the next one to
    // start, so act on them — and say so, because if a daemon *is* alive
    // behind a broken API it keeps its cached view until it restarts.
    writeLine(
      streams.stderr,
      `Warning: ${gatewayInfoPath(env)} names a daemon at ${base}, but it did not answer `
      + `(${error instanceof Error ? error.message : String(error)}). `
      + `${revocation ? 'Revoking in' : 'Reading'} ${await resolveWhitelistPath(stratusHomePath(env), agentsDirPath(env), agentId)} instead; `
      + 'a daemon that is running will not notice until it restarts.',
    );
    return fromFiles();
  }
  daemonAnswered = true;
  if (response.status === 404 && revocation) {
    // Whether the scope is a config entry is the daemon's config's answer;
    // ask it rather than reading a config this client may not share.
    const listed = await configCommandsFromDaemon();
    if (listed === undefined && revocation.scope !== undefined) {
      writeLine(streams.stderr, `${agentId} has no such grant. \`stratus grants ${agentId}\` lists what exists.`);
      writeLine(
        streams.stderr,
        `Warning: could not ask the daemon whether approvals.commands in its config allows "${scopeShown}".`,
      );
      return 1;
    }
    declared = listed ?? [];
    return reportRevocation(false);
  }
  if (!response.ok) {
    writeError(streams.stderr, await gatewayErrorMessage(response));
    return 1;
  }
  if (revocation) {
    if (revocation.scope !== undefined) {
      const checked = await configCommandsFromDaemon();
      if (checked === undefined) {
        // Not knowing is not the same as "nothing in config covers it".
        writeLine(streams.stdout, `Revoked ${named} for ${agentId}.`);
        writeLine(
          streams.stderr,
          `Warning: could not ask the daemon whether approvals.commands in its config still allows "${scopeShown}". `
          + `\`stratus grants ${agentId}\` lists what config allows.`,
        );
        return 0;
      }
      declared = checked;
    }
    return reportRevocation(true);
  }
  const listing = await response.json() as GrantsListing;
  declared = listing.configCommands ?? [];
  return render(listing, `from the daemon at ${base}`);
};
