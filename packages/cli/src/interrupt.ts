import { RunAbortedError } from '@stratusagent/core';

/** The exit status a shell gives a program ended by `signal`: 128 plus its number. */
export const interruptedExitCode = (signal: NodeJS.Signals): number => (signal === 'SIGTERM' ? 143 : 130);

/**
 * Ctrl+C or SIGTERM while a terminal command (`stratus run`, `stratus chat`)
 * has a turn running. The first stops the turn through its signal, as a
 * daemon's stop does: the tools hear it, so a shell command the agent
 * started is killed with its process group. That group is its own, which
 * the terminal's Ctrl+C never reaches, so without this the command ran on
 * after the CLI exited. A second one quits at once, for a turn that won't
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
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  return {
    interrupt,
    release: () => {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
    },
  };
};
