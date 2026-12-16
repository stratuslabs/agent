import { constants } from 'node:os';

import { RunAbortedError } from '@stratusagent/core';

/**
 * The signals that ask a stratus process to stop, the one list every stop
 * handler installs: Ctrl+C (SIGINT, also what Fly sends on a machine
 * restart), a service manager's stop (SIGTERM), and a hangup (SIGHUP), which
 * a terminal sends when its window closes and SSH when its session drops.
 * Left to its default action a hangup ends the process on the spot: no
 * turn is stopped, no daemon drains, and a shell command the agent started,
 * in a session of its own that the hangup never reaches, runs on.
 */
export const STOP_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/** The exit status a shell gives a program ended by `signal`: 128 plus its number. */
export const interruptedExitCode = (signal: NodeJS.Signals): number => 128 + (constants.signals[signal] ?? constants.signals.SIGINT);

/**
 * Ctrl+C, SIGTERM or a hangup while a terminal command (`stratus run`,
 * `stratus chat`) has a turn running. The first stops the turn through its
 * signal, as a daemon's stop does: the tools hear it, so a shell command the
 * agent started is killed with its process group. That group is its own,
 * which the terminal's Ctrl+C never reaches, so without this the command ran
 * on after the CLI exited. A second one quits at once, for a turn that won't
 * stop. `onStop` is told which signal came, once. `interrupt` is the same
 * for a Ctrl+C that arrives some other way (a terminal readline takes it
 * as a key). Call `release` when the turn is over.
 */
export const stopTurnOnInterrupt = (
  controller: AbortController,
  onStop: (signal: NodeJS.Signals) => void,
): { interrupt: (signal: NodeJS.Signals) => void; release: () => void } => {
  const interrupt = (signal: NodeJS.Signals): void => {
    if (controller.signal.aborted) {
      process.exit(interruptedExitCode(signal));
    }
    onStop(signal);
    controller.abort(new RunAbortedError('Stopped from the terminal'));
  };
  for (const signal of STOP_SIGNALS) {
    process.on(signal, interrupt);
  }
  return {
    interrupt,
    release: () => {
      for (const signal of STOP_SIGNALS) {
        process.off(signal, interrupt);
      }
    },
  };
};
