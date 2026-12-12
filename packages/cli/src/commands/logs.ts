import { logsDirPath } from '@stratusagent/state';
import {
  currentLogPosition,
  formatLogRecord,
  readRecentRecords,
  tailLog,
  type LogRecord,
} from '../logs.ts';
import type { CliStreams, CliEnvironment } from '../environment.ts';
import { writeLine } from '../io.ts';
import type { ParsedLogsCommand } from '../parse.ts';

/**
 * `stratus logs` — the daemon's structured log, filtered. `serve` streams
 * to its own stdout, which is gone the moment it runs under a service
 * manager; this reads the file it also writes, from any terminal.
 */
export const runLogs = async (
  command: ParsedLogsCommand,
  streams: CliStreams,
  env: CliEnvironment = {},
): Promise<number> => {
  const dir = logsDirPath(env);
  const filter = {
    ...(command.agentId ? { agentId: command.agentId } : {}),
    ...(command.sessionId ? { sessionId: command.sessionId } : {}),
  };
  const emit = (record: LogRecord): void => {
    writeLine(streams.stdout, command.format === 'json' ? JSON.stringify(record) : formatLogRecord(record));
  };

  // Captured BEFORE the backlog is read: the daemon keeps writing while a
  // large backlog prints, and a follower that takes its offset afterwards
  // skips everything written in between — permanently.
  const followFrom = command.follow ? await currentLogPosition(dir) : undefined;
  // Bounded by the same offset the follower resumes from: without it, a
  // record written between the two reads is printed by the backlog and
  // then again by the stream.
  const recent = await readRecentRecords(dir, command.limit, filter, followFrom);
  for (const record of recent) {
    emit(record);
  }

  if (!command.follow) {
    // -n 0 asked for no backlog, so an empty result needs no explaining.
    if (recent.length === 0 && command.format === 'text' && command.limit > 0) {
      writeLine(streams.stdout, await emptyResultLine(dir, command));
    }
    return 0;
  }

  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  // A follow only ends when interrupted, so a reader that stopped early
  // (`stratus logs -f | grep -m1 x`) has to end it too, or the pipeline
  // waits forever on a follower writing to nobody.
  for (const signal of [env.shutdownSignal, env.outputClosed]) {
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) {
      stop();
    }
  }
  try {
    await tailLog({
      dir,
      filter,
      ...(followFrom !== undefined ? { startPosition: followFrom } : {}),
      signal: controller.signal,
      onRecord: emit,
    });
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
  return 0;
};

/**
 * Why a read printed nothing. A filter that matched no record on a log
 * that has some (another agent's id, a typo, an old session) is not a
 * daemon that never started, and saying so sends the operator after the
 * wrong problem.
 */
const emptyResultLine = async (dir: string, command: ParsedLogsCommand): Promise<string> => {
  // Truthiness, as the filter above reads them.
  const subjects = [
    ...(command.agentId ? [{ name: `agent ${command.agentId}`, flag: '--agent' }] : []),
    ...(command.sessionId ? [{ name: `session ${command.sessionId}`, flag: '--session' }] : []),
  ];
  if (subjects.length === 0 || (await readRecentRecords(dir, 1)).length === 0) {
    return `No log records yet in ${dir}. Start the daemon with \`stratus serve\`.`;
  }
  const subject = subjects.map((entry) => entry.name).join(' in ');
  const flags = subjects.map((entry) => entry.flag).join(' and ');
  return `No log records for ${subject} in ${dir}. Run \`stratus logs\` without ${flags} to see the others.`;
};
