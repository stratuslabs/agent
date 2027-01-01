import {
  BUILTIN_PROVIDER_NAMES,
  describeEffort,
  resolveEffort,
  type EffortLevel,
  ToolRegistry,
  type AgentModelContext,
  type ContributionRegistry,
  type ProviderContribution,
  type JsonValue,
  type ModelProvider,
  type ProviderCallUsage,
  type ProviderRequest,
  type ProviderResponse,
  type Session,
} from '@stratusagent/core';
import { defineLocalCommandTool } from '@stratusagent/executor-local';
import {
  CODEX_THREAD_METADATA_KEY,
  createOpenAICompatibleProvider,
  createProviderResponseBuilder,
  defineProvider,
  hasHostedToolSideEffects,
  SDK_SESSION_AUTH_METADATA_KEY,
  SDK_SESSION_METADATA_KEY,
  SDK_SESSION_USAGE_METADATA_KEY,
  TOOL_CALL_EXTRAS_METADATA_KEY,
  type HostedToolExecutor,
} from '@stratusagent/providers';
import { ContextOverflowError, HostRefusalError } from '@stratusagent/core';
// Types only, erased at build: the provider packages are loaded with
// `import()` when an agent first runs on one (see `loadProviderPackage`),
// so a host never loads one its agents do not use, and the CLI installs
// with none of them.
import type { ClaudeCodeQueryFn } from '@stratusagent/provider-claude-code';
import type { CodexRunTurn } from '@stratusagent/provider-codex';
import { chatgptSignInLocation, openChatGPTSignInFile } from './chatgpt-sign-in.ts';
import type { RuntimeConfig } from './config.ts';
import type { StateEnvironment } from './environment.ts';
import { packageOnDisk } from './package-on-disk.ts';
import { isRegisteredProviderName, registeredProviderNameOf } from './provider-names.ts';

/** The tool the demo provider calls, and only it: see `toolsForRuntime`. */
export const DEMO_TOOL_NAME = 'demo.echo';

export const createDemoTool = () =>
  defineLocalCommandTool({
    name: DEMO_TOOL_NAME,
    activity: 'echoing a message',
    description: 'Return a tiny transformed summary for CLI demos through a real local process.',
    // It does spawn a process, but a fixed one: `node -e` over a script this
    // tool builds, with the model's text placed as a JSON string literal and
    // no shell involved. Nothing the model says becomes a command.
    risk: 'safe',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to echo back through the local process.' },
      },
      required: ['text'],
    },
    async createCommand(input) {
      const text = typeof input.text === 'string' ? input.text : '';
      const normalized = text.trim() || 'empty input';
      const script = `const text = ${JSON.stringify(normalized)}; console.log(JSON.stringify({ received: text, uppercase: text.toUpperCase(), length: text.length }));`;

      return {
        command: process.execPath,
        args: ['-e', script],
      };
    },
    parseResult(result) {
      return JSON.parse(result.stdout) as JsonValue;
    },
  });

/**
 * The host's tool registry with some names left out, read live: a tool
 * the host registers or drops after the runner was built (a plugin
 * reconnecting) is seen at once. A registration through it still lands
 * on the host's registry, as it would have without it, so a runner that
 * registers `skill.read` itself puts it where every other runner reads.
 * `describe` comes from `ToolRegistry` and reads `list`.
 */
class ToolRegistryWithout extends ToolRegistry {
  readonly #host: ToolRegistry;
  readonly #hidden: ReadonlySet<string>;

  constructor(host: ToolRegistry, hidden: Iterable<string>) {
    super();
    this.#host = host;
    this.#hidden = new Set(hidden);
  }

  override register(tool: Parameters<ToolRegistry['register']>[0]): void {
    this.#host.register(tool);
  }

  override unregister(name: string): boolean {
    return this.#hidden.has(name) ? false : this.#host.unregister(name);
  }

  override get(name: string): ReturnType<ToolRegistry['get']> {
    return this.#hidden.has(name) ? undefined : this.#host.get(name);
  }

  override list(): ReturnType<ToolRegistry['list']> {
    return this.#host.list().filter((tool) => !this.#hidden.has(tool.name));
  }
}

/**
 * The tools a runner on this runtime gets. Hosts register `demo.echo` with
 * the rest of their kernel tools, so it is listed, its name is the
 * kernel's, and a soul naming it is not warned about. But it exists for
 * the offline demo provider, which calls it to show a tool round trip, so
 * only a demo runtime is given it: a real model is never offered it, and
 * a call to it by name is refused like a call to any tool the runner
 * lacks. A fallback is always a real provider, so the primary decides.
 */
export const toolsForRuntime = (tools: ToolRegistry, config: Pick<RuntimeConfig, 'provider'>): ToolRegistry =>
  config.provider === 'demo' ? tools : new ToolRegistryWithout(tools, [DEMO_TOOL_NAME]);

export const createDemoProvider = (): ModelProvider =>
  defineProvider({
    name: 'demo',
    async generate({ session }) {
      const builder = createProviderResponseBuilder();
      const lastMessage = session.messages.at(-1);

      if (lastMessage?.role === 'tool') {
        const result = lastMessage.toolResult;
        if (result?.ok) {
          builder.addText(`The demo.echo tool finished with: ${JSON.stringify(result.output)}`);
        } else {
          builder.addText(`The demo.echo tool did not run (${result?.error ?? 'unknown error'}), so this run ends here.`);
        }
        return builder.done();
      }

      const prompt = [...session.messages].reverse().find((message) => message.role === 'user')?.content?.trim() ?? '';
      const wantsTool = /\b(tool|echo|uppercase|inspect)\b/i.test(prompt);

      builder.addText(`Demo provider ready. Prompt received: ${prompt || '(empty)'}`);

      if (wantsTool) {
        builder.addToolCall({
          id: `${session.id}:call:demo-echo`,
          toolName: DEMO_TOOL_NAME,
          input: { text: prompt },
        });
      } else {
        // addText joins straight onto the text before it (it also carries
        // streamed deltas), so the paragraph break is part of the text.
        builder.addText('\n\nNo tool call was needed, so this run stays text-only. Mention “tool” or “echo” to trigger the demo tool.');
      }

      return builder.done();
    },
  });

/**
 * Session metadata flag marking a conversation as switched to its fallback
 * model. Lives on the session (persisted by the runner's saves) so the
 * documented session-sticky behavior survives daemon restarts and runner
 * rebuilds — a conversation never silently returns to the primary provider.
 */
export const FALLBACK_ACTIVE_METADATA_KEY = 'fallbackActive';

/**
 * Where the Anthropic provider keeps the raw assistant turns it replays
 * (its `RAW_TURNS_METADATA_KEY`). Restated here so state can list and
 * redact it without importing the adapter; a state test holds the two equal.
 */
export const ANTHROPIC_RAW_TURNS_METADATA_KEY = 'anthropicRawTurns';

/**
 * Session metadata that holds model output deliberately never shown to
 * people: the raw turns, thinking blocks included, that a provider hands
 * back verbatim on the next request, and the opaque data (a thought
 * signature) an OpenAI-compatible endpoint attached to a tool call. Stores
 * keep them, because replay needs them; anything that exports, prints or
 * serves a session for people passes it through `redactProviderReplayState`
 * first.
 */
const REPLAY_CONTENT_METADATA_KEYS: readonly string[] = [ANTHROPIC_RAW_TURNS_METADATA_KEY, TOOL_CALL_EXTRAS_METADATA_KEY];

/**
 * A copy of the session without provider replay content (see
 * `REPLAY_CONTENT_METADATA_KEYS`), or the session itself when it has none.
 * Metadata left empty is dropped. The provider-neutral form of the
 * Anthropic adapter's `redactAnthropicRawTurns`, so the CLI and the
 * control API need no adapter to hide it.
 */
export const redactProviderReplayState = (session: Session): Session => {
  const metadata = session.metadata;
  if (!metadata || !REPLAY_CONTENT_METADATA_KEYS.some((key) => key in metadata)) {
    return session;
  }
  const kept = Object.fromEntries(
    Object.entries(metadata).filter(([key]) => !REPLAY_CONTENT_METADATA_KEYS.includes(key)),
  );
  const { metadata: _metadata, ...rest } = session;
  return Object.keys(kept).length > 0 ? { ...rest, metadata: kept } : rest;
};

/**
 * The session metadata keys that describe a provider's view of *this
 * transcript* — the Anthropic raw-turn replay cache, the OpenAI-compatible
 * tool-call extras, the Claude Code SDK session id and its usage totals, the Codex thread id,
 * and the sticky fallback switch. They
 * belong to the messages they were written beside and must not follow a
 * conversation onto a fresh transcript: a harness handed its old session id
 * would resume the old thread, and the rollover that was meant to leave a
 * pre-upgrade prefix behind would carry it forward verbatim. Owned here
 * because this is the one package that already knows all four providers.
 */
export const PROVIDER_STATE_METADATA_KEYS: readonly string[] = [
  FALLBACK_ACTIVE_METADATA_KEY,
  ANTHROPIC_RAW_TURNS_METADATA_KEY,
  TOOL_CALL_EXTRAS_METADATA_KEY,
  SDK_SESSION_METADATA_KEY,
  SDK_SESSION_AUTH_METADATA_KEY,
  SDK_SESSION_USAGE_METADATA_KEY,
  CODEX_THREAD_METADATA_KEY,
];

/**
 * What serves a run, for the prompt: the configured provider and model,
 * the fallback behind them, and whether this conversation has already
 * switched (its `FALLBACK_ACTIVE_METADATA_KEY`). One reading of a resolved
 * config for every host, so the daemon and `stratus run` describe a
 * runtime the same way. A switch that happens mid-turn is marked by the
 * fallback wrapper itself, on the request it hands the fallback.
 */
export const describeServingModel = (config: RuntimeConfig, onFallback: boolean): AgentModelContext => ({
  provider: config.provider,
  ...(config.provider !== 'demo' && config.model !== undefined ? { model: config.model } : {}),
  ...(config.provider !== 'demo' && config.fallback !== undefined
    ? { fallback: { provider: config.fallback.provider, model: config.fallback.model } }
    : {}),
  ...(onFallback ? { onFallback: true } : {}),
});

/**
 * Told once per session, when the primary failed and that session switched
 * to the fallback: the primary's error, and the session that switched. A
 * provider's error text can quote anything it was handed, a stored secret
 * included, so a host that writes it anywhere masks it first (the daemon
 * masks it against the same set a failed turn is masked against). A
 * notice that returns a promise is waited for before the fallback answers.
 */
export type FallbackNotice = (error: unknown, session: Session) => void;

// Wraps the fallback runtime as a provider: the primary model serves every
// turn until it throws, then that session switches to the fallback for
// good. Stickiness is per session, never per provider instance — a pooled
// provider serves many sessions (the gateway), and one session's transient
// failure must not silently reroute every other conversation. The switch
// is recorded in session metadata so it is as durable as the session; the
// in-memory set only covers the window before the next save.
export const createFallbackWrappedProvider = (
  primary: ModelProvider,
  fallback: ModelProvider,
  onFallback: FallbackNotice,
  persistSession?: (session: Session) => Promise<void>,
): ModelProvider => {
  const fallbackSessions = new Set<string>();
  const switchedTo = (session: Session): boolean => session.metadata?.[FALLBACK_ACTIVE_METADATA_KEY] === true
    || fallbackSessions.has(session.id);
  // Either side may itself route to another model and say which.
  const answering = (provider: ModelProvider, session: Session): string => provider.nameFor?.(session) ?? provider.name;

  return {
    name: primary.name,
    // The guards are asked about the model that answers, and after a
    // switch that is the fallback, under this wrapper's borrowed name.
    nameFor: (session) => answering(switchedTo(session) ? fallback : primary, session),
    async generate(request) {
      const switched = switchedTo(request.session);
      if (!switched) {
        const messagesBefore = request.session.messages.length;
        // A primary that asks about a call of its own (`guardCall`) and is
        // refused, or whose guard could not decide, has not failed as a
        // model: the guard said no. Remember what the guard threw, so the
        // catch below ends the turn with it instead of switching.
        let guardSaidNo: { error: unknown } | undefined;
        const guardCall = request.guardCall;
        const primaryRequest = guardCall
          ? {
              ...request,
              guardCall: async (provider: string): Promise<void> => {
                try {
                  await guardCall(provider);
                } catch (error) {
                  guardSaidNo = { error };
                  throw error;
                }
              },
            }
          : request;
        try {
          return await primary.generate(primaryRequest);
        } catch (error) {
          if (guardSaidNo) {
            throw guardSaidNo.error;
          }
          // A turn that already executed tools must not be replayed on
          // another provider — the side effects (a remembered fact, a
          // command) would happen twice. The built-in harnesses mark such an
          // error; a plugin's may not, so the transcript is asked too: every
          // hosted call is recorded there before it runs.
          if (hasHostedToolSideEffects(error) || request.session.messages.slice(messagesBefore).some((message) => message.toolCalls !== undefined)) {
            throw error;
          }
          // A cancelled turn is not a provider failure: the abort error
          // must surface as-is, and the session must not be routed to the
          // fallback model for every later conversation turn.
          if (request.signal?.aborted) {
            throw error;
          }
          // Nor is a transcript that outgrew the window. It is the one
          // rejection the runner can act on — it trims and retries the
          // SAME provider — and swallowing it here would spend a
          // conversation's permanent switch to the fallback model on a
          // request that never needed another model, only a shorter one.
          // The fallback would then take the same too-long transcript and,
          // where it has a smaller window, fail on it too.
          if (error instanceof ContextOverflowError) {
            throw error;
          }
          // Nor is a refusal the host made on purpose (a spent budget). The
          // limit is the agent's, not the primary model's, so the fallback
          // answering would spend exactly what it exists to stop and make
          // the stop invisible besides.
          if (error instanceof HostRefusalError) {
            throw error;
          }
          fallbackSessions.add(request.session.id);
          (request.session.metadata ??= {})[FALLBACK_ACTIVE_METADATA_KEY] = true;
          // Awaited, so a host that masks the error first (the daemon reads
          // its stored secrets) has said so before the fallback answers. A
          // notice that fails is not a model failure: the switch stands.
          try {
            await onFallback(error, request.session);
          } catch {
            // Nothing to tell; the fallback still answers.
          }
          // The switch is durable BEFORE the fallback attempt begins: a
          // daemon killed while the fallback is in flight must not retry
          // the primary on restart — stickiness is the contract.
          // Best-effort: if the save itself fails, the in-memory
          // stickiness still covers this process's lifetime.
          if (persistSession) {
            try {
              await persistSession(request.session);
            } catch {
              // Served anyway; the next runner save retries persistence.
            }
          }
          // A reset always precedes the fallback attempt when a sink is
          // attached: it discards whatever partial primary output the
          // consumer buffered, and it is the one in-band signal that this
          // turn switched providers — watchers (the gateway's idle
          // watchdog) rely on it even when the primary died before its
          // first delta.
          if (request.onDelta) {
            await request.onDelta({ type: 'reset', reason: 'fallback' });
          }
          // The host allowed one call when it asked before this generate,
          // and the primary has spent it. The fallback's call is another,
          // so it is asked about on its own, after what the primary
          // reported is announced. A refusal ends the turn here; the switch
          // above stands, because the primary did fail. Once switched, the
          // fallback is the only call a generate makes, and the runner's
          // own question covers it under the fallback's name (`nameFor`).
          await request.guardCall?.(answering(fallback, request.session));
        }
      }
      return attributeUsage(fallback, request);
    },
  };
};

/**
 * Run the fallback, with its own name filled in on any usage that arrives
 * without one and its response usage forwarded through the sink.
 *
 * Two separate corrections, both forced by this wrapper answering to the
 * *primary's* name for the life of the session:
 *
 * **The name.** The kernel attributes an unnamed count to the provider it
 * asked, and the provider it asked is this wrapper. So a fallback adapter
 * that does not name itself would have its tokens filed under the model that
 * failed, in the one case the whole attribution requirement exists for.
 * Every adapter in this repository names itself and never reaches the `??`;
 * a third-party one that does not still gets the truth.
 *
 * **The channel.** Sink reporting is exclusive for a whole `generate`, and
 * both providers share this one. A primary that reported a failed attempt
 * through the sink before throwing has therefore already switched the kernel
 * off the response field — so a single-call fallback answering with `usage`
 * on its response would be silently dropped, recording the attempt that
 * failed and not the turn that succeeded. Forwarding closes that, and cannot
 * double-count: it happens only when the fallback did not use the sink
 * itself, which is the same rule the kernel applies one level up.
 */
const attributeUsage = async (
  fallback: ModelProvider,
  request: ProviderRequest,
): Promise<ProviderResponse> => {
  const onUsage = request.onUsage;
  const attribute = (usage: ProviderCallUsage): ProviderCallUsage => ({
    ...usage,
    provider: usage.provider ?? fallback.name,
  });

  let fallbackReported = false;
  const runtime = request.runtime;
  const response = await fallback.generate({
    ...request,
    // The host said what it had configured when the turn began, before
    // this wrapper switched: the fallback answering must not be told the
    // default is.
    ...(runtime?.model !== undefined ? { runtime: { ...runtime, model: { ...runtime.model, onFallback: true } } } : {}),
    ...(onUsage
      ? {
          onUsage: (usage) => {
            fallbackReported = true;
            onUsage(attribute(usage));
          },
        }
      : {}),
  });

  if (!response.usage) {
    return response;
  }
  if (onUsage && !fallbackReported) {
    onUsage(attribute(response.usage));
  }
  return { ...response, usage: attribute(response.usage) };
};

/**
 * What a host loaded from its plugins' `providers` handles — the registry
 * `loadPlugins` committed into, or any lookup shaped like it. Consulted
 * only for a `plugin:` name; a built-in never goes through it.
 */
export type RegisteredProviders = Pick<ContributionRegistry<ProviderContribution>, 'get' | 'names'>;

/**
 * Whether a resolved runtime is served by a harness that runs its own tool
 * loop and keeps its own conversation — the codex harness, the Claude
 * subscription path through the Agent SDK, and a plugin's provider that
 * declares `hostsOwnLoop` — rather than by the kernel's loop over a
 * stateless API. The one rule for both the provider that gets built and
 * anything that has to know what the turn is talking to: the gateway will
 * not continue a crashed turn on one, because the prompt may already have
 * run tools inside it that the transcript never saw.
 *
 * Only the registry knows what a plugin declared, so a caller that can
 * meet a `plugin:` name passes it; without it one reads as not a harness.
 */
export const runsOnHarness = (
  config: { provider: string; apiKey?: string | undefined; authToken?: string | undefined },
  registered?: Pick<RegisteredProviders, 'get'>,
): boolean =>
  config.provider === 'codex'
  || (config.provider === 'anthropic' && Boolean(config.authToken) && !config.apiKey)
  || (isRegisteredProviderName(config.provider)
    && registered?.get(registeredProviderNameOf(config.provider))?.hostsOwnLoop === true);

/**
 * What a run's effort settings do, for the daemon log: the agent's soul
 * asked for a level, and this says what each model serving it is sent,
 * on which runtime, and then the same for its front turns when the soul's
 * `front:` names an effort of its own. `undefined` when the soul sets
 * neither — those agents send none and stay on each model's default.
 *
 * Read from the resolved config, the same fields provider construction
 * reads (and, for front turns, {@link runtimeAtEffort}'s), so the line
 * cannot describe a request the providers do not make.
 */
export const describeRuntimeEffort = (config: RuntimeConfig): string | undefined => {
  const requested = config.soul?.effort;
  const frontRequested = config.soul?.front?.effort;
  if (config.provider === 'demo' || (requested === undefined && frontRequested === undefined)) {
    return undefined;
  }
  const agent = config.soul?.agent.id ?? 'default agent';
  const source = config.soulPath ? `soul ${config.soulPath}` : 'soul';
  const clauses: string[] = [];
  if (requested !== undefined) {
    const primary = config.provider === 'anthropic'
      ? `effort ${describeEffort(config.model, resolveEffort(config.model, requested))} on ${config.model} via ${runsOnHarness(config) ? 'Claude Code harness' : 'Messages API'}, from ${source}`
      : `effort not sent (asked ${requested} in ${source}; the ${config.provider} provider takes no effort setting)`;
    const fallback = config.fallback;
    clauses.push(fallback
      ? `${primary}; fallback ${fallback.model}: ${fallback.provider === 'anthropic' && fallback.effort
        ? describeEffort(fallback.model, resolveEffort(fallback.model, fallback.effort))
        : `not sent (the ${fallback.provider} provider takes no effort setting)`}`
      : primary);
  }
  if (frontRequested !== undefined) {
    // Never the demo provider: `runtimeAtEffort` keeps the provider.
    const front = runtimeAtEffort(config, frontRequested) as Exclude<RuntimeConfig, { provider: 'demo' }>;
    const primary = front.provider === 'anthropic' && front.effort
      ? `front turns: effort ${describeEffort(front.model, resolveEffort(front.model, front.effort))}`
      : `front turns: effort not sent (asked ${frontRequested} in ${source}; the ${front.provider} provider takes no effort setting)`;
    const fallback = front.fallback;
    clauses.push(fallback
      ? `${primary}, fallback ${fallback.model}: ${fallback.provider === 'anthropic' && fallback.effort
        ? describeEffort(fallback.model, resolveEffort(fallback.model, fallback.effort))
        : 'not sent'}`
      : primary);
  }
  return `${agent}: ${clauses.join('; ')}`;
};

/**
 * The runtime a front turn runs on when its soul's `front:` names an
 * effort: the same model, provider and fallback, with that effort in place
 * of the agent's. Only the Anthropic variant takes an effort, so any other
 * primary keeps its config; an Anthropic fallback takes the front's effort
 * the way it takes the agent's. Effort is a provider-construction input,
 * so the gateway's runner key gives front turns a provider of their own.
 */
export const runtimeAtEffort = (config: RuntimeConfig, effort: EffortLevel): RuntimeConfig => {
  if (config.provider === 'demo') {
    return config;
  }
  const fallback = config.fallback?.provider === 'anthropic' ? { ...config.fallback, effort } : config.fallback;
  if (config.provider === 'anthropic') {
    return { ...config, effort, ...(fallback ? { fallback } : {}) };
  }
  return fallback === config.fallback ? config : { ...config, fallback } as RuntimeConfig;
};

/**
 * The built-in providers whose adapter is a package of its own, by the
 * package that carries each: the Anthropic Messages API, and the two that
 * wrap a harness with its own agent loop (each brings a native binary).
 * None ships with the CLI, so a fresh install carries no provider; setup
 * installs the one picked. Each is loaded on first use rather than
 * imported: a host never loads one its agents do not use, and a host where
 * one is not installed fails the turn that needs it, with the fix, rather
 * than failing to start.
 */
export type ProviderPackage = 'anthropic' | 'claude-code' | 'codex' | 'chatgpt';

const PROVIDER_PACKAGES: Record<ProviderPackage, { specifier: string; label: string }> = {
  anthropic: {
    specifier: '@stratusagent/provider-anthropic',
    label: 'the Anthropic API',
  },
  'claude-code': {
    specifier: '@stratusagent/provider-claude-code',
    label: 'the Claude subscription runtime',
  },
  codex: {
    specifier: '@stratusagent/provider-codex',
    label: 'the Codex runtime',
  },
  chatgpt: {
    specifier: '@stratusagent/provider-chatgpt',
    label: 'a ChatGPT sign-in',
  },
};

/** The package that carries each provider, for whoever has to install one. */
export const PROVIDER_PACKAGE_NAMES: Readonly<Record<ProviderPackage, string>> = {
  anthropic: PROVIDER_PACKAGES.anthropic.specifier,
  'claude-code': PROVIDER_PACKAGES['claude-code'].specifier,
  codex: PROVIDER_PACKAGES.codex.specifier,
  chatgpt: PROVIDER_PACKAGES.chatgpt.specifier,
};

/**
 * The provider packages a resolved runtime loads on its turns: its own and
 * its fallback's, by the same rule `createRuntimeProvider` builds them
 * with. None ships with the CLI, so this is what setup installs,
 * `stratus update` keeps installed, and doctor checks for.
 */
export const providerPackagesUsedBy = (config: RuntimeConfig): ProviderPackage[] => {
  const of = (runtime: { provider: string; apiKey?: string | undefined; authToken?: string | undefined }): ProviderPackage | undefined => {
    if (runtime.provider === 'codex') return 'codex';
    if (runtime.provider === 'chatgpt') return 'chatgpt';
    if (runtime.provider !== 'anthropic') return undefined;
    return runsOnHarness(runtime) ? 'claude-code' : 'anthropic';
  };
  const used = new Set<ProviderPackage>();
  for (const runtime of [config, ...('fallback' in config && config.fallback ? [config.fallback] : [])]) {
    const pkg = of(runtime);
    if (pkg) used.add(pkg);
  }
  return [...used];
};

/**
 * The error a turn fails with when its provider package is missing, or
 * `undefined` when `error` is anything else. Matched on the package Node
 * names as missing, not just the code: a package that is installed but
 * fails to load one of its own dependencies (whose importer path also
 * contains the specifier) is a different fault with a different fix.
 */
export const providerPackageNotInstalledError = (pkg: ProviderPackage, error: unknown): Error | undefined => {
  const { specifier } = PROVIDER_PACKAGES[pkg];
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  const message = error instanceof Error ? error.message : '';
  if (code !== 'ERR_MODULE_NOT_FOUND' || !message.startsWith(`Cannot find package '${specifier}'`)) return undefined;
  return notInstalledError(pkg);
};

const notInstalledError = (pkg: ProviderPackage): Error => {
  const { specifier, label } = PROVIDER_PACKAGES[pkg];
  return new Error(
    `This agent runs on ${label}, and ${specifier} is not installed. `
    + `Install it with \`npm install -g ${specifier}\` (or choose the provider again in \`stratus setup\`), then send the message again.`,
  );
};

type ProviderModules = {
  anthropic: typeof import('@stratusagent/provider-anthropic');
  'claude-code': typeof import('@stratusagent/provider-claude-code');
  codex: typeof import('@stratusagent/provider-codex');
  chatgpt: typeof import('@stratusagent/provider-chatgpt');
};

type ProviderOptions<P extends ProviderPackage> = P extends 'anthropic'
  ? Parameters<ProviderModules['anthropic']['createAnthropicProvider']>[0]
  : P extends 'claude-code'
    ? Parameters<ProviderModules['claude-code']['createClaudeCodeProvider']>[0]
    : P extends 'codex'
      ? Parameters<ProviderModules['codex']['createCodexProvider']>[0]
      : Parameters<ProviderModules['chatgpt']['createChatGPTProvider']>[0];

const loadProviderPackage = async <P extends ProviderPackage>(pkg: P): Promise<ProviderModules[P]> => {
  // Disk first: Node 24+ remembers a failed import for the life of the
  // process, and this one is retried once the operator installs the
  // package ("then send the message again").
  if (!packageOnDisk(PROVIDER_PACKAGES[pkg].specifier, import.meta.url)) {
    throw notInstalledError(pkg);
  }
  try {
    return await import(PROVIDER_PACKAGES[pkg].specifier) as ProviderModules[P];
  } catch (error) {
    throw providerPackageNotInstalledError(pkg, error) ?? error;
  }
};

/** How long a ChatGPT sign-in waits for the browser to come back. */
export const CHATGPT_SIGN_IN_TIMEOUT_MS = 5 * 60_000;

export interface ChatGPTSignInRequest {
  /**
   * `saved` signs the saved account in again, or a first one when there is
   * none; `new` adds another account, refused while the saved one is
   * signed in.
   */
  readonly account: 'saved' | 'new';
  /**
   * Shows the person the sign-in page. A returning sign-in's URL carries
   * the saved ID token as a hint, so never log it.
   */
  readonly openUrl: (url: string) => void | Promise<void>;
  readonly fetch?: typeof fetch;
}

export interface ChatGPTSignInResult {
  readonly email?: string;
  /** Whether the person let Stratus Agent use their ChatGPT plan; no turn runs on the sign-in without it. */
  readonly planUsage: boolean;
}

export interface ChatGPTSignOutResult {
  /** False when there was no sign-in to end. */
  readonly signedOut: boolean;
  readonly email?: string;
  /** Present when there was a refresh token to revoke; the tokens are cleared even when OpenAI didn't confirm. */
  readonly revocation?: { readonly confirmed: boolean; readonly reason?: string };
}

/**
 * Signs this install in with ChatGPT in the browser (provider-chatgpt's
 * flow) and saves it in the sign-in file every run on it reads, under that
 * file's lock. Here rather than in the CLI, which never imports a provider
 * adapter: the package loads the way a turn loads it, and a missing one
 * throws the error that says how to install it. Throws provider-chatgpt's
 * errors as they are; their messages are written for the person signing in
 * and carry no token.
 */
export const runChatGPTSignIn = async (env: StateEnvironment, request: ChatGPTSignInRequest): Promise<ChatGPTSignInResult> => {
  const chatgpt = await loadProviderPackage('chatgpt');
  const file = openChatGPTSignInFile(chatgptSignInLocation(env));
  const outcome = await chatgpt.signInWithChatGPT({
    document: file,
    withSessionLock: (work) => file.withLock(work),
    account: request.account,
    openUrl: request.openUrl,
    timeoutMs: CHATGPT_SIGN_IN_TIMEOUT_MS,
    ...(request.fetch ? { fetch: request.fetch } : {}),
  });
  return { ...(outcome.email !== undefined ? { email: outcome.email } : {}), planUsage: outcome.planUsage };
};

/**
 * Signs this install out of ChatGPT: under the sign-in file's lock,
 * provider-chatgpt revokes the refresh token, then clears the tokens
 * whether or not OpenAI confirmed. The account stays, for signing in again.
 */
export const runChatGPTSignOut = async (env: StateEnvironment, request: { readonly fetch?: typeof fetch } = {}): Promise<ChatGPTSignOutResult> => {
  const chatgpt = await loadProviderPackage('chatgpt');
  const file = openChatGPTSignInFile(chatgptSignInLocation(env));
  const outcome = await chatgpt.signOutOfChatGPT({
    document: file,
    withSessionLock: (work) => file.withLock(work),
    ...(request.fetch ? { fetch: request.fetch } : {}),
  });
  return {
    signedOut: outcome.signedOut,
    ...(outcome.email !== undefined ? { email: outcome.email } : {}),
    ...(outcome.revocation !== undefined ? { revocation: outcome.revocation } : {}),
  };
};

/** One model the install's ChatGPT account may run: the slug to pass, and the name to show. */
export interface ChatGPTModelChoice {
  readonly slug: string;
  readonly displayName: string;
}

/**
 * The models the install's ChatGPT account may run, as OpenAI lists them for
 * it, for setup's picker. The token comes from the sign-in file through the
 * token source a turn uses, so one about to run out is refreshed there,
 * under the file's lock, first. Throws provider-chatgpt's errors as they
 * are (no sign-in that allows plan usage sends nothing), and the error that
 * says how to install it when it's missing. None carries a token.
 */
export const listChatGPTSignInModels = async (
  env: StateEnvironment,
  request: { readonly fetch?: typeof fetch; readonly signal?: AbortSignal } = {},
): Promise<ChatGPTModelChoice[]> => {
  const chatgpt = await loadProviderPackage('chatgpt');
  const file = openChatGPTSignInFile(chatgptSignInLocation(env));
  const models = await chatgpt.listSignedInChatGPTModels({
    store: chatgpt.createChatGPTSessionStore(file),
    withSessionLock: (work) => file.withLock(work),
    ...(request.fetch ? { fetch: request.fetch } : {}),
    ...(request.signal ? { signal: request.signal } : {}),
  });
  return models.map(({ slug, displayName }) => ({ slug, displayName }));
};

/**
 * A provider whose adapter is built on its first request. `createRuntimeProvider`
 * stays synchronous for its callers, and the provider module is loaded only
 * when a turn actually reaches it. A failed build is not cached, so a turn
 * after the package is installed loads it without a restart.
 */
const createDeferredProvider = (name: string, build: () => Promise<ModelProvider>): ModelProvider => {
  let built: Promise<ModelProvider> | undefined;
  return {
    name,
    async generate(request) {
      built ??= build().catch((error: unknown) => {
        built = undefined;
        throw error;
      });
      return (await built).generate(request);
    },
  };
};

export const createRuntimeProvider = (
  config: RuntimeConfig,
  onFallback?: FallbackNotice,
  executeTool?: HostedToolExecutor,
  maxTurns?: number,
  persistSession?: (session: Session) => Promise<void>,
  registered?: RegisteredProviders,
): ModelProvider => {
  if (config.provider === 'demo') {
    return createDemoProvider();
  }

  if (config.fallback) {
    const { fallback, ...primaryConfig } = config;
    const primary = createRuntimeProvider(primaryConfig, undefined, executeTool, maxTurns, undefined, registered);
    const fallbackProvider = createRuntimeProvider({
      ...fallback,
      ...(config.systemPrompt ? { systemPrompt: config.systemPrompt } : {}),
      // Both transports travel, not just the HTTP one. A fallback that
      // inherits `fetch` but not `queryFn` reaches the real Agent SDK the
      // moment the primary fails — launching Claude Code out of a test, or
      // out from under an embedder that supplied its own transport for a
      // reason. The two are one seam and have to be carried together.
      ...(config.fetch ? { fetch: config.fetch } : {}),
      // Inherited from an Anthropic primary, but a fallback naming its own
      // wins — it is the only way a cross-provider pair can say it.
      ...(config.provider === 'anthropic' && config.queryFn ? { queryFn: config.queryFn } : {}),
      ...(fallback.queryFn ? { queryFn: fallback.queryFn } : {}),
      // The codex transport travels the same way, for the same reason.
      ...(config.provider === 'codex' && config.codexRunTurn ? { codexRunTurn: config.codexRunTurn } : {}),
      ...(fallback.codexRunTurn ? { codexRunTurn: fallback.codexRunTurn } : {}),
    } as RuntimeConfig, undefined, executeTool, maxTurns, undefined, registered);
    return createFallbackWrappedProvider(primary, fallbackProvider, onFallback ?? (() => {}), persistSession);
  }

  if (config.provider === 'anthropic') {
    // Subscription setup tokens are only honored inside the Claude Code
    // harness, so they route through the Agent SDK runtime; API keys use
    // the raw Messages API.
    // `authToken` again only to narrow it: the rule already requires one.
    if (runsOnHarness(config) && config.authToken) {
      // The options are read from `config` now, and only the package load
      // waits for the first turn, so a config changed after this call cannot
      // reach a provider built from it.
      const options: ProviderOptions<'claude-code'> = {
        authToken: config.authToken,
        ...(config.agentSignIn !== undefined ? { authOwner: config.agentSignIn } : {}),
        model: config.model,
        ...(config.effort ? { effort: config.effort } : {}),
        // The transport is carried as a structural slice through config
        // (`ClaudeCodeTransport`) so `state` names no harness type; this is
        // the one reader.
        ...(config.queryFn ? { queryFn: config.queryFn as ClaudeCodeQueryFn } : {}),
        ...(config.systemPrompt ? { systemPrompt: config.systemPrompt } : {}),
        // Kernel tools run through the host loop (approvals, events,
        // allowlists intact), so the subscription runtime is the same
        // agent as the API-key provider — memory.remember included.
        ...(executeTool ? { executeTool } : {}),
        // An explicit max-turns governs the Claude Code inner loop too;
        // this provider consumes all tool calls inside one generate, so
        // the outer runner never sees them.
        ...(maxTurns !== undefined ? { maxTurns } : {}),
      };
      return createDeferredProvider('claude-code', async () => (await loadProviderPackage('claude-code')).createClaudeCodeProvider(options));
    }
    const options: ProviderOptions<'anthropic'> = {
      model: config.model,
      ...(config.apiKey ? { apiKey: config.apiKey } : {}),
      ...(config.authToken ? { authToken: config.authToken } : {}),
      ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
      ...(config.systemPrompt ? { systemPrompt: config.systemPrompt } : {}),
      ...(config.promptCache !== undefined ? { promptCache: config.promptCache } : {}),
      ...(config.promptCacheTtl ? { promptCacheTtl: config.promptCacheTtl } : {}),
      ...(config.maxTokens !== undefined ? { maxTokens: config.maxTokens } : {}),
      ...(config.effort ? { effort: config.effort } : {}),
      ...(config.fetch ? { fetch: config.fetch } : {}),
    };
    return createDeferredProvider('anthropic', async () => (await loadProviderPackage('anthropic')).createAnthropicProvider(options));
  }

  if (config.provider === 'codex') {
    // The third provider shape: a harness with its own inner loop. Kernel
    // tools run through the host chain (approvals, events, allowlists
    // intact) over the provider's loopback MCP endpoint, so this runtime
    // is the same agent as every other provider — with or without an API
    // key, which only decides billing.
    const options: ProviderOptions<'codex'> = {
      model: config.model,
      ...(config.apiKey ? { apiKey: config.apiKey } : {}),
      ...(config.systemPrompt ? { systemPrompt: config.systemPrompt } : {}),
      ...(config.codexRunTurn ? { runTurn: config.codexRunTurn as CodexRunTurn } : {}),
      ...(executeTool ? { executeTool } : {}),
      // Codex has no native turn cap, so the provider enforces the same
      // limit as a hosted-tool budget — the inner loop consumes all tool
      // calls inside one generate, and the outer runner never sees them.
      ...(maxTurns !== undefined ? { maxTurns } : {}),
    };
    return createDeferredProvider('codex', async () => (await loadProviderPackage('codex')).createCodexProvider(options));
  }

  if (config.provider === 'chatgpt') {
    // The Responses API on the install's ChatGPT sign-in. The provider reads
    // the tokens from the file on each request and refreshes them there,
    // under the file's lock, which every process that refreshes shares.
    const { model, signIn } = config;
    const systemPrompt = config.systemPrompt;
    const fetchFn = config.fetch;
    return createDeferredProvider('chatgpt', async () => {
      const chatgpt = await loadProviderPackage('chatgpt');
      const file = openChatGPTSignInFile(signIn);
      const options: ProviderOptions<'chatgpt'> = {
        model,
        store: chatgpt.createChatGPTSessionStore(file),
        withSessionLock: (work) => file.withLock(work),
        ...(systemPrompt ? { systemPrompt } : {}),
        ...(fetchFn ? { fetch: fetchFn } : {}),
      };
      return chatgpt.createChatGPTProvider(options);
    });
  }

  if (config.provider === 'openai') {
    return createOpenAICompatibleProvider({
      name: 'openai',
      model: config.model,
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      ...(config.systemPrompt ? { systemPrompt: config.systemPrompt } : {}),
      ...(config.vision !== undefined ? { vision: config.vision } : {}),
      ...(config.fetch ? { fetch: config.fetch } : {}),
    });
  }

  {
    // The fourth shape, and the one this function does not build: a
    // plugin's. Looked up by the bare name at build time, because the
    // config was parsed by a process that may have loaded no plugins, and
    // the message says what is registered so a typo reads as one.
    const name = registeredProviderNameOf(config.provider);
    const contribution = registered?.get(name);
    if (!contribution) {
      const known = registered?.names() ?? [];
      throw new Error(
        `No provider named ${name} is registered`
        + (known.length > 0 ? ` (plugins registered: ${known.join(', ')})` : ' (no loaded plugin registers one)')
        + `. Built in: ${BUILTIN_PROVIDER_NAMES.join(', ')}. Enable the plugin that contributes ${name} in the plugins block of a trusted config, or select another provider.`,
      );
    }
    return contribution.create({
      ...(config.model ? { model: config.model } : {}),
      ...(config.systemPrompt ? { systemPrompt: config.systemPrompt } : {}),
      // The same two the built-in harnesses get, and for only the same
      // kind of provider: one that did not say it runs its own loop has
      // its tool calls run by the runner, and a second way to run them
      // would bypass the runner's count of its steps.
      ...(runsOnHarness(config, registered)
        ? {
            ...(executeTool ? { executeTool } : {}),
            ...(maxTurns !== undefined ? { maxTurns } : {}),
          }
        : {}),
    });
  }
};
