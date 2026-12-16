import { randomUUID } from 'node:crypto';
import {
  AgentRunner,
  ContributionRegistry,
  createRoutedMemoryStore,
  EventBus,
  SkillRegistry,
  ToolRegistry,
  missingSkillRequirements,
  describeToolAllowlistFinding,
  escapeControlCharacters,
  redactSecrets,
  unmatchedToolAllowlist,
  type AgentDefinition,
  type AgentRuntimeContext,
  type AgentMemoryStore,
  type Executor,
  type ExecutorContribution,
  type JsonObject,
  type JsonValue,
  type MemoryStoreContribution,
  type ProviderCallGuard,
  type ProviderContribution,
  type Session,
  type StratusEvent,
} from '@stratusagent/core';
import { createLocalCommandExecutor } from '@stratusagent/executor-local';
import { loadPlugins, type LoadedPlugin } from '@stratusagent/plugins';
import {
  createForgetTool,
  createPinTool,
  createRecallTool,
  createRememberTool,
  GATEWAY_ONLY_TOOL_NAMES,
  loadStratusSkill,
} from '@stratusagent/agents';
import {
  BUILTIN_EXECUTOR_NAME,
  BUILTIN_MEMORY_STORE_NAME,
  createDemoTool,
  toolsForRuntime,
  createFileCredentialResolver,
  credentialValuesFor,
  storedSecretValues,
  runtimeKeyValues,
  createHomeMemoryStore,
  createRuntimeProvider,
  loadRosterSouls,
  defaultApiKeyEnvName,
  unlistedToolsFor,
  isSignedInRuntime,
  loadCredentials,
  loadOperatorSkills,
  migrateLegacyMemory,
  readNonEmptyString,
  readProcessEnv,
  resolveRuntimeConfig as resolveStateRuntimeConfig,
  createAgentWorkspaces,
  createPluginStateDirectories,
  createHostProtectedPaths,
  describeServingModel,
  discoverConfigLocation,
  type RuntimeSelection,
  type RuntimeConfig,
  type IgnoredUntrustedConfig,
} from '@stratusagent/state';
import { createApprovalPolicy } from './approvals.ts';
import type { CliStreams, CliEnvironment } from './environment.ts';
import { formatEvent } from './events.ts';
import { escapeControlCharactersKeepingLines, writeLine, writeWarning, stringifyValue } from './io.ts';
import { quoteShellArg } from './prompter.ts';
import type { CliApprovalMode, ParsedRunCommand } from './parse.ts';
import { externalContentGated, loadServePlugins, loadServeRuntimeSelection, reviewSettingsIn } from './trusted-config.ts';

/**
 * Kept with its historical CLI signature: a parsed run command is a
 * RuntimeSelection plus CLI-only fields the resolver ignores.
 *
 * Those fields are *permitted*, not required. Demanding a whole
 * `ParsedRunCommand` made the type claim the resolver cared about
 * `approvals`, `format`, and `events` — it reads none of them — so every
 * caller with a selection in hand had to invent values to get past it.
 */
export const resolveRuntimeConfig = (
  command: RuntimeSelection & Partial<Omit<ParsedRunCommand, keyof RuntimeSelection>>,
  env: CliEnvironment = {},
): Promise<RuntimeConfig> => resolveStateRuntimeConfig(command, env);

/**
 * Says that discovery passed over a project config that won't load, and
 * which file the run uses instead. Asked before the run resolves, not after,
 * so it is said even when that run then fails for another reason: "no
 * provider is configured" with nothing about the broken file in this folder
 * would send someone to setup for the wrong problem. A global config that
 * can't be read is the resolver's error to report, so nothing is said here.
 */
export const warnOnSkippedConfig = async (
  selection: Pick<RuntimeSelection, 'configPath'>,
  env: CliEnvironment,
  streams: CliStreams,
): Promise<void> => {
  const { location, skipped } = await discoverConfigLocation(selection, env).catch(() => ({ location: undefined, skipped: undefined }));
  if (skipped !== undefined) {
    writeLine(
      streams.stderr,
      // The reason can quote the file: Node's JSON errors do.
      `Warning: skipping ${escapeControlCharacters(skipped.path)}, which can't be used (${escapeControlCharacters(skipped.reason)}). `
        + `This run uses ${location?.path ?? 'the built-in defaults'} instead.`,
    );
  }
};

/**
 * Says, once the run is up, what an auto-discovered project config asked
 * for and did not get. The resolver only records it — nothing is logging
 * while a run resolves — and a persona that silently failed to apply would
 * read as the agent ignoring its instructions rather than as the trust
 * decision it is.
 */
export const warnOnUntrustedConfig = (runtime: RuntimeConfig, streams: CliStreams, soulFlag = true): void => {
  warnOnIgnoredConfig(runtime.ignoredFromUntrustedConfig, streams, soulFlag);
  // Nothing named this provider, so say once where it came from.
  if (runtime.inferredProvider !== undefined) {
    writeLine(
      streams.stderr,
      `No provider is set, so this runs on ${runtime.inferredProvider}, the only one signed in. Pick a default in \`stratus setup\` → Providers to make it explicit.`,
    );
  }
};

/** The environment variable that names each refused key, as the resolver reads it. */
const ENV_FOR_PROMPT_KEY: Record<IgnoredUntrustedConfig['keys'][number], string> = {
  soul: 'STRATUS_SOUL',
  systemPrompt: 'STRATUS_SYSTEM_PROMPT',
};

/**
 * The way out of a refused persona, as one sentence. `--config` trusts the
 * file; the other way is the operator's own channel for the key — the
 * `--soul` flag where the command takes one (`run` and `chat`; `serve` and
 * `doctor` do not, and a notice sending the operator to a flag the daemon
 * refuses is a notice that cost a restart), the environment otherwise.
 * Never "move the key to ~/.stratus/config.json": the project file that
 * caused this shadows the global one in discovery, so a key moved there
 * would go on being unset for every run started here.
 */
export const ignoredConfigRemedy = (ignored: IgnoredUntrustedConfig, soulFlag: boolean): string => {
  const environment = (keys: IgnoredUntrustedConfig['keys']): string =>
    `set ${keys.map((key) => ENV_FOR_PROMPT_KEY[key]).join(' / ')}`;
  const rest = ignored.keys.filter((key) => key !== 'soul');
  // The flag restores only the soul: when the preamble was refused too,
  // a remedy that stopped at --soul would leave it silently unset.
  const otherWay = soulFlag && ignored.keys.includes('soul')
    ? (rest.length === 0 ? 'pass --soul <path>' : `pass --soul <path> and ${environment(rest)}`)
    : environment(ignored.keys);
  return `Run with --config ${quoteShellArg(ignored.path)} to trust that file, or ${otherWay}.`;
};

/** `soulFlag`: whether the command printing this takes `--soul` — see {@link ignoredConfigRemedy}. */
export const warnOnIgnoredConfig = (
  ignored: IgnoredUntrustedConfig | undefined,
  streams: CliStreams,
  soulFlag = true,
): void => {
  if (!ignored) {
    return;
  }
  const keys = ignored.keys.join(' and ');
  writeLine(
    streams.stderr,
    `ignoring ${keys} in ${ignored.path}: what an agent is told is not a decision an auto-discovered config gets to make. `
    + ignoredConfigRemedy(ignored, soulFlag),
  );
};

/**
 * A saved subscription sign-in silently demoted to per-token billing is the
 * one config surprise that costs money — an API key in the environment
 * outranks the stored credential, and the run otherwise looks identical.
 * Detected from the resolved config: an apiKey where the stored credential
 * is a subscription token means the environment won.
 */
export const warnOnCredentialOverride = async (
  runtime: RuntimeConfig,
  streams: CliStreams,
  env: CliEnvironment = {},
): Promise<void> => {
  if (runtime.provider === 'demo') {
    return;
  }
  const credentials = await loadCredentials(env);
  const processEnv = readProcessEnv(env);
  // The resolver records the variable that actually won — guessing it here
  // would name the wrong one whenever a custom apiKeyEnv supplied the key,
  // sending the reader to unset something that was never the cause.
  const primaryOverride = isSignedInRuntime(runtime) && runtime.apiKey !== undefined
    ? { provider: runtime.provider, envVar: runtime.apiKeyEnvVar }
    : undefined;
  // Both subscription sign-ins demote the same way: a Claude setup token
  // and the codex ChatGPT marker each lose to an environment API key, and
  // the run otherwise looks identical while billing per token.
  for (const target of ['anthropic', 'codex'] as const) {
    if (credentials[target]?.type !== 'oauth_token') {
      continue;
    }
    const planName = target === 'anthropic'
      ? 'Claude subscription sign-in'
      : 'ChatGPT (codex login) sign-in';
    const primary = primaryOverride?.provider === target ? primaryOverride.envVar : undefined;
    // A fallback demoted the same way costs exactly as much, and only bites
    // once the primary is already failing — the worst moment to discover it.
    // The fallback path consults the provider's own conventional variable.
    const conventionalVar = defaultApiKeyEnvName(target);
    const fallbackVar = runtime.fallback?.provider === target
      && runtime.fallback.apiKey !== undefined
      && readNonEmptyString(processEnv[conventionalVar]) === runtime.fallback.apiKey
      ? conventionalVar
      : undefined;
    const culprit = primary ?? fallbackVar;
    if (!culprit) {
      continue;
    }
    writeLine(
      streams.stderr,
      `Warning: ${culprit} in your environment outranks the ${planName} saved by \`stratus setup\`, `
      + `so ${primary ? 'this run is' : 'a fallback retry would be'} billed per token instead of through your plan. `
      + 'Unset it to use the subscription, or run `stratus doctor` to see everything that is being overridden.',
    );
  }
};

// The shared wiring behind every conversational command: memory (with
// legacy migration), tools, events, provider (with fallback), and the
// agent the runtime resolved. run uses it for one shot; chat keeps the
// runner alive and resumes the same session turn after turn.
/**
 * What `run` and `chat` say when no soul resolves. No agent is defined in
 * code to answer instead, so the command names the ways to get one rather
 * than talking as a persona nobody made.
 */
export const NO_AGENT_TO_RUN = 'No agent to run: no soul is set. Create your first agent with `stratus setup` '
  + 'or `stratus agent new`, or pass --soul <path>.';

/**
 * What `run` and `chat` say when no soul resolves, for this home: with
 * agents on the roster but none the default, it names them, since making
 * another would not help. A roster that will not load gets the plain advice;
 * `stratus doctor` names what is wrong with it.
 */
export const noAgentToRun = async (env: CliEnvironment): Promise<string> => {
  let entries: Awaited<ReturnType<typeof loadRosterSouls>> = [];
  try {
    entries = await loadRosterSouls(env, () => {});
  } catch {
    return NO_AGENT_TO_RUN;
  }
  if (entries.length === 0) {
    return NO_AGENT_TO_RUN;
  }
  const named = entries.map((entry) => `${entry.soul.agent.id}: ${entry.path}`).join(', ');
  return `No default agent is set. Pass --soul with one of yours (${named}), `
    + 'or pick a default with `stratus setup` → Agent.';
};

export const createAgentRuntime = async (
  streams: CliStreams,
  options: {
    events?: boolean;
    /** Replaces the default event printer when provided. */
    onEvent?: (event: StratusEvent) => void;
    /** Answers --approvals ask questions when the caller owns stdin. */
    askApproval?: (prompt: string) => Promise<string>;
    runtime: RuntimeConfig;
    approvals?: CliApprovalMode;
    /** The mode came from `defaultApprovalMode`, not from a flag. */
    approvalsDefaulted?: boolean;
    /** Unflagged under the review posture: `open` with the review's rules (`unflaggedApprovals`). */
    approvalsPosture?: 'review';
    maxTurns?: number;
    env?: CliEnvironment;
    /** The config this command was pinned to, for reading its `plugins` block. */
    configPath?: string;
  },
) => {
  const soul = options.runtime.soul;
  if (soul === undefined) {
    throw new Error(NO_AGENT_TO_RUN);
  }
  const runEnv = options.env ?? {};
  await migrateLegacyMemory(runEnv);
  // Routed, as the daemon's is: the memory tools register before the
  // plugins load (so a plugin cannot claim their names), and the store
  // they hold answers per call with whichever the trusted config selected
  // once the plugins are up.
  const fileMemory = createHomeMemoryStore(runEnv);
  let selectedMemory: AgentMemoryStore = fileMemory;
  const memory = createRoutedMemoryStore(() => selectedMemory);

  const tools = new ToolRegistry();
  tools.register(createDemoTool());
  tools.register(createRememberTool(memory));
  tools.register(createRecallTool(memory));
  tools.register(createForgetTool(memory));
  tools.register(createPinTool(memory));

  // The same skills the daemon would serve, from the same directory, for
  // the same reason the plugins below match: a skill that routes in
  // `stratus run` routes in `stratus serve`, and one that is broken is
  // broken (and warned about) in both. The runner registers `skill.read`
  // itself, gated on the soul enabling any skill.
  const skills = new SkillRegistry();
  // The built-in `stratus` skill first, as the daemon registers it, so a
  // local run's agent can read how its own install works too.
  try {
    skills.register(await loadStratusSkill());
  } catch (error) {
    writeLine(streams.stderr, `Warning: the built-in stratus skill did not load (${error instanceof Error ? error.message : String(error)}). Reinstall Stratus.`);
  }
  await loadOperatorSkills(runEnv, skills, (line) => {
    writeWarning(streams.stderr, line);
  });

  const bus = new EventBus({
    onError: (error) => {
      writeWarning(streams.stderr, `event handler failed: ${error instanceof Error ? error.message : String(error)}`);
    },
  });
  if (options.onEvent) {
    const onEvent = options.onEvent;
    bus.subscribe(async (event) => {
      onEvent(event);
    });
  } else if (options.events ?? true) {
    bus.subscribe(async (event) => {
      const line = formatEvent(event);
      if (line) {
        writeLine(streams.stdout, line);
      }
    });
  }

  // The same plugins the daemon would load, from the same trusted config,
  // so a tool that works in `stratus run` works in `stratus serve` and a
  // tool that is missing is missing in both. A local test that silently ran
  // a different toolset than the daemon would be worse than no local test.
  const pluginsConfig = await loadServePlugins(runEnv, options.configPath, (line) => {
    writeWarning(streams.stderr, line);
  });
  const loadedPlugins: LoadedPlugin[] = [];
  const providers = new ContributionRegistry<ProviderContribution>();
  const memoryStores = new ContributionRegistry<MemoryStoreContribution>();
  const executors = new ContributionRegistry<ExecutorContribution>();
  // A budget a plugin enforces in the daemon holds here too: same guards,
  // asked before every model call this run makes.
  const providerCallGuards: ProviderCallGuard[] = [];
  if (Object.keys(pluginsConfig).length > 0) {
    const result = await loadPlugins({
      config: pluginsConfig,
      host: {
        resolve: (specifier) => import.meta.resolve(specifier),
        import: (specifier) => import(specifier),
      },
      tools,
      skills,
      bus,
      providers,
      memory: memoryStores,
      executors,
      // No channel registry and no transport secrets: a local run has no
      // channels, so a channel plugin's registration is recorded and goes
      // nowhere, and its request for its secrets is refused with a message
      // that says so rather than answered with an empty roster.
      credentials: createFileCredentialResolver(runEnv),
      workspaces: createAgentWorkspaces(runEnv),
      stateDirectories: createPluginStateDirectories(runEnv),
      protectedPaths: createHostProtectedPaths(runEnv, options.configPath !== undefined ? { configPath: options.configPath } : {}),
      providerCallGuards,
    });
    loadedPlugins.push(...result.loaded);
    for (const failure of result.failures) {
      writeWarning(streams.stderr, `plugin ${failure.package} did not load: ${failure.reason}`);
    }
  }

  // Handed back so a command can release what a plugin acquired — a browser
  // above all. A one-shot `stratus run` that left a Chromium behind would
  // be a leak per invocation. Defined before anything after the load can
  // fail, because a refusal below — a selection nothing registers, a
  // provider factory that throws — has the same plugins to release and no
  // caller yet to release them: the callers' `finally` only begins once
  // this returns.
  const disposePlugins = async (): Promise<void> => {
    for (const plugin of loadedPlugins) {
      try {
        await plugin.instance.dispose?.();
      } catch (error) {
        writeWarning(
          streams.stderr,
          `plugin ${plugin.package} failed to shut down: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  };

  try {
    // The same selections the daemon makes, from the same trusted keys, and
    // the same refusal: a run that quietly fell back to the host's executor
    // when the operator selected a sandbox would be the local test lying
    // about what the daemon does.
    const warnTrusted = (line: string): void => {
      writeWarning(streams.stderr, line);
    };
    const executorName = (await loadServeRuntimeSelection('executor', runEnv, options.configPath, warnTrusted)) ?? BUILTIN_EXECUTOR_NAME;
    let executor: Executor | undefined;
    if (executorName !== BUILTIN_EXECUTOR_NAME) {
      const contribution = executors.get(executorName);
      if (!contribution) {
        throw new Error(
          `The config selects executor ${executorName}, which no loaded plugin registers`
          + (executors.names().length > 0 ? ` (registered: ${executors.names().join(', ')})` : '')
          + `. Enable the plugin that contributes it, or set executor to ${BUILTIN_EXECUTOR_NAME}.`,
        );
      }
      executor = contribution.executor;
    }
    const memoryName = (await loadServeRuntimeSelection('memoryStore', runEnv, options.configPath, warnTrusted)) ?? BUILTIN_MEMORY_STORE_NAME;
    if (memoryName !== BUILTIN_MEMORY_STORE_NAME) {
      const contribution = memoryStores.get(memoryName);
      if (!contribution) {
        throw new Error(
          `The config selects memoryStore ${memoryName}, which no loaded plugin registers`
          + (memoryStores.names().length > 0 ? ` (registered: ${memoryStores.names().join(', ')})` : '')
          + `. Enable the plugin that contributes it, or set memoryStore to ${BUILTIN_MEMORY_STORE_NAME}.`,
        );
      }
      selectedMemory = contribution.store;
    }

    // The Claude Code runtime executes kernel tools by calling back into the
    // runner built just below — late-bound because the runner needs the
    // provider first.
    let hostedRunner: AgentRunner | undefined;
    // What a failed turn's text and the fallback warning are masked against,
    // the set the daemon uses: the keys this runtime resolved, every value
    // the credentials file holds, and what the agent's listed credentials
    // resolve to now (the environment's included). Read per failure, so a
    // key stored while a chat runs is covered.
    const runtimeKeys = runtimeKeyValues(options.runtime);
    const failureSecrets = async (session: Session): Promise<string[]> => [
      ...runtimeKeys,
      ...await storedSecretValues(runEnv),
      ...await credentialValuesFor(createFileCredentialResolver(runEnv), session.agent),
    ];
    const runtimeProvider = createRuntimeProvider(
      options.runtime,
      async (error, session) => {
        const fallback = options.runtime.provider === 'demo' ? undefined : options.runtime.fallback;
        // When the store can't be read, the runtime's own keys are still masked.
        const secrets = await failureSecrets(session).catch(() => runtimeKeys);
        writeLine(
          streams.stderr,
          `Warning: the default model failed (${escapeControlCharacters(redactSecrets(error instanceof Error ? error.message : String(error), secrets))}); falling back to ${fallback?.model ?? 'the fallback model'}.`,
        );
      },
      async (session, call, context) => {
        if (!hostedRunner) {
          throw new Error('The Stratus runtime is not ready to execute tools yet.');
        }
        return hostedRunner.executeHostedToolCall(session, call, context);
      },
      options.maxTurns,
      undefined,
      providers,
    );

    const approvalMode = options.approvals ?? 'always';
    // What a soul with no `tools:` list may call, read from the home the
    // way the daemon reads it: every tool on one an older build set up.
    const unlistedTools = unlistedToolsFor(runEnv);
    const runner = new AgentRunner({
      provider: runtimeProvider,
      // demo.echo only for the demo provider, which is what calls it.
      tools: toolsForRuntime(tools, options.runtime),
      executor: executor ?? createLocalCommandExecutor(),
      approvals: createApprovalPolicy(
        approvalMode,
        streams,
        options.env ?? {},
        options.askApproval,
        options.approvalsDefaulted ?? false,
        approvalMode === 'open'
          ? {
              gateExternalContent: await externalContentGated(runEnv, options.configPath, soul.agent.id),
              ...(options.approvalsPosture === 'review'
                ? {
                    review: await reviewSettingsIn(runEnv, options.configPath, soul.agent.id) ?? {},
                    // Read per call, like the daemon's: a store that can't
                    // be read rejects, and the call asks.
                    secretsFor: () => credentialValuesFor(createFileCredentialResolver(runEnv), soul.agent),
                  }
                : {}),
            }
          : {},
      ),
      bus,
      skills,
      memory,
      ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
      providerCallGuards,
      unlistedTools,
      failureSecrets,
    });

    hostedRunner = runner;
    await runner.initialize();

    // A soul is a full identity: persona, tools, memory id.
    const agent: AgentDefinition = soul.agent;

    // The same advisory the daemon gives at roster load, from the same
    // kernel check: a soul enabling a skill whose `requires:` its `tools:`
    // does not cover must warn here too, or the local test stays silent
    // about a configuration `stratus serve` flags.
    for (const { skill, missing } of missingSkillRequirements(agent, skills)) {
      writeLine(
        streams.stderr,
        // `requires:` is the skill's own text, and a skill can come from
        // someone else's repo.
        `Warning: agent ${agent.id} enables skill ${skill.id}, which expects tools the agent is not allowed: ${escapeControlCharacters(missing.join(', '))}`,
      );
    }

    // A soul with no `tools:` list gets only the tools registered as safe,
    // on a home this build set up. Said here as the daemon says it at
    // roster load, because an agent that cannot run a shell or write a
    // file, and is never told so, looks broken rather than restricted. The
    // built-in agent has `tools: ["*"]`, and on a home an older build set
    // up an omitted list is every tool, as it always was there.
    if (agent.tools === undefined && unlistedTools === 'safe') {
      writeLine(
        streams.stderr,
        `Warning: agent ${agent.id} has no tools: list, so it gets only safe tools (reads and memory)`
          + ' — add tools: [...] to its soul to give it more, or tools: ["*"] for every tool',
      );
    }

    // And the same for the tools themselves, after `initialize()` so the
    // plugins have registered theirs: an allowlist entry naming a tool
    // nothing provides grants nothing and says nothing, and a soul made only
    // of those runs with no tools while its persona still talks about them.
    const finding = unmatchedToolAllowlist(
      agent,
      tools.describe().map((tool) => tool.name),
      {
        mayRegister: loadedPlugins.flatMap(
          (plugin) => plugin.manifest.contributes.toolsDiscovered.map((declared) => declared.namespace),
        ),
        // A local run has no dispatcher, store, or channels, so it registers
        // none of the daemon's tools. A soul written for `stratus serve` is
        // not wrong for naming them here — it is in the wrong process.
        elsewhere: GATEWAY_ONLY_TOOL_NAMES,
      },
    );
    for (const line of finding ? describeToolAllowlistFinding(agent.id, finding) : []) {
      writeWarning(streams.stderr, line);
    }
    // The kernel leaves this one to the host, because only the host knows
    // which process it is not.
    if (finding && finding.elsewhere.length > 0) {
      writeLine(
        streams.stderr,
        `Warning: agent ${agent.id} lists ${finding.elsewhere.join(', ')}, which only the daemon provides`
          + ' — the names are right, but stratus run cannot call them; stratus serve can',
      );
    }


    // The built-in executor keeps the name it has always recorded; a
    // contributed one records the name it registered under — on every
    // provider's session, since where a command ran is not a question only
    // demo runs get to answer.
    const executorRecord = executor ? executorName : 'local-command';
    const metadata: JsonObject = options.runtime.provider === 'demo'
      ? { provider: 'demo', executor: executorRecord }
      : {
          provider: options.runtime.provider,
          // A contributed provider may leave the model to its own default.
          ...(options.runtime.model !== undefined ? { model: options.runtime.model } : {}),
          ...(options.runtime.provider === 'openai' ? { baseUrl: options.runtime.baseUrl } : {}),
          executor: executorRecord,
        };

    // What the agent is told about how it runs. No `soulReloads`: a run reads
    // its soul once, before it starts, so an edit reaches the next run and
    // not the next turn of this one.
    const runtimeContext: AgentRuntimeContext = {
      ...(options.runtime.soulPath !== undefined && options.runtime.soul !== undefined
        ? { soulPath: options.runtime.soulPath }
        : {}),
      workspace: createAgentWorkspaces(runEnv).forAgent(agent.id),
      ...(options.runtime.language !== undefined ? { language: options.runtime.language } : {}),
      // Not on the fallback when the run starts; the fallback wrapper marks
      // the request itself if it takes over.
      model: describeServingModel(options.runtime, false),
    };

    return { runner, agent, metadata, runtimeContext, disposePlugins };
  } catch (error) {
    await disposePlugins();
    throw error;
  }
};

export const runSingleLoop = async (
  prompt: string,
  streams: CliStreams,
  options: {
    events?: boolean;
    runtime: RuntimeConfig;
    approvals?: CliApprovalMode;
    /** The mode came from `defaultApprovalMode`, not from a flag. */
    approvalsDefaulted?: boolean;
    /** Unflagged under the review posture: `open` with the review's rules (`unflaggedApprovals`). */
    approvalsPosture?: 'review';
    maxTurns?: number;
    env?: CliEnvironment;
    configPath?: string;
    /** Called once the runtime is built, just before the run starts. */
    onReady?: () => void;
    /** Stops the turn, its tools included (`stopTurnOnInterrupt`). */
    signal?: AbortSignal;
  },
): Promise<Session> => {
  const { runner, agent, metadata, runtimeContext, disposePlugins } = await createAgentRuntime(streams, options);
  try {
    options.onReady?.();
    return await runner.run({
      sessionId: randomUUID(),
      agent,
      userMessage: prompt,
      metadata,
      runtime: runtimeContext,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
  } finally {
    // Even when the run failed: a plugin that started a browser started it
    // before the turn could fail.
    await disposePlugins();
  }
};

export const printSessionSummary = (session: Session, streams: CliStreams): void => {
  writeLine(streams.stdout);
  writeLine(streams.stdout, 'Messages');

  for (const message of session.messages) {
    if (message.role === 'assistant' && message.toolCalls && message.toolCalls.length > 0) {
      const calls = message.toolCalls
        .map((call) => `${call.toolName}(${JSON.stringify(call.input)})`)
        .join(', ');
      const prefix = message.content ? `${message.content} ` : '';
      writeLine(streams.stdout, escapeControlCharactersKeepingLines(`[assistant] ${prefix}→ tool call ${calls}`));
      continue;
    }

    if (message.role === 'assistant' && message.content.length === 0) {
      // A turn nobody asked for that said nothing — see `RunInput.addressed`.
      continue;
    }
    const nameSuffix = message.name ? `:${message.name}` : '';
    const content = message.role === 'tool' ? stringifyValue(JSON.parse(message.content) as JsonValue) : message.content;
    writeLine(streams.stdout, escapeControlCharactersKeepingLines(`[${message.role}${nameSuffix}] ${content}`));
  }
};

export const formatRuntimeBanner = (runtime: RuntimeConfig): string => {
  const soulSuffix = runtime.soul ? ` as ${runtime.soul.agent.name}` : '';

  if (runtime.provider === 'demo') {
    return `Starting Stratus Agent local loop with provider=demo${soulSuffix}`;
  }

  // A plugin's provider may leave its model unset, and its own default serves.
  const modelSuffix = runtime.model !== undefined ? ` model=${runtime.model}` : '';
  const fallbackSuffix = runtime.fallback ? ` fallback=${runtime.fallback.model}` : '';
  return `Starting Stratus Agent local loop with provider=${runtime.provider}${modelSuffix}${fallbackSuffix}${soulSuffix}`;
};
