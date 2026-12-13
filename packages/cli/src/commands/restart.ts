import {
  runningGatewayBase,
  callRunningGateway,
  gatewayErrorMessage,
  GatewayCallError,
  noRunningDaemonMessage,
} from '../daemon.ts';
import type { CliStreams, CliEnvironment } from '../environment.ts';
import { writeLine } from '../io.ts';
import type { ParsedRestartCommand } from '../parse.ts';

/**
 * How long the daemon gets to answer a restart request. The route only
 * checks that the config will load and announces the drain, so it answers
 * at once; without a limit, a daemon that took the connection and never
 * answered would hold the command until fetch's own five-minute limit,
 * saying nothing, when a stuck daemon is what a restart is often for.
 */
const RESTART_REQUEST_TIMEOUT_MS = 10_000;

export const runRestart = async (
  command: ParsedRestartCommand,
  streams: CliStreams,
  env: CliEnvironment = {},
): Promise<number> => {
  const base = await runningGatewayBase(env, command);
  if (!base) {
    writeLine(streams.stderr, `Error: ${noRunningDaemonMessage(env)}`);
    return 1;
  }
  let response: Response;
  try {
    response = await callRunningGateway(env, command, base, '/api/v1/restart', {
      reason: command.reason ?? 'stratus restart',
      ...(command.drainTimeoutMs !== undefined ? { drainTimeoutMs: command.drainTimeoutMs } : {}),
    }, 'POST', RESTART_REQUEST_TIMEOUT_MS);
  } catch (error) {
    if (!(error instanceof GatewayCallError && error.timedOut)) {
      throw error;
    }
    // The request may have landed and only its answer been lost, so this
    // cannot say the restart did not happen. The way to tell is where the
    // daemon runs, which is not always here (--gateway).
    writeLine(
      streams.stderr,
      `Error: the daemon at ${base} did not answer the restart request within ${RESTART_REQUEST_TIMEOUT_MS / 1000}s, `
      + 'so it may or may not be restarting. On the machine it runs on, `stratus logs -f` shows which; '
      + 'if it is stuck, stop and start it yourself: `stratus service stop` then `stratus service start` '
      + 'for the installed service, otherwise Ctrl+C where it runs and `stratus serve` again.',
    );
    return 1;
  }
  if (!response.ok) {
    writeLine(streams.stderr, `Error: ${await gatewayErrorMessage(response)}`);
    return 1;
  }
  const status = await response.json() as { inflight?: number; drainTimeoutMs?: number; stop?: boolean };
  const inflight = status.inflight ?? 0;
  const window = Math.round((status.drainTimeoutMs ?? 0) / 1000);
  if (status.stop === true) {
    // A drain that ends in a stop was already under way (`stratus update`
    // asks for one), and a daemon told to stop does not come back: the
    // restart asked for will not happen, so this command did not succeed.
    writeLine(
      streams.stderr,
      `Error: the daemon at ${base} is already draining to stop — ${inflight} turn(s) in flight get up to ${window}s to finish, `
      + 'then it stops and does not come back on its own. Whatever asked for the stop starts it again.',
    );
    return 1;
  }
  writeLine(
    streams.stdout,
    `restart announced to the daemon at ${base} — new turns are refused; ${inflight} turn(s) in flight `
    + `get up to ${window}s to finish, then it comes back.`,
  );
  writeLine(streams.stdout, 'Watch it come back: stratus logs -f');
  return 0;
};
