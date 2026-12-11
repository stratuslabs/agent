import { createHash, randomUUID } from 'node:crypto';

import {
  createSdkMcpServer,
  query as sdkQuery,
  tool as sdkTool,
  type Options,
  type SDKUserMessage,
  type SdkMcpToolDefinition,
} from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import {
  DEFAULT_MAX_TURNS,
  markPromptDelivered,
  isReplyOptionalTurn,
  TURN_LIMIT_NOTE,
  CONTINUE_NOTE,
  omitImage,
  renderSystemPromptSections,
  droppedImageNote,
  renderToolResultContent,
  resolveEffort,
  type EffortLevel,
  type JsonObject,
  type ModelProvider,
  type ProviderRequest,
  type Session,
  type ToolDescriptor,
  type ExecutionContext,
  type ImageAttachment,
  type SteeredMessage,
} from '@stratusagent/core';
import {
  bridgedToolNames,
  hasHostedToolSideEffects,
  latestUserMessagePrompt,
  promptImagesOf,
  markHostedToolSideEffects,
  renderTranscriptPrompt,
  SDK_SESSION_AUTH_METADATA_KEY,
  SDK_SESSION_METADATA_KEY,
  SDK_SESSION_USAGE_METADATA_KEY,
  type HostedToolExecutor,
} from '@stratusagent/providers';

// These helpers are shared with every provider that wraps a harness owning
// its own loop, and they moved to `@stratusagent/providers` when a second
// one appeared. Re-exported here because this is where they used to live,
// and the documented import paths keep working.
export { bridgedToolNames, hasHostedToolSideEffects, markHostedToolSideEffects };

// The session keys moved there too, because the host names them whether or
// not this package is installed.
export { SDK_SESSION_AUTH_METADATA_KEY, SDK_SESSION_METADATA_KEY, SDK_SESSION_USAGE_METADATA_KEY };

export const DEFAULT_CLAUDE_CODE_MODEL = 'claude-opus-5-5';


const MCP_SERVER_NAME = 'stratus';

/**
 * The most text, in UTF-16 code units, one bridged tool result hands the
 * Claude Code loop. The CLI saves a text result over 50,000 characters
 * to a file under ~/.claude/projects, outside every agent root, so the
 * model gets a path it cannot open (that limit was 100,000 in earlier
 * CLIs; the one the 0.3.337 SDK bundles uses 50,000). Below that it cuts
 * anything it counts over MAX_MCP_OUTPUT_TOKENS (25,000 by default). The
 * bridge bounds results itself, with room under the first for the note a
 * cut adds, and lifts the second to match (see `env` below), so a result
 * is either whole or cut here with a note saying so.
 */
export const BRIDGED_RESULT_MAX_CHARS = 48_000;

/**
 * Cuts a rendered result to the bound, from the end so a leading
 * `untrusted` label survives, and never between the halves of a surrogate
 * pair. The note names both sizes and points at paging, which fs.read and
 * web.fetch support and other tools can be asked to narrow.
 */
const boundBridgedText = (text: string): string => {
  if (text.length <= BRIDGED_RESULT_MAX_CHARS) {
    return text;
  }
  let end = BRIDGED_RESULT_MAX_CHARS;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  const format = (count: number): string => count.toLocaleString('en-US');
  return `${text.slice(0, end)}\n\n[Stratus: this tool result was cut at ${format(BRIDGED_RESULT_MAX_CHARS)} of ${format(text.length)} characters. Ask for less, or page with offset where the tool supports it.]`;
};

/**
 * Executes one kernel tool call on behalf of the Claude Code loop. The
 * host owns approvals, events, allowlists, and the executor —
 * AgentRunner.executeHostedToolCall is the canonical implementation.
 */
export type ClaudeCodeToolExecutor = HostedToolExecutor;

// Deeper than this a parameter degrades to z.unknown(): the host's own
// input check still judges it, and a schema object that refers back to
// itself cannot recurse forever.
const MAX_BRIDGED_SCHEMA_DEPTH = 8;

const zodTypeFor = (schema: unknown, depth = 0): z.ZodType => {
  if (typeof schema !== 'object' || schema === null || depth > MAX_BRIDGED_SCHEMA_DEPTH) {
    return z.unknown();
  }
  const spec = schema as Record<string, unknown>;
  let type: z.ZodType;
  if (Array.isArray(spec.enum) && spec.enum.length > 0 && spec.enum.every((value) => typeof value === 'string')) {
    type = z.enum(spec.enum as [string, ...string[]]);
  } else {
    switch (spec.type) {
      case 'string':
        type = z.string();
        break;
      case 'number':
      case 'integer':
        type = z.number();
        break;
      case 'boolean':
        type = z.boolean();
        break;
      case 'array':
        type = z.array(zodTypeFor(spec.items, depth + 1));
        break;
      case 'object': {
        // Declared keys reach the model with their descriptions and the
        // required list. Loose, so a key the schema does not declare still
        // reaches the host, which judges it against the tool's schema.
        const shape = zodShapeFor(spec, depth + 1);
        type = Object.keys(shape).length > 0 ? z.looseObject(shape) : z.record(z.string(), z.unknown());
        break;
      }
      default:
        type = z.unknown();
    }
  }
  return typeof spec.description === 'string' ? type.describe(spec.description) : type;
};

// Kernel tools describe inputs as JSON Schema; the Agent SDK wants a Zod
// shape. Unknown constructs degrade to z.unknown() rather than failing.
// Plain zod only: the SDK (0.3.312 and later) converts the shape with its
// own bundled zod and keeps nested keys' descriptions, and it leaves out
// any tool whose shape it cannot convert. 0.14.0 set zod's internal
// toJSONSchema hook here, which that converter cannot read, and lost seven
// tools; the provider tests list every bridged tool through the real SDK.
const zodShapeFor = (parameters: Record<string, unknown> | undefined, depth = 0): Record<string, z.ZodType> => {
  const shape: Record<string, z.ZodType> = {};
  if (!parameters || typeof parameters.properties !== 'object' || parameters.properties === null || Array.isArray(parameters.properties)) {
    return shape;
  }
  const required = new Set(
    Array.isArray(parameters.required)
      ? parameters.required.filter((value): value is string => typeof value === 'string')
      : [],
  );
  for (const [key, propSchema] of Object.entries(parameters.properties as Record<string, unknown>)) {
    const type = zodTypeFor(propSchema, depth);
    shape[key] = required.has(key) ? type : type.optional();
  }
  return shape;
};

/**
 * Renders kernel tools as in-process MCP tool definitions: Claude Code
 * calls them mid-loop, the host executes them (approvals and events
 * included), and the result feeds straight back into the same turn.
 * createClaudeCodeProvider wires this automatically; exported for hosts
 * with their own loops and for tests.
 */
export const bridgeKernelTools = (
  descriptors: readonly ToolDescriptor[],
  session: Session,
  executeTool: ClaudeCodeToolExecutor,
  context?: ExecutionContext,
): Array<SdkMcpToolDefinition<Record<string, z.ZodType>>> => {
  // The kernel loop executes tools one at a time; hosted execution keeps
  // that contract. Concurrent MCP calls would race a single interactive
  // approval prompt — and each other's side effects.
  let queue: Promise<unknown> = Promise.resolve();
  const serialize = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const wireNames = bridgedToolNames(descriptors);
  return descriptors.map((descriptor) => {
    // The map is built from these same descriptors, so the lookup always hits.
    const name = wireNames.get(descriptor.name) ?? descriptor.name;
    return sdkTool(
      name,
      descriptor.description ?? `Stratus tool ${descriptor.name}`,
      zodShapeFor(descriptor.parameters),
      async (args) => {
        const result = await serialize(() => executeTool(session, {
          id: `claude-code:${randomUUID()}`,
          toolName: descriptor.name,
          input: (args ?? {}) as JsonObject,
        }, context));
        return {
          content: [
            {
              type: 'text' as const,
              text: boundBridgedText(renderToolResultContent(result)),
            },
            // What the call showed, as MCP carries an image: the harness
            // hands it to the model as that tool's output.
            // An image the replay budget already let go of is a note, never
            // an empty image block.
            ...(result.images ?? []).map((image) => (image.omitted === true || image.data.length === 0
              ? { type: 'text' as const, text: droppedImageNote(image) }
              : { type: 'image' as const, data: image.data, mimeType: image.mediaType })),
          ],
          ...(result.ok ? {} : { isError: true }),
        };
      },
    );
  });
};

/**
 * One model's token totals for a `query()` call, as the SDK's `ModelUsage`
 * reports them. The three input counts are Anthropic's disjoint buckets,
 * summed per model — the same shape `TokenUsage` took from that API — so
 * nothing is normalized on the way through.
 */
export interface ClaudeCodeModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
}

/**
 * The slice of the Agent SDK's message stream this provider consumes.
 * Kept loose so tests can inject a plain async generator.
 */
export interface ClaudeCodeStreamMessage {
  type: string;
  subtype?: string;
  result?: string;
  is_error?: boolean;
  /**
   * On a `result` message: per-model totals for every model call the query
   * pipeline made — the main loop, sub-agents, and internal calls such as
   * compaction. The SDK names this the field to use for token accounting,
   * and it is the only place a harness turn's several calls are visible at
   * all: they never cross the provider interface. Present on an error
   * result too, which is how a failed run's tokens still get reported.
   *
   * Keyed by the model string the pipeline used.
   */
  modelUsage?: Record<string, ClaudeCodeModelUsage>;
  /**
   * The SDK's own session id, carried on every message it emits — the
   * init system message, each assistant message, the result. Reading it
   * needs no handshake; the first message that arrives has it.
   */
  session_id?: string;
  /**
   * On a `result` message: the client uuids of every user message the turn
   * took in, a message folded into it between tool rounds included. How a
   * message steered in mid-loop (`ProviderRequest.steer`) is known to have
   * reached the model in this turn rather than been left for the next.
   * Absent from older CLIs.
   */
  user_message_uuids?: string[];
  /**
   * On a `stream_event` message, the raw Anthropic stream event the SDK
   * saw. Same shape the Messages API emits, so it maps to kernel deltas
   * the same way the API provider maps its own — deliberately typed
   * loosely here rather than re-exporting the SDK's beta types.
   */
  event?: {
    type?: string;
    index?: number;
    delta?: { type?: string; text?: string; partial_json?: string };
    content_block?: { type?: string; name?: string };
  };
}

export type ClaudeCodeQueryFn = (params: {
  /** A string, or — when the message carries images — one user message with its image blocks. */
  prompt: string | AsyncIterable<SDKUserMessage>;
  options?: Options;
}) => AsyncIterable<ClaudeCodeStreamMessage>;

/**
 * The prompt for one run: the rendered text, and beside it the newest
 * message's images as image blocks.
 *
 * The Agent SDK takes images only through its message-stream input, never
 * in a prompt string, so this runtime used to be told an image was attached
 * and that it could not see it — an agent on a Claude subscription was
 * shown a screenshot's name and nothing else. A message with no image keeps
 * the plain string, exactly as before: the stream input is only for what a
 * string cannot carry. The SDK holds its input open until the first result
 * while in-process MCP tools are attached, so a stream of one message still
 * runs the whole tool loop.
 */
const runPrompt = (text: string, images: readonly ImageAttachment[]): string | AsyncIterable<SDKUserMessage> => {
  if (images.length === 0) {
    return text;
  }
  const message = promptMessage(text, images);
  return (async function* () {
    yield message;
  })();
};

/** One user message as the SDK's stream input carries it, images as blocks. */
const promptMessage = (text: string, images: readonly ImageAttachment[]): SDKUserMessage => ({
  type: 'user',
  parent_tool_use_id: null,
  message: {
    role: 'user',
    content: [
      // A screenshot sent with no words leaves the text empty, and the API
      // refuses an empty text block — the direct provider omits it too.
      ...(text.length > 0 ? [{ type: 'text' as const, text }] : []),
      ...images.map((image) => ({
        type: 'image' as const,
        source: { type: 'base64' as const, media_type: image.mediaType, data: image.data },
      })),
    ],
  },
});

/**
 * A message steered into the running turn (`ProviderRequest.steer`), as
 * the CLI takes one mid-turn: priority `next` folds it into the result of
 * the tool still running, in this turn, where `later` would queue a turn
 * of its own and `now` would abort the tool. Its uuid comes back on the
 * result that took it in (`user_message_uuids`). `client_composed`, so
 * the CLI delivers the words as written: what somebody typed in a chat is
 * never a slash command or an `@path` mention to the harness.
 */
const steeredPromptMessage = (steered: SteeredMessage): SDKUserMessage => ({
  ...promptMessage(steered.userMessage, (steered.images ?? []).filter((image) => image.omitted !== true && image.data.length > 0)),
  uuid: randomUUID(),
  priority: 'next',
  client_composed: true,
});

/**
 * A prompt the provider can add to while the query runs: the turn's own
 * message first, then each message steered in after a hosted call, until
 * `close`. The SDK reads its input as it goes, so `push` resolves once the
 * SDK has taken the message off the stream, which is after it has written
 * it to the CLI. A hosted call returns its result only after that, so the
 * CLI always has the message queued before the result it folds it into.
 */
interface SteerableInput {
  stream: AsyncIterable<SDKUserMessage>;
  push(message: SDKUserMessage): Promise<void>;
  close(): void;
}

const STEER_UNTAKEN = 'The Claude Code run ended before it took a message sent while it worked.';
const STEER_UNANSWERED = 'The Claude Code run ended before it answered a message sent while it worked. Send that message again.';

const createSteerableInput = (first: SDKUserMessage, signal: AbortSignal): SteerableInput => {
  type Entry = { message: SDKUserMessage; taken: () => void; refused: (error: Error) => void };
  const queue: Entry[] = [];
  // The message the SDK has been handed and not yet moved past: it counts
  // as taken only once the SDK asks for the next one.
  let handedOver: Entry | undefined;
  let wake: (() => void) | undefined;
  let closed = false;
  // Closing refuses whatever is still queued, and the message handed over
  // if the SDK never came back for another: the query stopped or the turn
  // ended, and a hosted call waiting on a message nobody will take must
  // not wait forever.
  const close = (): void => {
    closed = true;
    const unsettled = [...(handedOver !== undefined ? [handedOver] : []), ...queue.splice(0)];
    handedOver = undefined;
    for (const entry of unsettled) {
      entry.refused(new Error(STEER_UNTAKEN));
    }
    wake?.();
  };
  signal.addEventListener('abort', close, { once: true });
  return {
    stream: (async function* () {
      try {
        yield first;
        for (;;) {
          const entry = queue.shift();
          if (entry !== undefined) {
            handedOver = entry;
            yield entry.message;
            handedOver = undefined;
            entry.taken();
            continue;
          }
          if (closed) {
            return;
          }
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = undefined;
        }
      } finally {
        close();
        signal.removeEventListener('abort', close);
      }
    })(),
    push: (message) => new Promise<void>((taken, refused) => {
      if (closed) {
        refused(new Error(STEER_UNTAKEN));
        return;
      }
      queue.push({ message, taken, refused });
      wake?.();
    }),
    close,
  };
};

/**
 * Whether a failed run is the API refusing an image this turn sent. The
 * SDK passes the API's error text through, and the API names the refused
 * block's address — `messages.0.content.1.image.source.base64.data: Could
 * not process image` — the same wording provider-anthropic reads.
 */
const refusedImage = (error: unknown): boolean =>
  /content\.\d+\.image\b|could not process image/i.test(error instanceof Error ? error.message : String(error));

export interface ClaudeCodeProviderConfig {
  /**
   * Called when a stored SDK session could not be resumed and the turn is
   * about to replay the kernel's history into a fresh one instead. The
   * conversation continues either way; this exists so a host can say so
   * rather than leave a silently more expensive turn unexplained.
   */
  onResumeFailed?: (error: unknown) => void;
  /**
   * Claude Code setup token (`claude setup-token`) minted from a Pro/Max
   * subscription. Omit to use the machine's existing Claude Code sign-in.
   */
  authToken?: string;
  /**
   * Who `authToken` belongs to when it is not the machine's shared
   * sign-in: an agent id. Named in an authentication failure so the error
   * points at that agent's entry rather than at `claude /login`, which
   * would change nothing. Never a secret, and never used to pick a token.
   */
  authOwner?: string;
  /** Defaults to claude-opus-5-5. */
  model?: string;
  /**
   * The effort every query runs at, lowered to what `model` takes
   * (`resolveEffort`) so the value sent is the value reported — the SDK
   * would otherwise lower an unsupported level silently. Omit for the
   * model's own default.
   */
  effort?: EffortLevel;
  name?: string;
  /** Extra system prompt, rendered before the agent's own persona. */
  systemPrompt?: string;
  /**
   * Executes kernel tool calls for the Claude Code loop. When set, the
   * request's tools are bridged in as an in-process MCP server; without
   * it runs stay text-only.
   */
  executeTool?: ClaudeCodeToolExecutor;
  /** Claude Code turns per generate call. Defaults to 1 without tools, 8 with. */
  maxTurns?: number;
  /** Path to a specific Claude Code executable (auto-detected otherwise). */
  pathToClaudeCodeExecutable?: string;
  /** Test injection point; defaults to the real Agent SDK query(). */
  queryFn?: ClaudeCodeQueryFn;
  /**
   * Abort a query when the SDK stream yields nothing for this long — a
   * wedged subprocess must not pin a turn (and a draining daemon) open
   * forever. Inactivity-based, so a healthy long run that keeps producing
   * messages stays alive. Sized above the local executor's timeout ceiling
   * so a slow hosted tool never trips it. 0 disables. Default 10 minutes.
   */
  idleTimeoutMs?: number;
}

const DEFAULT_IDLE_TIMEOUT_MS = 600_000;

/** The machine's calendar date, YYYY-MM-DD: the same day the CLI dates a session with. */
const localDate = (now: Date): string => [
  now.getFullYear(),
  String(now.getMonth() + 1).padStart(2, '0'),
  String(now.getDate()).padStart(2, '0'),
].join('-');

// The CLI dates a session once, with a "Today's date is" note it saves in
// the session's history and shows again on every resume, so a conversation
// that runs past midnight would go on believing it is still the day it
// started. The system prompt is rendered for every request (see `snapshot`
// below), so the current date goes there.
const currentDateLine = (now: Date): string =>
  `Today's date is ${localDate(now)}. A date in an earlier note in this conversation is the day that note was written.`;

// One shared reading of what an agent is told about itself — persona,
// memory, skills — rendered by the kernel rather than per provider package.
// This runtime always sends a system prompt, so an agent with no
// instructions gets the shared default persona line.
const createSystemPrompt = (
  request: ProviderRequest,
  systemPrompt: string | undefined,
): string =>
  [
    ...renderSystemPromptSections(request, {
      ...(systemPrompt ? { preamble: systemPrompt } : {}),
      fallbackPersona: true,
    }),
    currentDateLine(new Date()),
  ].join('\n\n');

// Forwards the kernel's abort signal into an AbortController the Agent SDK
// understands, so aborting a turn terminates the underlying query.
const linkedAbortController = (signal: AbortSignal): AbortController => {
  const controller = new AbortController();
  if (signal.aborted) {
    controller.abort();
  } else {
    signal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  return controller;
};

// The Agent SDK takes a single prompt string per query, so multi-turn
// sessions are rendered as a transcript with the latest user message last.
const authFingerprintOf = (authToken: string | undefined): string => (authToken
  ? `token:${createHash('sha256').update(`stratus-claude-code-auth\0${authToken}`).digest('hex').slice(0, 16)}`
  : 'machine');

const readSdkSessionId = (
  session: ProviderRequest['session'],
  fingerprint: string,
  ownSignIn: boolean,
): string | undefined => {
  const stored = session.metadata?.[SDK_SESSION_METADATA_KEY];
  if (typeof stored !== 'string' || stored.length === 0) {
    return undefined;
  }
  const madeUnder = session.metadata?.[SDK_SESSION_AUTH_METADATA_KEY];
  return madeUnder === fingerprint || (madeUnder === undefined && !ownSignIn) ? stored : undefined;
};

const rememberSdkSessionId = (session: ProviderRequest['session'], id: string, fingerprint: string): void => {
  const metadata = (session.metadata ??= {});
  metadata[SDK_SESSION_METADATA_KEY] = id;
  metadata[SDK_SESSION_AUTH_METADATA_KEY] = fingerprint;
};

type ModelTotals = Record<string, ClaudeCodeModelUsage>;

const USAGE_COUNTS = ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens'] as const;

/** One model's token counts and nothing else, without the zero and non-number ones. */
const countsOf = (usage: unknown): ClaudeCodeModelUsage => {
  const counts: ClaudeCodeModelUsage = {};
  if (typeof usage !== 'object' || usage === null) {
    return counts;
  }
  for (const field of USAGE_COUNTS) {
    const value = (usage as Record<string, unknown>)[field];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      counts[field] = value;
    }
  }
  return counts;
};

/** The totals this SDK session last reported, if they were stored for it. */
const readUsageTotals = (session: ProviderRequest['session'], sdkSession: string): ModelTotals | undefined => {
  const stored = session.metadata?.[SDK_SESSION_USAGE_METADATA_KEY] as { sdkSession?: unknown; byModel?: unknown } | undefined;
  if (typeof stored !== 'object' || stored === null || stored.sdkSession !== sdkSession
    || typeof stored.byModel !== 'object' || stored.byModel === null) {
    return undefined;
  }
  const totals: ModelTotals = {};
  for (const [model, usage] of Object.entries(stored.byModel)) {
    totals[model] = countsOf(usage);
  }
  return totals;
};

/**
 * Store a result's running totals for the next query on the same SDK
 * session to start from. A result with no counts at all is the SDK's
 * zeroed crash-or-startup placeholder, which says nothing about the
 * session, so the totals stored before it stay.
 */
const rememberUsageTotals = (session: ProviderRequest['session'], sdkSession: string, totals: ModelTotals): void => {
  const byModel: Record<string, Record<string, number>> = {};
  for (const [model, usage] of Object.entries(totals)) {
    const counts = Object.fromEntries(Object.entries(countsOf(usage)).filter((entry): entry is [string, number] => typeof entry[1] === 'number'));
    if (Object.keys(counts).length > 0) {
      byModel[model] = counts;
    }
  }
  if (Object.keys(byModel).length === 0) {
    return;
  }
  (session.metadata ??= {})[SDK_SESSION_USAGE_METADATA_KEY] = { sdkSession, byModel };
};

/**
 * What one query spent: its result's running totals, less the totals the
 * SDK session started from when the query resumed it.
 *
 * Only when the totals continue from the stored ones: every model stored
 * still listed, and no count lower. A transcript saved without totals, or
 * a session whose running total was reset, starts from nothing, and then
 * the result's totals are the query's own.
 */
const spentSince = (totals: ModelTotals, start: ModelTotals | undefined): ModelTotals => {
  if (start === undefined) {
    return totals;
  }
  const continues = Object.entries(start).every(([model, before]) => {
    const now = totals[model];
    return now !== undefined && USAGE_COUNTS.every((field) => (now[field] ?? 0) >= (before[field] ?? 0));
  });
  if (!continues) {
    return totals;
  }
  const spent: ModelTotals = {};
  for (const [model, usage] of Object.entries(totals)) {
    const before = start[model] ?? {};
    const own: ClaudeCodeModelUsage = {};
    for (const field of USAGE_COUNTS) {
      const value = usage[field];
      if (typeof value === 'number') {
        own[field] = value - (before[field] ?? 0);
      }
    }
    spent[model] = own;
  }
  return spent;
};

/**
 * Whether a failed run is Claude refusing the sign-in. The Agent SDK passes
 * the CLI's text through, which says so in a handful of ways: an HTTP 401,
 * `authentication_error`, an invalid or expired OAuth token, or the CLI's
 * own advice to run `/login`.
 */
const isAuthFailure = (error: unknown): boolean =>
  /\b401\b|authentication_error|invalid api key|invalid bearer|oauth token|unauthori[sz]ed|\/login\b/i
    .test(error instanceof Error ? error.message : String(error));

// The transcript-per-prompt rendering is shared with every harness provider:
// `renderTranscriptPrompt` for a fresh SDK session, `latestUserMessagePrompt`
// for a resumed one.

/**
 * Runs turns through the Claude Agent SDK (Claude Code as a library), so a
 * Claude Pro/Max subscription covers usage instead of per-token API billing.
 *
 * The agent's persona and memory render as the system prompt, and kernel
 * tools bridge into the loop as an in-process MCP server when the host
 * supplies `executeTool` — approvals, allowlists, and events all run on
 * the host side, so this runtime is the same agent as the API provider.
 *
 * Requires Claude Code available on the machine (bundled with the Agent
 * SDK) and either a setup token (`authToken`) or an existing `claude`
 * sign-in.
 */
/**
 * One SDK message, short of the final `result`, as kernel deltas.
 *
 * A `stream_event` is the provider's own stream event forwarded, so it gets
 * the same mapping the API provider performs on the same shapes — kept here
 * rather than shared because the two consume different transports to reach
 * it, and a shared helper would have to be generic over both.
 *
 * Everything else the SDK yields still becomes a delta, a content-free one,
 * because every one of them is the harness reporting that it is working.
 * This used to forward only text, thinking text, and tool input, while this
 * provider's own idle timer counted every message — so the gateway's
 * watchdog, which sees nothing but deltas, aborted turns this provider knew
 * were healthy. Three phases stream none of those fragments: a long think on
 * a model whose thinking display defaults to omitted (the SDK reports it as
 * `thinking_tokens`, not as `thinking_delta`), the SDK waiting out an API
 * retry (`api_retry`), and an automatic compaction (`status`). Slack agents
 * on a subscription failed with `Run aborted: no activity for 120000ms`
 * after their tools had all completed — the watchdog re-arms there — and
 * any of the three would do that while the SDK was still reporting in.
 */
const forwardDelta = async (
  message: ClaudeCodeStreamMessage,
  onDelta: ProviderRequest['onDelta'],
  toolNamesByIndex: Map<number, string>,
  kernelNameFor: (wireName: string) => string,
): Promise<void> => {
  if (!onDelta) {
    return;
  }
  const event = message.event;
  if (message.type !== 'stream_event' || !event) {
    await onDelta(message.type === 'system' && message.subtype === 'thinking_tokens'
      ? { type: 'thinking' }
      : { type: 'progress' });
    return;
  }
  if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
    const toolName = kernelNameFor(event.content_block.name ?? '');
    if (typeof event.index === 'number') {
      toolNamesByIndex.set(event.index, toolName);
    }
    await onDelta({ type: 'tool-call', toolName });
    return;
  }
  if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta' && typeof event.delta.text === 'string') {
    await onDelta({ type: 'text', text: event.delta.text });
    return;
  }
  if (
    (event.type === 'content_block_delta'
      && (event.delta?.type === 'thinking_delta' || event.delta?.type === 'signature_delta'))
    || (event.type === 'content_block_start' && event.content_block?.type === 'thinking')
  ) {
    // Content-free on purpose: a watchdog needs to see a long thinking
    // stretch as progress, and the reasoning itself is never carried.
    await onDelta({ type: 'thinking' });
    return;
  }
  if (event.type === 'content_block_delta' && event.delta?.type === 'input_json_delta' && typeof event.delta.partial_json === 'string') {
    const toolName = typeof event.index === 'number' ? toolNamesByIndex.get(event.index) : undefined;
    if (toolName !== undefined) {
      await onDelta({ type: 'tool-call', toolName, inputFragment: event.delta.partial_json });
      return;
    }
  }
  // A message boundary, a ping, a block closing: no fragment to forward, and
  // still the stream moving.
  await onDelta({ type: 'progress' });
};

/**
 * The SDK's rethrow of the CLI's non-zero exit after the max-turns result.
 * `readMessages` in the Agent SDK puts any error result's text behind the
 * same prefix — an auth failure or an interruption included — so the
 * max-turns text is matched too, and any other error still propagates.
 */
const isMaxTurnsExit = (error: unknown): boolean =>
  error instanceof Error
  && /^Claude Code returned an error result: Reached maximum number of turns\b/.test(error.message);

/**
 * What a failed result says, for the error a turn ends with. The subtype
 * names the failure, except when it is `success`: that is the CLI saying
 * it finished with an answer that is itself an error, such as a spent
 * subscription usage window ("You've hit your session limit · resets
 * 1:27am"). There only the text means anything, and "(success)" in a
 * failure confused the person reading it.
 */
const resultFailure = (message: ClaudeCodeStreamMessage): string => {
  const text = message.result ? `: ${message.result}` : '';
  return message.subtype === 'success' ? text : ` (${message.subtype ?? 'unknown error'})${text}`;
};

export const createClaudeCodeProvider = ({
  authToken,
  authOwner,
  model = DEFAULT_CLAUDE_CODE_MODEL,
  effort: requestedEffort,
  name = 'claude-code',
  systemPrompt,
  executeTool,
  maxTurns,
  pathToClaudeCodeExecutable,
  queryFn = sdkQuery as unknown as ClaudeCodeQueryFn,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  onResumeFailed,
}: ClaudeCodeProviderConfig = {}): ModelProvider => ({
  name,
  async generate(request: ProviderRequest) {
    const effort = requestedEffort ? resolveEffort(model, requestedEffort).effort : undefined;
    // Kernel tools ride into the loop as an in-process MCP server; the
    // host executes each call (approvals and events included) and Claude
    // Code continues the turn with the result. Executions are counted so
    // a failure after side effects can refuse fallback replay.
    const controller = request.signal
      ? linkedAbortController(request.signal)
      : new AbortController();

    // A wedged SDK subprocess yields nothing forever; the idle timer cuts
    // it loose. It resets on every yielded message so healthy long runs
    // stay alive, and it suspends entirely while a hosted tool (approval
    // waits included) is executing — those phases legitimately produce no
    // SDK output for as long as they need.
    let timedOutIdle = false;
    let idleTimer: NodeJS.Timeout | undefined;
    let activeHostedTools = 0;
    const suspendIdleTimer = (): void => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
    };
    const resetIdleTimer = (): void => {
      if (idleTimeoutMs <= 0 || activeHostedTools > 0) {
        return;
      }
      if (idleTimer) {
        clearTimeout(idleTimer);
      }
      idleTimer = setTimeout(() => {
        timedOutIdle = true;
        controller.abort();
      }, idleTimeoutMs);
    };

    let hostedToolRuns = 0;
    // Set for the wrap-up query only, which may not act: a call made there
    // is answered with a refusal and nothing runs — the same shape codex
    // gives a call past its budget.
    let refuseTools = false;
    // The running attempt's input, when this turn can be steered: the
    // stream messages steered in go into, and the uuids of those no result
    // has listed yet.
    let steering: { input: SteerableInput; pending: Set<string> } | undefined;
    const countedExecute: ClaudeCodeToolExecutor | undefined = executeTool
      ? async (session, call, context) => {
          if (refuseTools) {
            return {
              callId: call.id,
              toolName: call.toolName,
              ok: false,
              output: null,
              error: 'No steps are left on this message, so nothing was run. Answer with what you have.',
            };
          }
          hostedToolRuns += 1;
          activeHostedTools += 1;
          suspendIdleTimer();
          let result: Awaited<ReturnType<ClaudeCodeToolExecutor>>;
          try {
            result = await executeTool(session, call, context);
          } finally {
            activeHostedTools -= 1;
            resetIdleTimer();
          }
          // What somebody said since the turn started, which the runner
          // records right after this result, reaches the CLI before the
          // result does, so the CLI folds it into this result in the same
          // turn. Asked only while an attempt can deliver it, and
          // after the tool's own time: waiting on the SDK to take a message
          // is the SDK's progress, so the idle watchdog covers it, and an
          // SDK that stops reading fails the turn as stalled (its abort
          // closes the input, which refuses the message) instead of hanging.
          const current = steering;
          if (current !== undefined && request.steer !== undefined) {
            const steered = await request.steer();
            if (steered !== undefined) {
              const message = steeredPromptMessage(steered);
              current.pending.add(message.uuid!);
              await current.input.push(message);
            }
          }
          return result;
        }
      : undefined;
    const markIfSideEffects = <T>(error: T): T => (hostedToolRuns > 0 ? markHostedToolSideEffects(error) : error);
    // Whether the SDK has yielded anything at all: from the first message
    // on, the harness has this turn's prompt in its own history, and a
    // failure after that must say so (`markPromptDelivered`) or the kernel
    // will send the prompt again on the next resume.
    let delivered = false;
    const markIfDelivered = <T>(error: T): T => (delivered ? markPromptDelivered(error) : error);
    // The abort signal riding into every hosted tool call is the provider's
    // own controller — the union of the caller's cancellation and the idle
    // timeout — so hosted work never outlives the query around it: a
    // cancelled or stalled turn stops local commands and delegated runs
    // too, and an approval granted after the abort can no longer execute.
    const bridgedTools = countedExecute && request.tools && request.tools.length > 0
      ? bridgeKernelTools(request.tools, request.session, countedExecute, { signal: controller.signal })
      : undefined;

    const options: Options = {
      model,
      ...(effort ? { effort } : {}),
      // Rendered fresh for every request, resumed ones included. By default
      // the CLI records a session's system prompt on its first request and
      // sends that record on every resume, so an edited soul, a new memory
      // or a different channel would never reach a conversation already
      // under way. The price is the prompt cache starting over after the
      // prompt changes, which the API provider already pays.
      systemPrompt: { type: 'custom', prompt: createSystemPrompt(request, systemPrompt), snapshot: false },
      // No built-in Claude Code tools: Stratus owns the tool surface.
      tools: [],
      maxTurns: maxTurns ?? (bridgedTools ? DEFAULT_MAX_TURNS : 1),
      // Only when someone is listening: partial messages are pure overhead
      // for a caller that discards them, and the kernel only supplies a
      // sink when a consumer wants deltas.
      ...(request.onDelta ? { includePartialMessages: true } : {}),
      ...(bridgedTools
        ? {
            mcpServers: {
              [MCP_SERVER_NAME]: createSdkMcpServer({
                name: MCP_SERVER_NAME,
                version: '1.0.0',
                instructions: 'Tools provided by the Stratus Agent runtime. Use them when they help; results return as JSON.',
                tools: bridgedTools,
              }),
            },
            allowedTools: bridgedTools.map((tool) => `mcp__${MCP_SERVER_NAME}__${tool.name}`),
          }
        : {}),
      // Aborting the turn must stop the SDK query itself, not just our
      // iteration over it — the kernel contract is that cancelled work
      // ends. The same controller also carries the idle-timeout abort.
      abortController: controller,
      // The env REPLACES the subprocess environment, so inherit ours and
      // then pin the auth: this provider is subscription-billed in both
      // modes (setup token or existing sign-in), so an ambient API key must
      // never silently turn a run into metered API usage.
      env: {
        ...process.env,
        CLAUDE_AGENT_SDK_CLIENT_APP: 'stratus-agent',
        ANTHROPIC_API_KEY: undefined,
        // The bridge already bounds each result (BRIDGED_RESULT_MAX_CHARS).
        // This allows four tokens a character, well above what text
        // ordinarily costs, so a bounded result is not cut a second time
        // and the CLI skips the token-count call it makes before cutting.
        // An operator's explicit setting still wins.
        MAX_MCP_OUTPUT_TOKENS: process.env.MAX_MCP_OUTPUT_TOKENS ?? String(BRIDGED_RESULT_MAX_CHARS * 4),
        // The CLI's silent-turn reminder tells the model, mid-turn, that
        // the user has not heard from it and to post an update. In a chat
        // channel each of those becomes a progress message; Stratus's own
        // prompt already says when to update. Off unless the operator set it.
        CLAUDE_CODE_SILENT_TURN_REMINDER: process.env.CLAUDE_CODE_SILENT_TURN_REMINDER ?? '0',
        ...(authToken ? { CLAUDE_CODE_OAUTH_TOKEN: authToken } : {}),
      },
      ...(pathToClaudeCodeExecutable ? { pathToClaudeCodeExecutable } : {}),
    };

    let resultText: string | undefined;
    // The SDK session a run that used up its turns belongs to, so the
    // wrap-up can resume it; see TURN_LIMIT_NOTE in core.
    let outOfTurns: string | undefined;
    // Whether the SDK reported the turn finished: a stream that closes
    // without a `result` is a run that did not complete, whatever it
    // yielded on the way, and is never silence.
    let completed = false;
    // Tool input arrives as JSON fragments after the block's start event,
    // so the name has to be remembered from the start to label them.
    const toolNamesByIndex = new Map<number, string>();
    // Deltas name tools the way the SDK sees them; consumers are the
    // kernel's, so they are translated back. The SDK prefixes an MCP tool
    // with its server, and a bare name still resolves for anything that
    // does not.
    const wireToKernel = new Map<string, string>();
    for (const [kernelName, wireName] of bridgedToolNames(request.tools ?? [])) {
      wireToKernel.set(wireName, kernelName);
      wireToKernel.set(`mcp__${MCP_SERVER_NAME}__${wireName}`, kernelName);
    }
    const kernelNameFor = (wireName: string): string => wireToKernel.get(wireName) ?? wireName;

    /**
     * Report what one query spent through the request's usage sink, one
     * call per model.
     *
     * `modelUsage` is the SDK session's running total, and a resumed
     * session starts from the totals its transcript saved, so a resumed
     * query's result also carries every earlier query on that SDK session:
     * earlier turns, and earlier attempts and wrap-ups in this one. The
     * totals each query ends on are stored with the session, keyed by the
     * SDK session they belong to, and the next query on it reports only
     * what was added since.
     *
     * Per model rather than summed, because a harness turn routinely spends
     * against several — a sub-agent on a cheaper one, a compaction pass on
     * another — and a thousand tokens of one model is not a thousand of
     * another. The key is the model string the pipeline actually used; the
     * SDK's `canonicalModel` is its own pricing normalization, and pricing
     * is deliberately not this layer's business.
     *
     * An all-zero entry is dropped. The SDK zeroes `modelUsage` on a
     * crash-or-startup-error result, and a model that truly consumed nothing
     * never ran — so a zeroed row is a placeholder rather than a
     * measurement, and recording it would state a cost of zero for a call
     * nobody can see.
     */
    const reportUsage = (totals: ModelTotals | undefined, sdkSession: string | undefined): void => {
      if (!totals) {
        return;
      }
      const byModel = sdkSession === undefined ? totals : spentSince(totals, readUsageTotals(request.session, sdkSession));
      // Kept whether or not this turn has a sink: a later turn that has
      // one would otherwise subtract totals from before this query.
      if (sdkSession !== undefined) {
        rememberUsageTotals(request.session, sdkSession, totals);
      }
      const onUsage = request.onUsage;
      if (!onUsage) {
        return;
      }
      for (const [reportedModel, usage] of Object.entries(byModel)) {
        const counts = {
          ...(typeof usage.inputTokens === 'number' ? { inputTokens: usage.inputTokens } : {}),
          ...(typeof usage.outputTokens === 'number' ? { outputTokens: usage.outputTokens } : {}),
          ...(typeof usage.cacheReadInputTokens === 'number' ? { cacheReadTokens: usage.cacheReadInputTokens } : {}),
          ...(typeof usage.cacheCreationInputTokens === 'number'
            ? { cacheWriteTokens: usage.cacheCreationInputTokens }
            : {}),
        };
        const values = Object.values(counts);
        if (values.length === 0 || values.every((value) => value === 0)) {
          continue;
        }
        onUsage({
          provider: name,
          ...(reportedModel.length > 0 ? { model: reportedModel } : {}),
          ...counts,
        });
      }
    };

    // Resume the SDK's own session when this conversation already has one.
    // The alternative — replaying a flattened transcript every turn — re-
    // sends the whole history on each request and leaves the SDK no way to
    // carry state of its own between turns.
    const fingerprint = authFingerprintOf(authToken);
    const resumeId = readSdkSessionId(request.session, fingerprint, authOwner !== undefined);
    // A turn somebody may write into while it works: its prompt is a stream
    // kept open until the result, so a message steered in after a hosted
    // call can follow the first (`ProviderRequest.steer`). Without tools
    // there is no step to steer at, and without `steer` nothing to take.
    const steerable = request.steer !== undefined && bridgedTools !== undefined;
    const attempt = async (resume: string | undefined, carryOn = false): Promise<void> => {
      const attemptOptions: Options = { ...options, ...(resume ? { resume } : {}) };
      resetIdleTimer();
      const promptText = carryOn
        // A fresh budget on the same SDK session: the runtime's note,
        // not the person's message again.
        ? CONTINUE_NOTE
        : resume
          ? latestUserMessagePrompt(request, { inlineImages: true })
          : renderTranscriptPrompt(request, { inlineImages: true });
      const promptImages = carryOn ? [] : promptImagesOf(request);
      // Per attempt: a message steered into an attempt that ended went with
      // that CLI, and the next one never lists it.
      steering = steerable
        ? { input: createSteerableInput(promptMessage(promptText, promptImages), controller.signal), pending: new Set() }
        : undefined;
      const input = steering?.input;
      const pending = steering?.pending;
      // Set when a result left a steered message for a turn of its own:
      // that turn's answer follows this one's rather than replacing it.
      let answersSteered = false;
      // The LATEST result's totals, not a sum across results: the SDK
      // documents `modelUsage` as a running total, so adding two results
      // together would double-count the first. With the SDK session they
      // belong to, which is what says where the running total started.
      let attemptUsage: ModelTotals | undefined;
      let attemptSdkSession: string | undefined;
      // Set when this attempt ran out of turns with a session to wrap up.
      let ranOutOfTurns = false;
      try {
        for await (const message of queryFn({
          prompt: input?.stream ?? (carryOn ? promptText : runPrompt(promptText, promptImages)),
          options: attemptOptions,
        })) {
          resetIdleTimer();
          delivered = true;
          // Every message carries it, so the id is captured whether the turn
          // succeeds or not — a session that fails mid-turn is still the
          // session the next turn should continue.
          if (message.session_id) {
            rememberSdkSessionId(request.session, message.session_id, fingerprint);
          }
          if (message.type !== 'result') {
            // AWAIT the sink per fragment, the same backpressure the API
            // provider gives it: a throttled consumer pauses this loop
            // rather than queueing the rest of the turn behind itself.
            //
            // With the clock stopped, because that pause is the consumer's
            // time and not the SDK's silence. Counting it as idleness would
            // abort a healthy query for honouring the contract this await
            // exists to keep — the same distinction the gateway watchdog
            // draws when it excludes subscriber time.
            suspendIdleTimer();
            try {
              await forwardDelta(message, request.onDelta, toolNamesByIndex, kernelNameFor);
            } finally {
              resetIdleTimer();
            }
            continue;
          }
          // Captured before the failure branch below: an error result carries
          // the tokens the run spent before it broke, and those were spent.
          if (message.modelUsage) {
            attemptUsage = message.modelUsage;
            attemptSdkSession = message.session_id;
          }
          // The input closes on the result, which ends the query, unless a
          // message steered in is still unlisted: the CLI took it too late
          // to fold in and runs it as a turn of its own, whose result lists
          // it. A CLI that lists nothing can't say, so it closes. Out of
          // turns is the same case: the CLI stopped before the call that
          // would have folded the message in, and that result lists no
          // uuids at all, so the turn on it is its answer.
          for (const uuid of message.user_message_uuids ?? []) {
            pending?.delete(uuid);
          }
          const awaitingSteered = (pending?.size ?? 0) > 0
            && ((message.subtype === 'success' && !message.is_error && message.user_message_uuids !== undefined)
              || message.subtype === 'error_max_turns');
          if (!awaitingSteered) {
            input?.close();
          }
          if (message.subtype === 'success' && !message.is_error) {
            completed = true;
            resultText = answersSteered
              ? [resultText, message.result].filter((text) => text !== undefined && text.length > 0).join('\n\n')
              : message.result;
            answersSteered = awaitingSteered;
            continue;
          }
          // Out of turns is where a long task checks in, not a failure —
          // when there is a session to resume for the summary. Without one
          // there is nothing to wrap up, and it fails as before.
          if (message.subtype === 'error_max_turns' && message.session_id && !refuseTools) {
            outOfTurns = message.session_id;
            ranOutOfTurns = true;
            continue;
          }
          throw new Error(`Claude Code run failed${resultFailure(message)}`);
        }
        // The last result left a steered message for a turn of its own,
        // and the stream ended without that turn. The message is already
        // in the session right after its tool's result, so returning the
        // first answer would read as an answer to both when the model
        // never saw it: fail instead.
        if (answersSteered && (pending?.size ?? 0) > 0) {
          throw new Error(STEER_UNANSWERED);
        }
      } catch (error) {
        // The SDK does not stop at the out-of-turns result: the CLI then
        // exits non-zero, and the SDK raises that exit as "Claude Code
        // returned an error result: Reached maximum number of turns (40)".
        // That reached Slack verbatim as "Something went wrong", in place
        // of the wrap-up the result above already asked for. The result is
        // the answer; the exit after it is the same event again. An abort
        // still fails, because a cancelled turn must not start a wrap-up.
        // Only that exit: any other failure after the result, such as a
        // consumer rejecting a late delta, is still a failure.
        if (ranOutOfTurns && !controller.signal.aborted && isMaxTurnsExit(error)) {
          return;
        }
        throw error;
      } finally {
        input?.close();
        steering = undefined;
        // In a finally so a thrown attempt still reports: the SDK put the
        // counts on the error result, and a failed harness turn that
        // reported nothing would leave the run unreconcilable against
        // Anthropic's own numbers — the only external check this has.
        reportUsage(attemptUsage, attemptSdkSession);
      }
    };

    // Set once the wrap-up has answered: see the return below.
    let wrappedUp = false;
    const wrapUp = async (sdkSessionId: string): Promise<void> => {
      refuseTools = true;
      let attemptUsage: ModelTotals | undefined;
      let attemptSdkSession: string | undefined;
      resetIdleTimer();
      try {
        for await (const message of queryFn({
          prompt: TURN_LIMIT_NOTE,
          options: { ...options, resume: sdkSessionId, maxTurns: 1 },
        })) {
          resetIdleTimer();
          if (message.type !== 'result') {
            suspendIdleTimer();
            try {
              await forwardDelta(message, request.onDelta, toolNamesByIndex, kernelNameFor);
            } finally {
              resetIdleTimer();
            }
            continue;
          }
          if (message.modelUsage) {
            attemptUsage = message.modelUsage;
            attemptSdkSession = message.session_id ?? sdkSessionId;
          }
          if (message.subtype === 'success' && !message.is_error) {
            completed = true;
            resultText = message.result;
            continue;
          }
          throw new Error(
            `Claude Code used all ${options.maxTurns ?? DEFAULT_MAX_TURNS} turns this message allows and could not summarize its progress${resultFailure(message)}. `
            + 'Raise maxTurns in ~/.stratus/config.json for agents that do long multi-step work, or reply to carry on from here.',
          );
        }
      } finally {
        reportUsage(attemptUsage, attemptSdkSession);
      }
    };

    // The images this turn sends beside its prompt, held so a refusal can
    // drop exactly these. Emptied once they are dropped, so a second
    // refusal is not mistaken for theirs.
    let sentImages = promptImagesOf(request);
    const dropRefusedImages = (error: unknown): boolean => {
      if (sentImages.length === 0 || hostedToolRuns > 0 || controller.signal.aborted || !refusedImage(error)) {
        return false;
      }
      sentImages.forEach(omitImage);
      sentImages = [];
      return true;
    };
    const freshAttempt = async (): Promise<void> => {
      // The abandoned attempt may already have streamed fragments, and
      // the replay is a different answer to the same question — without
      // a reset an aggregator concatenates the two into one garbled
      // reply. This is precisely what reset is for: a partial attempt
      // the provider gave up on.
      //
      // Clock stopped around it for the same reason every other awaited
      // sink is: it is the consumer's time, and billing it to the SDK
      // would turn a recoverable failure into an idle timeout before the
      // replacement attempt even starts.
      suspendIdleTimer();
      try {
        await request.onDelta?.({ type: 'reset', reason: 'retry' });
      } finally {
        resetIdleTimer();
      }
      toolNamesByIndex.clear();
      try {
        await attempt(undefined);
      } catch (error) {
        if (!dropRefusedImages(error)) {
          throw error;
        }
        await freshAttempt();
      }
    };

    try {
      try {
        await attempt(resumeId);
      } catch (error) {
        // An image the API could not process. The channel checked its
        // header and trailer, but that is not a decode. It is emptied on
        // the session itself — stored already, and left alone it would
        // fail every later turn the same way — and the turn goes on with
        // a note in its place, the recovery provider-anthropic makes.
        // Fresh rather than resumed: the SDK wrote the refused message into
        // its own session before calling the API, so resuming would send
        // the image again.
        if (dropRefusedImages(error)) {
          await freshAttempt();
        } else {
          // A stored id the SDK no longer has — the transcript was cleared,
          // or the session was made on another machine — must not strand the
          // conversation. Start a fresh SDK session and replay the kernel's
          // history into it, which is what this provider did before resume
          // existed and is still correct, just costlier.
          //
          // Only when nothing has run yet. Once a hosted tool has executed,
          // its side effects are real and already recorded, so replaying the
          // turn would do them twice — the same rule the fallback provider
          // follows, for the same reason.
          if (resumeId === undefined || hostedToolRuns > 0 || controller.signal.aborted) {
            throw error;
          }
          onResumeFailed?.(error);
          await freshAttempt();
        }
      }
      // Out of turns mid-work: with auto-continue on and nothing stopping
      // it, the same SDK session carries on with a fresh budget, as many
      // times as the kernel grants; otherwise it wraps up as before.
      while (outOfTurns !== undefined && resultText === undefined && !controller.signal.aborted && request.mayContinue?.() === true) {
        const sdkSessionId = outOfTurns;
        outOfTurns = undefined;
        toolNamesByIndex.clear();
        await attempt(sdkSessionId, true);
      }
      if (outOfTurns !== undefined && resultText === undefined) {
        await wrapUp(outOfTurns);
        wrappedUp = true;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(
          'Claude Code could not be started. Install it (npm install -g @anthropic-ai/claude-code) and sign in with `claude`, or use an Anthropic API key instead.',
        );
      }
      if (timedOutIdle && !request.signal?.aborted) {
        throw markIfDelivered(markIfSideEffects(
          new Error(`Claude Code produced no output for ${idleTimeoutMs}ms; the run was aborted as stalled.`),
        ));
      }
      if (authOwner !== undefined && !controller.signal.aborted && isAuthFailure(error)) {
        throw markIfDelivered(markIfSideEffects(new Error(
          `Claude refused ${authOwner}'s own sign-in (${error instanceof Error ? error.message : String(error)}). `
          + `The run was not moved onto the shared sign-in. Store a fresh setup token with \`stratus signin set anthropic --agent ${authOwner}\`, `
          + `or remove it with \`stratus signin remove anthropic --agent ${authOwner}\` to use the shared one.`,
          { cause: error },
        )));
      }
      throw markIfDelivered(markIfSideEffects(error));
    } finally {
      if (idleTimer) {
        clearTimeout(idleTimer);
      }
    }

    if (resultText === undefined || resultText.length === 0) {
      // Silence is the answer a turn that may stay quiet may give — see
      // `RunInput.addressed` and `RunInput.replyOptional` in core — when
      // the SDK said the turn finished with nothing to say. Rarely reached:
      // the SDK asks the model again after an answer with no visible text,
      // which is why such a turn is told to answer `NO_REPLY_MARKER`
      // instead. A stream that ended without a result is a run that did
      // not complete, and on any turn is an error.
      if (completed && isReplyOptionalTurn(request.session)) {
        return { parts: [], ...(wrappedUp ? { stoppedEarly: 'turn-limit' as const } : {}) };
      }
      throw markIfDelivered(markIfSideEffects(new Error(
        completed ? 'Claude Code returned an empty response.' : 'Claude Code ended without reporting a result.',
      )));
    }

    // A wrap-up is told to the runner, which marks the session stopped
    // early as it does for its own (`ProviderResponse.stoppedEarly`).
    return { parts: [{ type: 'text' as const, text: resultText }], ...(wrappedUp ? { stoppedEarly: 'turn-limit' as const } : {}) };
  },
});
