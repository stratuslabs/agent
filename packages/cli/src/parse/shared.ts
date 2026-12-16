/*
 * What every command family's parser shares: the provider and approval
 * names, the help result any of them returns for --help, and reading an
 * option's value.
 */
import type { StratusProviderName } from '@stratusagent/state';

import type { CliEnvironment } from '../environment.ts';

export type CliProviderName = StratusProviderName;

export type CliApprovalMode = 'always' | 'open' | 'ask' | 'gated' | 'never';

export interface ParsedHelpCommand {
  command: 'help';
}

export const readPromptFromEnvironment = (env: CliEnvironment): string => (env.stdin ?? '').trim();

export const readOptionValue = (tokens: string[], index: number, flag: string): string => {
  const value = tokens[index + 1];
  if (!value) {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
};

/**
 * The agent an `--agent` names: the next word, unless that word starts
 * with a dash. Then it is the next option and the id was left out, and
 * taking it as the id did harm quietly: `credential set foo.key --agent
 * --shared` stored the secret for an agent called "--shared" and said so as
 * a success, and `logs --agent --follow` filtered for an agent called
 * "--follow" and did not follow. No id Stratus mints starts with a dash
 * (`AGENT_ID_PATTERN`). A hand-written soul `id:` still may, and is the
 * price: such an agent can't be named after --agent.
 */
export const readAgentOption = (tokens: string[], index: number): string => {
  const value = readOptionValue(tokens, index, '--agent');
  if (value.startsWith('-')) {
    throw new Error(`Missing value for --agent: ${value} is an option, not an agent id. Put the agent's id right after --agent.`);
  }
  return value;
};

/**
 * An option's number, written as plain digits: a whole number within the
 * range given, or for an option in `seconds` (0 or more) a fraction too,
 * `2.5` or `.5`. `Number()` alone reads a lone space as 0, `0x10` as 16 and
 * `1e2` as 100, and each option used to decide for itself which of those it
 * let through and whether `2.7` was 2 or a mistake. Digits enough to
 * overflow a double are Infinity, and refused like any other non-number.
 */
export const readNumberOption = (
  tokens: string[],
  index: number,
  flag: string,
  rule: 'seconds' | { min: number; max?: number },
): number => {
  const value = readOptionValue(tokens, index, flag);
  const amount = Number(value);
  if (rule === 'seconds') {
    if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value) || !Number.isFinite(amount)) {
      throw new Error(`Invalid value for ${flag}: ${value}. Use a number of seconds, 0 or more.`);
    }
    return amount;
  }
  const { min, max } = rule;
  if (!/^\d+$/.test(value) || !Number.isFinite(amount) || amount < min || (max !== undefined && amount > max)) {
    const wanted = max !== undefined ? `from ${min} to ${max}` : `of ${min} or more`;
    throw new Error(`Invalid value for ${flag}: ${value}. Use a whole number ${wanted}.`);
  }
  return amount;
};

export const readFormatValue = <T extends string>(tokens: string[], index: number, allowed: readonly T[]): T => {
  const value = readOptionValue(tokens, index, '--format');
  const format = allowed.find((candidate) => candidate === value);
  if (format === undefined) {
    const choices = `${allowed.slice(0, -1).join(', ')} or ${allowed.at(-1)}`;
    throw new Error(`Unsupported --format: ${value}. Use ${choices}.`);
  }
  return format;
};

/**
 * What follows a plural listing (`stratus agents`, `stratus channels`, …)
 * once one leading `list` is dropped: the plural is already the listing,
 * and `stratus agents list` is the singular's `agent list` typed with an s.
 */
export const pluralListRest = (rest: string[]): string[] => (rest[0] === 'list' ? rest.slice(1) : rest);

/**
 * The error for a token none of a command's rules took. An option is a
 * word with dashes, so a bare word (an agent id typed after `stratus logs`)
 * is an argument the command doesn't take, not an option it doesn't know.
 */
export const unexpectedToken = (token: string): Error => new Error(
  token.startsWith('-') ? `Unknown option: ${token}` : `Unexpected argument: ${token}`,
);
