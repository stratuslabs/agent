import {
  spawn as nodeSpawn,
  type ChildProcessWithoutNullStreams,
  type SpawnOptionsWithoutStdio,
} from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

import {
  createTrustMarking,
  type ExecutionContext,
  type Executor,
  type JsonObject,
  type JsonValue,
  type Session,
  type Tool,
  type ToolCall,
  type ToolResult,
  type ToolRisk,
  type TrustLevel,
  createDirectExecutor,
  failureResult,
  redactSecrets,
  successResult,
} from '@stratusagent/core';

export interface LocalCommandInvocation {
  command: string;
  args?: string[];
  /**
   * What results call this command, for a tool whose `command` only wraps
   * the one it means (a sandbox runner around a shell). Its results then
   * name this as their `command` and leave `args` out, the failed,
   * timed-out and aborted ones included: a wrapper's arguments (a whole
   * sandbox profile) say nothing about why the command failed, and would
   * be copied into the conversation on every failure. The process runs as
   * `command` and `args` all the same, and the execution a tool's own hooks
   * are handed keeps both. Ignored unless a non-empty string.
   */
  shownAs?: string;
  cwd?: string;
  /**
   * Environment for the child. What this *means* depends on `envMode`:
   * added to the daemon's environment by default, or the whole of it when
   * the invocation asks for a replacement.
   */
  env?: NodeJS.ProcessEnv;
  /**
   * How `env` combines with the daemon's own environment.
   *
   * - `inherit` (default) — `{ ...process.env, ...env }`, which is what a
   *   fixed-argv tool wants: it was written by us, its arguments are not
   *   attacker-chosen, and it may need PATH, HOME, and the rest.
   * - `replace` — the child receives **only** `env`. Nothing from the
   *   daemon's environment reaches it, and the daemon's environment is
   *   where `ANTHROPIC_API_KEY` and every other key an operator exported
   *   lives. A tool that runs a command an agent composed must use this:
   *   otherwise `sh -c 'echo $ANTHROPIC_API_KEY'` is a credential read
   *   that no approval prompt would describe as one, because the command
   *   string the approver saw is not where the secret is named.
   *
   * Pack discipline cannot buy this — a plugin cannot unset what it was
   * not the one to spawn with — so the seam is here.
   */
  envMode?: 'inherit' | 'replace';
  stdin?: string;
  shell?: boolean;
  timeoutMs?: number;
  /**
   * How much of each stream is kept, in bytes. Past it, the stream's first
   * half and last half of that are kept and the middle is read and dropped
   * — read, so the child never blocks on a full pipe — with a note where it
   * was cut, and the execution says so in `stdoutTruncated` /
   * `stderrTruncated` and `stdoutCutBytes` / `stderrCutBytes`. Omitted, the
   * executor's own cap applies.
   */
  maxOutputBytes?: number;
  /**
   * Values the command's output must not carry back. Each is replaced by
   * `[redacted]` in stdout and stderr before any result is built, the
   * failed, timed-out and aborted ones included, so a tool that hands the
   * child a secret (a credential in `env`) keeps a command that prints it
   * from copying it into the transcript. Exact copies only, as core's
   * `redactSecrets` matches them: a command that encodes or splits the
   * value still shows what it printed.
   */
  redact?: readonly string[];
}

export interface LocalCommandExecution {
  command: string;
  args: string[];
  cwd?: string;
  stdout: string;
  stderr: string;
  /**
   * True when stdout ran past `maxOutputBytes`. Its middle was then left
   * out: `stdout` is its start and its end, with a note between them naming
   * how many bytes went, the count `stdoutCutBytes` carries.
   */
  stdoutTruncated: boolean;
  /** True when stderr ran past `maxOutputBytes`, cut as stdout is. */
  stderrTruncated: boolean;
  /** How many bytes of stdout the cut left out. Set only when it was cut. */
  stdoutCutBytes?: number;
  /** How many bytes of stderr the cut left out. Set only when it was cut. */
  stderrCutBytes?: number;
  /** The process's exit code, or -1 when it ended by a signal instead (see `signal`). */
  exitCode: number;
  /**
   * The signal that ended the process, when one did rather than an exit —
   * `SIGKILL` from the system out of memory, `SIGSEGV` from a crash, or the
   * executor's own kill on a timeout or abort. Absent when it exited.
   */
  signal?: NodeJS.Signals;
  timedOut: boolean;
  /** True when the turn's abort signal killed the child before completion. */
  aborted: boolean;
  durationMs: number;
}

export interface LocalCommandContext {
  call: ToolCall;
  session: Session;
  tool: LocalCommandTool;
  /** The turn's abort signal, for parsers that do asynchronous work. */
  signal?: AbortSignal;
  /**
   * The per-call producer channel, for a parser that can tell its output
   * came from outside — see `ExecutionContext.markTrust`. A tool whose
   * every result does declares `outputTrust` instead.
   */
  markTrust?: (trust: TrustLevel) => void;
}

/**
 * What `createCommand` is handed besides the input: the per-call producer
 * channel, so a tool that knows before the process starts what its output
 * can carry labels it once — every result below, the failures included.
 */
export interface LocalCommandCreateContext {
  markTrust?: (trust: TrustLevel) => void;
  /**
   * The label the call was approved under (`ExecutionContext.decidedTrust`),
   * for a tool with `trustBeforeCall` to compare with what it reads now,
   * the last moment before the process exists.
   */
  decidedTrust?: TrustLevel;
}

export interface LocalCommandTool extends Tool {
  runtime: 'local-command';
  createCommand(
    input: ToolCall['input'],
    session: Session,
    context?: LocalCommandCreateContext,
  ): LocalCommandInvocation | Promise<LocalCommandInvocation>;
  /**
   * Asked once the process has exited — success, failure, timeout or abort
   * alike — for a label its output may carry that was not knowable when the
   * command was built: a file it read may have been marked since. Whatever
   * it returns is marked like `markTrust`; a hook that throws marks
   * `external`, since that output's provenance is then unvouched for.
   */
  settleTrust?(session: Session): TrustLevel | undefined | Promise<TrustLevel | undefined>;
  parseResult?(result: LocalCommandExecution, context: LocalCommandContext): JsonValue | Promise<JsonValue>;
  /**
   * Asked when the command exited non-zero (not on a timeout or an abort),
   * for fields to add to the failed result's output beside the execution
   * record: what the tool can say about why it failed. A key the record
   * already has keeps the record's value. A hook that throws, returns
   * anything but an object, or hasn't answered within 2 s or by the time
   * the turn stops adds nothing, and the failure is reported as it was.
   */
  annotateFailure?(result: LocalCommandExecution, context: LocalCommandContext): JsonObject | undefined | Promise<JsonObject | undefined>;
}

export interface LocalCommandToolDefinition {
  name: string;
  description?: string;
  parameters?: JsonObject;
  /** See ToolRisk in @stratusagent/core. Omitted means `gated`. */
  risk?: ToolRisk;
  /** See Tool.outputTrust in @stratusagent/core. Omitted means `agent`. */
  outputTrust?: TrustLevel;
  /** See Tool.activity in @stratusagent/core. */
  activity?: string;
  /** See Tool.trustBeforeCall in @stratusagent/core. */
  trustBeforeCall?(session: Session): TrustLevel | undefined | Promise<TrustLevel | undefined>;
  createCommand(
    input: ToolCall['input'],
    session: Session,
    context?: LocalCommandCreateContext,
  ): LocalCommandInvocation | Promise<LocalCommandInvocation>;
  /**
   * Asked once the process has exited — success, failure, timeout or abort
   * alike — for a label its output may carry that was not knowable when the
   * command was built: a file it read may have been marked since. Whatever
   * it returns is marked like `markTrust`; a hook that throws marks
   * `external`, since that output's provenance is then unvouched for.
   */
  settleTrust?(session: Session): TrustLevel | undefined | Promise<TrustLevel | undefined>;
  parseResult?(result: LocalCommandExecution, context: LocalCommandContext): JsonValue | Promise<JsonValue>;
  /**
   * Asked when the command exited non-zero (not on a timeout or an abort),
   * for fields to add to the failed result's output beside the execution
   * record: what the tool can say about why it failed. A key the record
   * already has keeps the record's value. A hook that throws, returns
   * anything but an object, or hasn't answered within 2 s or by the time
   * the turn stops adds nothing, and the failure is reported as it was.
   */
  annotateFailure?(result: LocalCommandExecution, context: LocalCommandContext): JsonObject | undefined | Promise<JsonObject | undefined>;
}

export type LocalSpawn = (
  command: string,
  args: readonly string[],
  options: SpawnOptionsWithoutStdio,
) => ChildProcessWithoutNullStreams;

export interface LocalCommandExecutorOptions {
  fallback?: Executor;
  spawn?: LocalSpawn;
  defaultTimeoutMs?: number;
  maxTimeoutMs?: number;
  /**
   * Per-stream cap for invocations that set none of their own. Not a
   * ceiling on theirs: a tool that asks for more gets it.
   */
  maxOutputBytes?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
/**
 * The longest a local command may run unless the host sets its own
 * ceiling: five minutes. A request for longer is cut to it, and the
 * timeout message says so, because a model that asked for an hour and was
 * killed at five minutes otherwise has no way to tell why.
 */
export const LOCAL_COMMAND_MAX_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_TIMEOUT_MS = LOCAL_COMMAND_MAX_TIMEOUT_MS;
// Per stream. Output is accumulated in the daemon's heap as it arrives, and
// before this cap existed `head -c 300000000 /dev/zero | tr '\0' a` took a
// daemon from 108 MB to 785 MB resident — and left it there — for a result
// tool-shell then cut to 100 KB. Generous, because this is the floor for
// every local-command tool, not a tool's own idea of a useful result.
const DEFAULT_MAX_OUTPUT_BYTES = 10_000_000;

export const defineLocalCommandTool = ({
  name,
  description,
  parameters,
  risk,
  outputTrust,
  activity,
  trustBeforeCall,
  createCommand,
  settleTrust,
  parseResult,
  annotateFailure,
}: LocalCommandToolDefinition): LocalCommandTool => ({
  name,
  ...(description ? { description } : {}),
  ...(parameters ? { parameters } : {}),
  // Forwarded, not dropped: this factory makes the tools that spawn
  // processes, so it is the last place a declared risk should go missing.
  ...(risk ? { risk } : {}),
  ...(outputTrust ? { outputTrust } : {}),
  ...(activity !== undefined ? { activity } : {}),
  ...(trustBeforeCall ? { trustBeforeCall } : {}),
  runtime: 'local-command',
  createCommand,
  ...(settleTrust ? { settleTrust } : {}),
  ...(parseResult ? { parseResult } : {}),
  ...(annotateFailure ? { annotateFailure } : {}),
  async execute() {
    throw new Error(`Local command tool must run through LocalCommandExecutor: ${name}`);
  },
});

export const isLocalCommandTool = (tool: Tool): tool is LocalCommandTool => {
  return 'runtime' in tool && tool.runtime === 'local-command' && typeof (tool as LocalCommandTool).createCommand === 'function';
};

export class LocalCommandExecutor implements Executor {
  private readonly fallback: Executor;
  private readonly spawn: LocalSpawn;
  private readonly defaultTimeoutMs: number;
  private readonly maxTimeoutMs: number;
  private readonly maxOutputBytes: number;

  constructor(options: LocalCommandExecutorOptions = {}) {
    this.fallback = options.fallback ?? createDirectExecutor();
    this.spawn = options.spawn ?? nodeSpawn;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxTimeoutMs = options.maxTimeoutMs ?? DEFAULT_MAX_TIMEOUT_MS;
    this.maxOutputBytes = resolveMaxOutputBytes(options.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES);
  }

  async execute(call: ToolCall, tool: Tool, session: Session, context?: ExecutionContext): Promise<ToolResult> {
    if (!isLocalCommandTool(tool)) {
      return this.fallback.execute(call, tool, session, context);
    }

    // Every result below carries the label the tool's channels resolve to,
    // the failures included: a command's stderr is that command's text.
    const marking = createTrustMarking(tool, context);
    const trust = (): TrustLevel => marking.resolve();
    try {
      // The factory runs before any process exists, so the signal must be
      // observed here too: a cancelled turn settles even if createCommand
      // never does, and a command is never spawned after cancellation just
      // to be killed — its startup side effects would already be real.
      const signal = context?.signal;
      if (signal?.aborted) {
        return failureResult(call, `Command aborted before start: ${call.toolName}`, null, trust());
      }
      const invocation = await raceWithAbort(tool.createCommand(call.input, session, {
        markTrust: marking.context.markTrust!,
        ...(context?.decidedTrust ? { decidedTrust: context.decidedTrust } : {}),
      }), signal, 'Command construction');
      if (signal?.aborted) {
        return failureResult(call, `Command aborted before start: ${call.toolName}`, null, trust());
      }
      const timeoutMs = resolveTimeoutMs(invocation.timeoutMs, this.defaultTimeoutMs, this.maxTimeoutMs);
      const shownAs = typeof invocation.shownAs === 'string' && invocation.shownAs.length > 0 ? invocation.shownAs : undefined;
      const execution = await runLocalCommand(invocation, {
        spawn: this.spawn,
        timeoutMs,
        maxOutputBytes: resolveMaxOutputBytes(invocation.maxOutputBytes, this.maxOutputBytes),
        ...(context?.signal ? { signal: context.signal } : {}),
      });
      // Before any result is built, so each one below carries it. Not raced
      // against the signal: an aborted command's partial output still
      // reaches the model, and must not lose its label to the abort. Bounded
      // instead: a hook that never settles (a ledger swapped for a FIFO)
      // labels `external` rather than holding the turn forever.
      if (tool.settleTrust) {
        try {
          const settled = await settleWithin(tool.settleTrust(session), SETTLE_TRUST_TIMEOUT_MS);
          if (settled !== undefined) {
            marking.context.markTrust!(settled);
          }
        } catch {
          marking.context.markTrust!('external');
        }
      }

      // What results call the command and carry of its invocation; the
      // execution itself, handed to the tool's hooks, stays as spawned.
      const named = shownAs ?? execution.command;
      const record = (): JsonObject => serializeExecution(execution, shownAs);

      if (execution.aborted) {
        return failureResult(
          call,
          `Command aborted: ${named}`,
          record(),
          trust(),
        );
      }

      if (execution.timedOut && execution.exitedBeforeTimeoutMs !== undefined) {
        // The command was done; a job it left in the background still had
        // its stdout, and the call waits for every pipe to close. "Timed
        // out" alone reads as a slow command, and the obvious next try, a
        // longer timeout, waits longer for the same result. The ceiling is
        // not the cause either, so this comes first.
        const ended = execution.signal !== undefined
          ? `was ended by ${execution.signal}`
          : `exited with code ${execution.exitCode}`;
        return failureResult(
          call,
          `Command ${ended} after ${execution.exitedBeforeTimeoutMs}ms, but something it started in the background kept its output open, `
            + `so the call waited out the ${timeoutMs}ms timeout and then killed what was still running: ${named}. `
            + 'To leave a job running, start it with its output redirected to a file (`job > job.log 2>&1 &`) and check the file in a later call.',
          record(),
          trust(),
        );
      }

      if (execution.timedOut) {
        // Cut to the ceiling rather than the timeout it asked for: say so,
        // and what to do instead, or the next attempt asks for the same
        // impossible hour and is killed at the same five minutes.
        // What was asked for is the invocation's own timeout or, without a
        // usable one, the executor's default — either can exceed the ceiling.
        const requested = typeof invocation.timeoutMs === 'number' && Number.isFinite(invocation.timeoutMs) && invocation.timeoutMs > 0
          ? invocation.timeoutMs
          : this.defaultTimeoutMs;
        const capped = requested > timeoutMs;
        return failureResult(
          call,
          capped
            ? `Command timed out after ${timeoutMs}ms, the most a command may run here (it asked for ${requested}ms): ${named}. `
              + 'Start longer work in the background with its output redirected to a file, and check the file in a later call.'
            : `Command timed out after ${timeoutMs}ms: ${named}`,
          record(),
          trust(),
        );
      }

      if (execution.exitCode !== 0) {
        return failureResult(
          call,
          execution.signal !== undefined
            ? `Command was killed by ${execution.signal}${killedBecause(execution.signal)}: ${named}`
            : `Command exited with code ${execution.exitCode}: ${named}`,
          await annotatedFailure(record(), execution, tool, { call, session, tool, ...(signal ? { signal } : {}) }),
          trust(),
        );
      }

      try {
        // Parsing can be asynchronous too; a parser blocked at cancellation
        // must not keep the settled subprocess's turn pending.
        const markTrust = marking.context.markTrust;
        const output = tool.parseResult
          ? await raceWithAbort(
              tool.parseResult(execution, {
                call,
                session,
                tool,
                ...(signal ? { signal } : {}),
                ...(markTrust ? { markTrust } : {}),
              }),
              signal,
              'Result parsing',
            )
          : record();
        return successResult(call, output, trust());
      } catch (error) {
        return failureResult(call, error, record(), trust());
      }
    } catch (error) {
      return failureResult(call, error, null, trust());
    }
  }
}

/** The longest a tool's `annotateFailure` may take before the failure is reported without its fields. */
const ANNOTATE_FAILURE_TIMEOUT_MS = 2_000;

/**
 * A non-zero exit's execution record, plus what its tool's `annotateFailure`
 * adds. The command has already run, so its failure is reported whatever
 * the hook does: one that throws, stalls or outlives the turn loses only
 * its own fields. It adds to the record and never rewrites it, so a key the
 * record has keeps the record's value.
 */
const annotatedFailure = async (
  record: JsonObject,
  execution: LocalCommandExecution,
  tool: LocalCommandTool,
  context: LocalCommandContext,
): Promise<JsonObject> => {
  if (!tool.annotateFailure) {
    return record;
  }
  let fields: unknown;
  try {
    fields = await raceWithAbort(
      settleWithin(tool.annotateFailure(execution, context), ANNOTATE_FAILURE_TIMEOUT_MS),
      context.signal,
      'Failure annotation',
    );
  } catch {
    return record;
  }
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) {
    return record;
  }
  const added = Object.entries(fields as JsonObject).filter(([key]) => !Object.hasOwn(record, key));
  return { ...record, ...Object.fromEntries(added) };
};

/** The longest a tool's `settleTrust` may take before its output is labelled `external`. */
const SETTLE_TRUST_TIMEOUT_MS = 2_000;

/** The hook's answer, or a rejection once `ms` pass, so the caller's catch labels `external`. */
const settleWithin = async <T>(value: T | Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(value),
      new Promise<never>((_, reject) => {
        // Not unref'd: cleared below either way, and an unref'd bound lets a
        // process with nothing else running exit mid-turn instead of
        // labelling the result (`stratus run`, or a test on Node 22).
        timer = setTimeout(() => reject(new Error('settleTrust timed out')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

export const createLocalCommandExecutor = (
  options: LocalCommandExecutorOptions = {},
): Executor => new LocalCommandExecutor(options);

// Settles as soon as the signal fires, whether or not the wrapped work
// ever does — an unresponsive command factory must not pin a cancelled
// turn open.
const raceWithAbort = async <T>(work: Promise<T> | T, signal: AbortSignal | undefined, what: string): Promise<T> => {
  if (!signal) {
    return work;
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new Error(`${what} aborted.`));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(work).then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
};

const resolveTimeoutMs = (
  requested: number | undefined,
  defaultTimeoutMs: number,
  maxTimeoutMs: number,
): number => {
  const candidate = requested ?? defaultTimeoutMs;
  if (!Number.isFinite(candidate) || candidate <= 0) {
    return defaultTimeoutMs;
  }

  return Math.min(candidate, maxTimeoutMs);
};

const resolveMaxOutputBytes = (requested: number | undefined, fallback: number): number =>
  requested !== undefined && Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : fallback;

/** One stream as it was collected: whole, or its start and its end. */
interface CollectedOutput {
  /** The whole stream, or its start when `cutBytes` is above zero. */
  head: string;
  /** The stream's end when it was cut; empty when it wasn't. */
  tail: string;
  /** Bytes of the stream that neither part holds; 0 when nothing was cut. */
  cutBytes: number;
}

/** The most bytes a UTF-8 character continues past its first. */
const UTF8_MAX_CONTINUATION_BYTES = 3;

/** How many bytes at the end of `bytes` start a UTF-8 character they don't finish. */
const unfinishedCharacterBytes = (bytes: Buffer): number => {
  for (let back = 1; back <= Math.min(UTF8_MAX_CONTINUATION_BYTES, bytes.length); back += 1) {
    const byte = bytes[bytes.length - back]!;
    if ((byte & 0xc0) === 0x80) {
      continue;
    }
    const length = byte >= 0xf8 ? 1 : byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return length > back ? back : 0;
  }
  return 0;
};

/**
 * Collects one stream into at most `maxBytes`: the first half of the cap,
 * then a rolling last half. A long output's end is where a build says why
 * it failed and a test run what passed, and a command that already changed
 * something can't be run again just to see how it ended, so a cap that kept
 * only the start dropped what mattered most. Decoded at the end, each part
 * cut between characters. Past the cap, chunks are still read — an unread
 * pipe fills and blocks the writer, and a command stalled on its own output
 * is indistinguishable from a hang until the timeout kills it — but only
 * the last half-cap of them is held, so a flood never sits whole in memory.
 */
const createOutputSink = (maxBytes: number): { write: (chunk: Buffer) => void; end: () => CollectedOutput; truncated: () => boolean } => {
  const headCap = Math.ceil(maxBytes / 2);
  const tailCap = maxBytes - headCap;
  const head: Buffer[] = [];
  let headBytes = 0;
  let tail: Buffer[] = [];
  let tailBytes = 0;
  let total = 0;
  return {
    write: (chunk) => {
      total += chunk.length;
      let rest = chunk;
      if (headBytes < headCap) {
        const taken = rest.subarray(0, headCap - headBytes);
        head.push(taken);
        headBytes += taken.length;
        rest = rest.subarray(taken.length);
      }
      if (rest.length === 0 || tailCap === 0) {
        return;
      }
      if (rest.length >= tailCap) {
        // Copied, so the dropped part of a big chunk isn't kept alive by a view.
        tail = [Buffer.from(rest.subarray(rest.length - tailCap))];
        tailBytes = tailCap;
        return;
      }
      tail.push(rest);
      tailBytes += rest.length;
      while (tailBytes - tail[0]!.length >= tailCap) {
        tailBytes -= tail.shift()!.length;
      }
    },
    end: () => {
      if (total <= maxBytes) {
        // It all fit, so the head and the tail are the stream unbroken.
        const decoder = new StringDecoder('utf8');
        return { head: decoder.write(Buffer.concat([...head, ...tail])) + decoder.end(), tail: '', cutBytes: 0 };
      }
      // The start, less a character the cut lands inside.
      const first = Buffer.concat(head);
      const firstKept = first.length - unfinishedCharacterBytes(first);
      // The end, from the first byte that starts a character. Bounded, so
      // output that isn't text can't have its whole tail skipped.
      const kept = Buffer.concat(tail);
      const last = kept.subarray(Math.max(0, kept.length - tailCap));
      let from = 0;
      while (from < Math.min(last.length, UTF8_MAX_CONTINUATION_BYTES) && (last[from]! & 0xc0) === 0x80) {
        from += 1;
      }
      return {
        head: first.subarray(0, firstKept).toString('utf8'),
        tail: last.subarray(from).toString('utf8'),
        // Counted in the stream's own bytes, never the decoded text's: a byte
        // that isn't UTF-8 decodes to U+FFFD, three bytes for one, and a
        // count taken from the text could reach 0 and read as nothing cut.
        cutBytes: total - firstKept - (last.length - from),
      };
    },
    truncated: () => total > maxBytes,
  };
};

/** What stands where a stream's middle was cut. */
const cutNote = (bytes: number): string =>
  `\n[Stratus: ${bytes.toLocaleString('en-US')} bytes of this output were cut here. Its start and its end are kept.]\n`;

/** The fewest characters of a value, left at a cut, that are masked too. */
const CUT_VALUE_MIN_CHARS = 4;

/**
 * One stream's text with every value in `redact` masked, as core's
 * `redactSecrets` does it. A cut can land inside a printed value, and most
 * of a key is as good as all of it, so at an edge the cap cut — the end of
 * a stream's start, the beginning of its end — the part of a value left
 * there is masked as well. Three characters or fewer stay: that much says
 * no more than a key's kind (`sk-`), or its last three.
 */
const redactOutput = (text: string, redact: readonly string[] | undefined, cut: { atStart?: boolean; atEnd?: boolean } = {}): string => {
  // A tool is plain JavaScript to the executor; a value that isn't a string
  // must not throw away the output of a command that has already run.
  const values = (redact ?? []).filter((value): value is string => typeof value === 'string' && value !== '');
  if (values.length === 0) {
    return text;
  }
  let masked = redactSecrets(text, values);
  if (cut.atEnd) {
    masked = maskCutValue(masked, values, 'end');
  }
  if (cut.atStart) {
    masked = maskCutValue(masked, values, 'start');
  }
  return masked;
};

/** `text` with the longest part of a value the cut left at one edge masked. */
const maskCutValue = (text: string, values: readonly string[], edge: 'start' | 'end'): string => {
  let cut = 0;
  for (const value of values) {
    for (let length = Math.min(value.length - 1, text.length); length >= CUT_VALUE_MIN_CHARS && length > cut; length -= 1) {
      const found = edge === 'end' ? text.endsWith(value.slice(0, length)) : text.startsWith(value.slice(value.length - length));
      if (found) {
        cut = length;
        break;
      }
    }
  }
  if (cut === 0) {
    return text;
  }
  return edge === 'end' ? `${text.slice(0, -cut)}[redacted]` : `[redacted]${text.slice(cut)}`;
};

/** A collected stream as a result shows it: masked, and noted where it was cut. */
const shownOutput = (collected: CollectedOutput, redact: readonly string[] | undefined): string =>
  collected.cutBytes === 0
    ? redactOutput(collected.head, redact)
    : `${redactOutput(collected.head, redact, { atEnd: true })}${cutNote(collected.cutBytes)}${redactOutput(collected.tail, redact, { atStart: true })}`;

/**
 * Who usually sent the one signal a command can't explain itself. SIGKILL
 * can't be caught, so nothing on stderr says why, and the likeliest sender
 * is the system reclaiming memory, which running the same command again
 * does not fix. A crash's SIGSEGV or SIGABRT usually leaves its own trace
 * on stderr, and a SIGTERM or SIGINT came from whoever stopped it.
 */
const killedBecause = (signal: NodeJS.Signals): string =>
  signal === 'SIGKILL' ? ', which is usually the system running out of memory or another process stopping it' : '';

/**
 * An execution as `runLocalCommand` reports it: what the hooks see, plus
 * what only the executor's own failure message reads.
 */
interface LocalCommandRun extends LocalCommandExecution {
  /**
   * How long the process ran, when it had already exited by the time the
   * timeout fired: the call was held open by its output pipe, which
   * something it started in the background still had, not by the command.
   */
  readonly exitedBeforeTimeoutMs?: number;
}

const runLocalCommand = async (
  invocation: LocalCommandInvocation,
  options: { spawn: LocalSpawn; timeoutMs: number; maxOutputBytes: number; signal?: AbortSignal },
): Promise<LocalCommandRun> => {
  const startedAt = Date.now();
  const args = invocation.args ?? [];
  let timedOut = false;
  let aborted = false;
  const stdout = createOutputSink(options.maxOutputBytes);
  const stderr = createOutputSink(options.maxOutputBytes);

  const child = options.spawn(invocation.command, args, {
    cwd: invocation.cwd,
    // `replace` hands over exactly what was granted — an empty object when
    // nothing was, which is a child with no environment rather than a child
    // with the daemon's.
    env: invocation.envMode === 'replace'
      ? { ...invocation.env }
      : (invocation.env ? { ...process.env, ...invocation.env } : process.env),
    shell: invocation.shell ?? false,
    // Own process group (POSIX), so cancellation and timeouts can kill the
    // whole tree — a shell's or tool's own children included — rather than
    // only the direct child.
    ...(process.platform !== 'win32' ? { detached: true } : {}),
  });

  const killTree = (): void => {
    if (process.platform !== 'win32' && typeof child.pid === 'number') {
      try {
        process.kill(-child.pid, 'SIGKILL');
        return;
      } catch {
        // Group already gone or not a leader; fall through to direct kill.
      }
    }
    child.kill('SIGKILL');
  };

  // A kill reaches the process group, not the pipes. A grandchild that
  // moved to its own session — `setsid`, a daemonizing server, anything
  // `nohup … &` starts under a shell that then exits — inherited the
  // command's stdout and keeps it open after everything in the group is
  // dead, and `'close'` waits for every stdio stream: a 2s timeout on
  // `setsid sleep 60 &` settled after 61s, when the escapee happened to
  // exit. So once the tree has been killed, the call settles on the
  // child's exit instead, and whatever the survivor writes afterwards is
  // read and dropped. Read, not cut off: destroying the read end would
  // hand the survivor SIGPIPE on its next write, and the point of leaving
  // it alive is that it stays alive. The handles are unref'd so an
  // escapee's pipe cannot hold a one-shot CLI run open either.
  let released = false;
  const releaseStdio = (): void => {
    released = true;
    unrefStream(child.stdout);
    unrefStream(child.stderr);
    settleOnExit();
  };

  child.stdout.on('data', (chunk: Buffer) => {
    if (!released) {
      stdout.write(chunk);
    }
  });

  child.stderr.on('data', (chunk: Buffer) => {
    if (!released) {
      stderr.write(chunk);
    }
  });

  let settle: (code: number) => void = () => {};
  let fail: (error: Error) => void = () => {};
  const settled = new Promise<number>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  let exitCode: number | undefined;
  let exitedAt: number | undefined;
  // Node reports a death by signal as `code: null` beside the signal's
  // name; without keeping the name, all that survives is the -1 below.
  let endedBy: NodeJS.Signals | undefined;
  // The exit may already have happened when the timeout fires — a command
  // that finished, leaving a survivor on its pipe, looks exactly like one
  // still running until then.
  const settleOnExit = (): void => {
    if (released && exitCode !== undefined) {
      settle(exitCode);
    }
  };
  child.once('error', fail);
  child.once('exit', (code, signal) => {
    exitCode = code ?? -1;
    exitedAt = Date.now();
    // 'exit' always comes before 'close', on either way of settling.
    endedBy = signal ?? undefined;
    settleOnExit();
  });
  child.once('close', (code) => {
    settle(code ?? -1);
  });

  if (typeof invocation.stdin === 'string') {
    child.stdin.end(invocation.stdin);
  } else {
    child.stdin.end();
  }

  let exitedBeforeTimeoutMs: number | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    if (exitedAt !== undefined) {
      exitedBeforeTimeoutMs = exitedAt - startedAt;
    }
    killTree();
    releaseStdio();
  }, options.timeoutMs);
  timer.unref();

  // The turn's abort signal kills the child directly — an aborted turn must
  // leave no orphaned subprocess behind.
  const onAbort = (): void => {
    aborted = true;
    killTree();
    releaseStdio();
  };
  if (options.signal?.aborted) {
    onAbort();
  } else {
    options.signal?.addEventListener('abort', onAbort, { once: true });
  }

  try {
    const exitCode = await settled;
    const out = stdout.end();
    const err = stderr.end();

    return {
      command: invocation.command,
      args: [...args],
      ...(invocation.cwd ? { cwd: invocation.cwd } : {}),
      stdout: shownOutput(out, invocation.redact),
      stderr: shownOutput(err, invocation.redact),
      stdoutTruncated: stdout.truncated(),
      stderrTruncated: stderr.truncated(),
      ...(out.cutBytes > 0 ? { stdoutCutBytes: out.cutBytes } : {}),
      ...(err.cutBytes > 0 ? { stderrCutBytes: err.cutBytes } : {}),
      exitCode,
      ...(endedBy !== undefined ? { signal: endedBy } : {}),
      timedOut,
      aborted,
      durationMs: Date.now() - startedAt,
      ...(exitedBeforeTimeoutMs !== undefined ? { exitedBeforeTimeoutMs } : {}),
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
};

// The stdio streams are typed as bare Readables, but a spawned child's are
// sockets over pipes, and a socket can be unref'd.
const unrefStream = (stream: NodeJS.ReadableStream): void => {
  const candidate = stream as { unref?: () => void };
  if (typeof candidate.unref === 'function') {
    candidate.unref();
  }
};

/** The execution as a result carries it: under `shownAs`, when the invocation gave one, and then without the wrapper's `args`. */
const serializeExecution = (execution: LocalCommandExecution, shownAs?: string): JsonObject => ({
  ...(shownAs !== undefined ? { command: shownAs } : { command: execution.command, args: execution.args }),
  ...(execution.cwd ? { cwd: execution.cwd } : {}),
  stdout: execution.stdout,
  stderr: execution.stderr,
  stdoutTruncated: execution.stdoutTruncated,
  stderrTruncated: execution.stderrTruncated,
  ...(execution.stdoutCutBytes !== undefined ? { stdoutCutBytes: execution.stdoutCutBytes } : {}),
  ...(execution.stderrCutBytes !== undefined ? { stderrCutBytes: execution.stderrCutBytes } : {}),
  exitCode: execution.exitCode,
  ...(execution.signal !== undefined ? { signal: execution.signal } : {}),
  timedOut: execution.timedOut,
  aborted: execution.aborted,
  durationMs: execution.durationMs,
});
