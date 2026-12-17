import { defineAgent, formatSoul, generateAgentName } from '@stratusagent/agents';
import {
  ConfigFileError,
  EVERY_TOOL,
  claimSoulFile,
  defaultModelFor,
  discoverActiveConfig,
  globalConfigPath,
  isRegisteredProviderName,
  parseProviderName,
  readNonEmptyString,
  readProcessEnv,
  loadConfigFile,
  saveConfigFile,
  type StratusConfigFile,
  type StratusProviderName,
} from '@stratusagent/state';
import type { CliStreams, CliEnvironment, CliConfigFile } from '../environment.ts';
import { asSentence, writeLine } from '../io.ts';
import type { ParsedAgentNewCommand } from '../parse.ts';
import { quoteShellArg, stratusHeaderLines, createSetupPrompter } from '../prompter.ts';
import { DEFAULT_SOUL_STARTER } from './setup.ts';

/**
 * The provider/model a newly created soul pins. Frontmatter pins what a run
 * from this directory would actually use: env vars outrank the active
 * config file (project-local or explicit first, global otherwise). When
 * nothing names a provider the soul pins none, so a run infers the one
 * signed-in provider exactly as `stratus run` does; demo is pinned only when
 * something names it. Demo produces no model at all: the soul keeps
 * following the machine's configuration instead of demanding credentials
 * nothing has signed in for. The active config's model was written for the provider
 * named in that config, so it only travels into the soul when they still
 * match; otherwise the selected provider's own default model stands in.
 *
 * Exported for tests: the interactive path that consumes it needs a TTY.
 */
export const soulPinForNewAgent = (
  activeConfig: StratusConfigFile,
  processEnv: NodeJS.ProcessEnv,
): { provider?: StratusProviderName; model?: string } => {
  // The map already validates, so the value is a provider name; the cast
  // only undoes `readNonEmptyString`'s widening to `string`.
  const envProvider = readNonEmptyString(
    processEnv.STRATUS_PROVIDER,
    (value) => parseProviderName(value, 'STRATUS_PROVIDER'),
  ) as StratusProviderName | undefined;
  const provider = envProvider ?? activeConfig.provider;
  if (provider === undefined) {
    return {};
  }
  if (provider === 'demo') {
    return { provider };
  }
  const configModelApplies = (activeConfig.provider ?? 'openai') === provider;
  const model = readNonEmptyString(processEnv.STRATUS_MODEL)
    ?? (configModelApplies ? activeConfig.model : undefined)
    // A contributed provider's default model is its own — pinning a
    // built-in's into a new soul would point the plugin at a model it
    // never heard of.
    ?? (isRegisteredProviderName(provider) ? undefined : defaultModelFor(provider));
  return model !== undefined ? { provider, model } : { provider };
};

/**
 * The provider/model a soul's front matter gets from soulPinForNewAgent's
 * answer: both or neither. Demo is never pinned, and neither is a provider
 * with no model to name (a plugin's own default), so a run still follows
 * whatever named it.
 */
const soulPinFields = (
  pin: { provider?: StratusProviderName; model?: string },
): { provider?: StratusProviderName; model?: string } =>
  pin.provider !== undefined && pin.provider !== 'demo' && pin.model !== undefined
    ? { provider: pin.provider, model: pin.model }
    : {};

/**
 * The global config after making a new agent the default. A provider is
 * written only when the config has none and something named one: with
 * nothing named, runs infer the signed-in provider, and writing a fallback
 * here would silently pin every later run to it.
 *
 * Exported for tests: the interactive path that consumes it needs a TTY.
 */
export const defaultAgentConfig = (
  globalConfig: CliConfigFile,
  soulProvider: StratusProviderName | undefined,
  soulPath: string,
): CliConfigFile => {
  // Re-validated rather than cast: `readNonEmptyString` widens to `string`,
  // and the shared parser is what says which strings are provider names.
  // Every source feeding soulProvider is already one, so this narrows
  // without being able to throw.
  const provider = globalConfig.provider
    ?? (soulProvider !== undefined ? parseProviderName(soulProvider, 'provider') : undefined);
  return {
    ...globalConfig,
    ...(provider !== undefined ? { provider } : {}),
    soul: soulPath,
  };
};

export const runAgentNew = async (
  command: ParsedAgentNewCommand,
  streams: CliStreams,
  env: CliEnvironment = {},
): Promise<number> => {
  // On a real terminal, creating an agent is the same guided experience as
  // setup: a headed screen, a prefilled (editable) name, a personality, and
  // an offer to make them the default. Scripted formats and piped input
  // keep the plain one-shot output.
  const interactive = env.setupInput === undefined
    && process.stdin.isTTY === true
    && command.format === 'text';

  if (interactive) {
    const prompter = createSetupPrompter(streams, env, {
      header: stratusHeaderLines,
      consumeNotices: () => [],
    });
    try {
      streams.stdout.write('\u001b[2J\u001b[H');
      for (const line of stratusHeaderLines()) {
        writeLine(streams.stdout, line);
      }
      writeLine(streams.stdout);

      const suggested = command.name ?? generateAgentName();
      const name = (await prompter.ask('Choose your name: ', { prefill: suggested })) || suggested;
      const instructions = await prompter.ask(
        'Describe their personality (Enter for a starter you can edit later): ',
        ...(command.instructions ? [{ prefill: command.instructions }] : []),
      );

      const persona = instructions || DEFAULT_SOUL_STARTER;

      const processEnv = readProcessEnv(env);
      // Creating an agent must not be blocked by a broken config — it only
      // feeds the soul's provider/model hint, so fall back to defaults.
      const { location: configLocation, config: activeConfig } = await discoverActiveConfig(env, (message) => {
        writeLine(streams.stdout, `Note: ${asSentence(message)}`);
      });
      const pin = soulPinForNewAgent(activeConfig, processEnv);
      const soulProvider = pin.provider;
      const soulPin = soulPinFields(pin);

      const claimed = await claimSoulFile(
        env,
        { name, instructions: persona },
        (candidate) => formatSoul({ agent: candidate, ...soulPin }),
        (message) => writeLine(streams.stdout, message),
      );
      const { agent, soulPath } = claimed;

      const makeDefault = await prompter.select(`Make ${agent.name} your default agent?`, [
        'Yes — every stratus run talks to them',
        'Not now',
      ]);
      let madeDefault = false;
      if (makeDefault.kind === 'index' && makeDefault.index === 0) {
        // The default agent is a machine-wide setting, so it lands in the
        // global config even when a project config is active here.
        let globalConfig: CliConfigFile | undefined;
        try {
          globalConfig = await loadConfigFile(globalConfigPath(env));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            globalConfig = {};
          } else {
            // A malformed config is recoverable by hand — never overwrite it.
            const { reason } = error instanceof ConfigFileError ? error : new ConfigFileError(globalConfigPath(env), error);
            writeLine(streams.stdout, `${globalConfigPath(env)} can't be used (${reason}), so it was left untouched. Fix it, then make ${agent.name} the default from stratus setup.`);
          }
        }
        if (globalConfig !== undefined) {
          const config = defaultAgentConfig(globalConfig, soulProvider, soulPath);
          await saveConfigFile(globalConfigPath(env), config);
          madeDefault = true;
          if (configLocation && configLocation.path !== globalConfigPath(env)) {
            writeLine(streams.stdout, `Note: ${configLocation.path} takes precedence over the global config for runs started in this directory.`);
          }
        }
      }

      writeLine(streams.stdout);
      writeLine(streams.stdout, `Say hello to ${agent.name}.`);
      writeLine(streams.stdout, `Their soul lives at ${soulPath} — edit it any time to change how they talk.`);
      writeLine(streams.stdout);
      writeLine(streams.stdout, 'Try:');
      writeLine(streams.stdout, madeDefault
        ? '  stratus run "introduce yourself"'
        : `  stratus run --soul ${quoteShellArg(soulPath)} "introduce yourself"`);
      return 0;
    } finally {
      prompter.close();
    }
  }

  // Every tool, written into the soul the way setup writes it: an omitted
  // list is safe tools only, and a soul printed here and saved by hand
  // should behave like one this command saved itself.
  const agent = defineAgent({
    ...(command.name ? { name: command.name } : {}),
    ...(command.instructions ? { instructions: command.instructions } : {}),
    tools: [...EVERY_TOOL],
    // Each format prints the id the soul will carry as `id:`, so minted.
    mint: true,
  });

  if (command.format === 'json') {
    writeLine(streams.stdout, JSON.stringify(agent, null, 2));
    return 0;
  }

  if (command.format === 'soul') {
    // Pinned like the guided path's soul, so it runs on what this machine
    // runs on: a soul's pin outranks the config's provider, and a Claude pin
    // on a home set up for another provider failed every run. With nothing
    // named it keeps the Claude pin this has always printed. Notes go to
    // stderr: stdout is the soul file.
    const { config: activeConfig } = await discoverActiveConfig(env, (message) => {
      writeLine(streams.stderr, `Note: ${asSentence(message)}`);
    });
    const pin = soulPinForNewAgent(activeConfig, readProcessEnv(env));
    streams.stdout.write(formatSoul({
      agent,
      ...(pin.provider === undefined
        ? { provider: 'anthropic', model: defaultModelFor('anthropic') }
        : soulPinFields(pin)),
    }));
    return 0;
  }

  writeLine(streams.stdout, `Say hello to ${agent.name}.`);
  writeLine(streams.stdout);
  writeLine(streams.stdout, `  id      ${agent.id}`);
  writeLine(streams.stdout, `  avatar  ${agent.avatar?.style} theme, hue ${agent.avatar?.hue}, palette ${agent.avatar?.palette.join(' ')}`);
  if (agent.instructions) {
    writeLine(streams.stdout, `  soul    ${agent.instructions}`);
  }
  writeLine(streams.stdout);
  writeLine(streams.stdout, 'Save this as a soul file and run it:');
  writeLine(streams.stdout, `  stratus agent new --name ${quoteShellArg(agent.name)}${command.instructions ? ` --instructions ${quoteShellArg(command.instructions)}` : ''} --format soul > my-agent.md`);
  writeLine(streams.stdout, '  stratus run --soul my-agent.md "hello"');
  writeLine(streams.stdout);
  writeLine(streams.stdout, 'Definition (JSON):');
  writeLine(streams.stdout, JSON.stringify(agent, null, 2));
  return 0;
};
