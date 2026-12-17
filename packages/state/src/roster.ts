import { randomUUID } from 'node:crypto';
import { mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { type AgentDefinition, type AvatarTheme, wholeCharactersUpTo } from '@stratusagent/core';
import { agentIdWithSuffix, defineAgent, type ParsedSoul, type SoulFront } from '@stratusagent/agents';
import { assertDerivedStatePath } from '@stratusagent/permissions';
import { createHomeMemoryStore } from './home-memory.ts';
import { ConfigFileError } from './config-file.ts';
import { discoverActiveConfig } from './config-location.ts';
import {
  type StateEnvironment,
  readProcessEnv,
  readWorkingDirectory,
  readNonEmptyString,
} from './environment.ts';
import { writeNewSoulFile } from './agents-home.ts';
import { agentsDirPath, foldedAgentId, stratusHomePath } from './paths.ts';
import {
  isRegisteredProviderName,
  defaultModelFor,
  type CredentialProviderName,
  parseProviderName,
} from './provider-names.ts';
import { type SoulPinContext, applySoulPins } from './served.ts';
import { signedInProviders } from './runtime.ts';
import { EVERY_TOOL, resolveConfiguredSoul, loadRosterSouls, loadSoulFile, soulSkipReason } from './souls.ts';

// ---------------------------------------------------------------------------
// Creating a soul under an id nothing else holds
// ---------------------------------------------------------------------------

/**
 * The ids a newly created soul must not claim: every id the served roster
 * holds, which is three things and not one directory.
 *
 * - **What the roster files declare.** A filename is not an id: a soul at
 *   `renamed.md` may declare `id: ava`, so `ava.md` being free proves
 *   nothing — and since a duplicate refuses the whole roster, writing one
 *   would hand back an agent whose daemon cannot start.
 * - **The configured default soul**, which the daemon registers whether or
 *   not its file lives in the agents directory. It wins a same-id contest
 *   with a roster file — `defaultAgentId` replaces the source when the
 *   path differs — so a new agent sharing its id is not refused, it is
 *   shadowed: created, then undispatchable by id or from Slack, with
 *   nothing saying so.
 *
 * The two readable sources fail **independently**, and what they return is
 * what they know rather than all-or-nothing. A configured soul that is
 * missing or mid-edit does not stop the daemon serving the roster, so it
 * must not discard the roster's claims either: collapsing both to unknown
 * would let a caller write the very duplicate that refuses the roster it
 * could have read. `unread` names what could not be answered, so the
 * caller can say which check did not run instead of implying none did.
 * A config that can't be used comes back as `unusableConfig` instead: the
 * soul is found through it, so no soul was read or failed, and a note
 * blaming the soul would send someone to fix the wrong file.
 */
/**
 * A config that is not there at all, which is not a config that could not
 * be read — the distinction `ConfigFileError.code` exists for.
 *
 * Callers here pin the global config deliberately, and pinning is what
 * turns "no file" into a rejection: an unpinned resolve skips a candidate
 * that is not there, while a pinned one reports the file it was told to
 * use. On a machine where `stratus setup` has not run yet there is no
 * `~/.stratus/config.json`, and the id check has nothing it could miss —
 * so saying it was skipped named a hazard that does not exist, on the one
 * path every new install takes. A config that exists and will not read is
 * still reported: there the ids really are unchecked.
 */
const isAbsentConfig = (reason: unknown): boolean =>
  reason instanceof ConfigFileError && reason.code === 'ENOENT';

/**
 * `holds` rather than a set to test with `has`, and the rename is the
 * point: an id is claimed against what a *filesystem* would call the same
 * name, not against the exact string. `renamed.md` declaring the legacy id
 * `AVA` is what `agent new Ava` has to lose to — otherwise the write
 * succeeds, the command reports a new agent, and the next roster load
 * refuses every soul on every platform, leaving a daemon that will not
 * start. Every caller here is asking "is this id available", so none of
 * them wants the literal set.
 */
export const declaredAgentIds = async (
  env: StateEnvironment,
  configPath?: string,
): Promise<{ holds: (agentId: string) => boolean; unread: string[]; unusableConfig?: ConfigFileError }> => {
  const [roster, configured] = await Promise.allSettled([
    loadRosterSouls(env, () => {}),
    // The soul a run started here would resolve, by the same precedence the
    // daemon uses — never a second reading of it. Pinned when the caller has
    // a pinned config: a daemon on `--config custom.json` may name a default
    // soul the working directory's config does not, and an id claimed without
    // seeing it is claimed against the wrong set. The write then succeeds and
    // the roster reload hands that id to the configured soul instead, so the
    // agent just created is reported 201 and never served.
    resolveConfiguredSoul(configPath ? { configPath } : {}, env),
  ]);

  const ids = new Set<string>();
  const unread: string[] = [];
  let unusableConfig: ConfigFileError | undefined;
  if (roster.status === 'fulfilled') {
    for (const entry of roster.value) {
      ids.add(foldedAgentId(entry.soul.agent.id));
    }
  } else {
    unread.push('the roster');
  }
  if (configured.status === 'fulfilled') {
    if (configured.value) {
      ids.add(foldedAgentId(configured.value.soul.agent.id));
    }
  } else if (configured.reason instanceof ConfigFileError) {
    if (!isAbsentConfig(configured.reason)) {
      unusableConfig = configured.reason;
    }
  } else {
    unread.push('the configured default soul');
  }
  return {
    holds: (agentId) => ids.has(foldedAgentId(agentId)),
    unread,
    ...(unusableConfig ? { unusableConfig } : {}),
  };
};

/**
 * Write a new soul under an id nothing else holds, and return the agent
 * that got written.
 *
 * The name stays theirs, but the id — the soul filename, the memory key,
 * the credential scope — must be unique: the suggestion pool is small, so
 * a repeat name would otherwise share an earlier agent's memory. Two
 * claims have to fail here, and only one of them is a filename:
 *
 * - An id another soul declares, whatever that soul is called on disk, and
 *   whatever case or Unicode form it is written in — `declaredAgentIds`
 *   answers the folded question, because that is the one the filesystem
 *   and the roster both ask. Since a duplicate refuses the whole roster,
 *   writing one would leave a daemon that will not start — created by the
 *   command meant to help.
 * - The path itself, via `wx`, which makes the claim atomic against a
 *   concurrent writer that the roster read above cannot see.
 *
 * On either, the id takes a fresh suffix and we try again — through the
 * shared bound, since appending a suffix to a maxed-out base would build
 * an id the validator refuses, turning a collision into a crash.
 */
export const claimSoulFile = async (
  env: StateEnvironment,
  input: { name?: string; instructions: string },
  render: (agent: AgentDefinition) => string,
  note: (message: string) => void,
  configPath?: string,
): Promise<{ agent: AgentDefinition; soulPath: string }> => {
  const { holds: taken, unread, unusableConfig } = await declaredAgentIds(env, configPath);
  if (unread.length > 0) {
    note(`Note: could not read ${unread.join(' or ')}, so this id was not checked against the ids it declares.`);
  }
  if (unusableConfig) {
    // No reason here: `agent new` has just printed it on its own config
    // line, and a reader of the API's notes can ask `stratus doctor`.
    note(`Note: ${unusableConfig.configPath} can't be used, so this id was not checked against the default soul it names.`);
  }
  // Never through a linked `agents/` — the rule `assertDerivedStatePath`
  // owns. Every agent's state lives under it, so the stores refuse the
  // link; a soul written through it first would be the one write that
  // got past them.
  await assertDerivedStatePath(stratusHomePath(env), agentsDirPath(env), 'directory');
  await mkdir(agentsDirPath(env), { recursive: true });
  // Every tool, said in the soul rather than left to a missing key: an
  // omitted `tools:` list is safe tools only, and a new agent made through
  // setup, `agent new` or the API should work the way one always has, in
  // a line its operator can see and narrow.
  let agent = defineAgent({
    ...(input.name ? { name: input.name } : {}),
    instructions: input.instructions,
    tools: [...EVERY_TOOL],
    // Written into the soul below, so minted: `Zoë` is `zoe`, not `zo`.
    mint: true,
  });
  const baseId = agent.id;
  for (;;) {
    const soulPath = path.join(agentsDirPath(env), `${agent.id}.md`);
    if (!taken(agent.id)) {
      try {
        // Into the agent's visible folder, linked from `soulPath`; exclusive
        // at both ends, so a taken name still fails with EEXIST below.
        await writeNewSoulFile(env, `${agent.id}.md`, agent.id, render(agent));
        return { agent, soulPath };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw error;
        }
      }
    }
    agent = defineAgent({
      id: agentIdWithSuffix(baseId, randomUUID().slice(0, 4)),
      // The first definition's name: the chosen one as written (trimmed),
      // or the one generated for it.
      name: agent.name,
      instructions: input.instructions,
      tools: [...EVERY_TOOL],
    });
  }
};

// ---------------------------------------------------------------------------
// The roster as data
// ---------------------------------------------------------------------------

/** The first non-empty line of a persona, trimmed to fit one terminal row. */
export const personaSnippet = (instructions: string | undefined): string | undefined => {
  const firstLine = instructions?.split('\n').map((line) => line.trim()).find((line) => line.length > 0);
  if (!firstLine) {
    return undefined;
  }
  return firstLine.length > 78 ? `${wholeCharactersUpTo(firstLine, 77)}…` : firstLine;
};

/** One agent as `stratus agents` and `GET /api/v1/agents` both describe it. */
export interface AgentSummary {
  id: string;
  name: string;
  /** The agent an agentId-less run or dispatch answers as. */
  default: boolean;
  /**
   * Always false. No agent is defined in code any more, so every agent
   * has a soul file; kept so readers built against it still get a boolean.
   */
  builtIn: boolean;
  soulPath?: string;
  /** The soul's own frontmatter pin, verbatim. Absent when it pins nothing. */
  provider?: string;
  model?: string;
  /** What a run as this agent resolves to right now. */
  runsOn: { provider: string; model?: string };
  /**
   * The soul's `front:` block: the tools and effort, when it names them,
   * its conversation turns run with, and `model`, the one they run on, which is
   * always the agent's own (`runsOn.model`, absent when that is). An older
   * block's own model is ignored, so it is never what this says. Absent
   * when the soul has no block. Set by editing the soul.
   */
  front?: SoulFront & { model?: string };
  memories: number;
  persona?: string;
  /**
   * The deterministic palette the kernel computed for this agent. Carried
   * structurally rather than as prose so every surface — a terminal line, a
   * web avatar, a macOS view — renders it its own way from one source.
   */
  avatar?: AvatarTheme;
}

/**
 * The whole roster, resolved: who the agents are, where their souls live,
 * what each would run on right now, and what each remembers.
 *
 * Reads the agents directory directly rather than through `loadRosterSouls`,
 * and the difference is deliberate: listing must survive a roster the daemon
 * would refuse. A duplicate id or an unparseable file degrades to a warning
 * and one missing row, because a person running this is usually running it
 * *because* something is wrong.
 */
export const listAgentSummaries = async (
  env: StateEnvironment,
  warn: (message: string) => void = () => {},
  /** The config the caller is pinned to; see `discoverActiveConfig`. */
  configPath?: string,
): Promise<AgentSummary[]> => {
  const memory = createHomeMemoryStore(env);
  const processEnv = readProcessEnv(env);
  // Listing must never be blocked by a broken config — it only feeds the
  // default marker and the "runs on" lines.
  const { config: activeConfig, location: activeConfigLocation } = await discoverActiveConfig(env, warn, configPath);
  // What a run picks when nothing names a provider: the only stored
  // sign-in, or none at all (that run is refused). A broken credentials
  // file is reported elsewhere; the listing still answers.
  const signedIn = await signedInProviders(env).catch(() => []);
  const unchosenProvider = signedIn.length === 1 ? signedIn[0]! : 'none';

  const pinContext: SoulPinContext = {
    ...(activeConfig.provider !== undefined ? { configProvider: activeConfig.provider } : {}),
    // Whether a file was actually found, not whether one was asked for: a
    // config with no provider key predates the anthropic option and names
    // openai as the default, while no config at all names nothing — and the
    // difference decides whether a soul's pin demotes anything.
    configPresent: activeConfigLocation !== undefined,
  };

  /**
   * What a run as this soul would actually use right now.
   *
   * The soul's pins are normalized through `applySoulPins` first — the same
   * call dispatch makes — rather than by ranking the environment above them
   * here. That ordering was wrong in exactly the case the pins exist for: a
   * daemon started with `STRATUS_PROVIDER=openai` serving a soul pinned to
   * anthropic dispatches anthropic, because the pin demotes the daemon-wide
   * default, while a listing that read the raw environment reported openai.
   * Two surfaces disagreeing about which provider is being billed.
   *
   * What is left afterwards still follows `resolveRuntimeConfig`'s precedence
   * — env, soul, config, the only stored sign-in — because a listing must answer even when no
   * credential resolves, which is precisely when someone is looking at it.
   */
  const runsOnFor = (soul?: ParsedSoul): { provider: string; model?: string } => {
    const normalized = soul
      ? applySoulPins(soul, {}, env, pinContext).env
      : env;
    const soulEnv = readProcessEnv(normalized);
    const envProvider = readNonEmptyString(soulEnv.STRATUS_PROVIDER, (value) => parseProviderName(value, 'STRATUS_PROVIDER'));
    const envModel = readNonEmptyString(soulEnv.STRATUS_MODEL);

    // Resolved form, so a soul's `ollama` equals the `plugin:ollama` the
    // config and environment were read into.
    const soulProvider = readNonEmptyString(soul?.provider, (value) => parseProviderName(value, 'soul file'));
    const soulModel = soul?.model;
    const provider = envProvider ?? soulProvider ?? activeConfig.provider ?? unchosenProvider;
    if (provider === 'demo' || provider === 'none') {
      return { provider };
    }
    const soulModelApplies = soulProvider === undefined || soulProvider === provider;
    const configModelApplies = (activeConfig.provider ?? 'openai') === provider;
    const model = envModel
      ?? (soulModelApplies ? soulModel : undefined)
      ?? (configModelApplies ? activeConfig.model : undefined)
      // A contributed provider's default model is its own; nothing here
      // knows it, and reporting a built-in's default would be a guess.
      // Demo and none returned above; parsing allows only built-in names.
      ?? (isRegisteredProviderName(provider) ? undefined : defaultModelFor(provider as CredentialProviderName));
    return model !== undefined ? { provider, model } : { provider };
  };

  // The config's soul under the same trust rule `resolveSoulPath` applies:
  // a project-local file's default is not the default a run would use.
  const defaultSoulPath = readNonEmptyString(processEnv.STRATUS_SOUL)
    ?? (activeConfigLocation?.trusted === false ? undefined : activeConfig.soul);
  const resolvedDefaultSoul = defaultSoulPath
    ? path.resolve(readWorkingDirectory(env), defaultSoulPath)
    : undefined;

  const summaries: AgentSummary[] = [];

  const addSoul = async (soulPath: string): Promise<void> => {
    let parsed: ParsedSoul;
    try {
      // The same read the daemon makes, so a soul that won't load is worded
      // here as it is in doctor and the startup log.
      parsed = await loadSoulFile(soulPath);
    } catch (error) {
      warn(`skipping ${soulPath}: ${soulSkipReason(error)}`);
      return;
    }
    const { agent } = parsed;
    const persona = personaSnippet(agent.instructions);
    const runsOn = runsOnFor(parsed);
    summaries.push({
      id: agent.id,
      name: agent.name,
      default: soulPath === resolvedDefaultSoul,
      builtIn: false,
      soulPath,
      ...(parsed.provider ? { provider: parsed.provider } : {}),
      ...(parsed.model ? { model: parsed.model } : {}),
      runsOn,
      ...(parsed.front ? { front: { ...(runsOn.model !== undefined ? { model: runsOn.model } : {}), ...parsed.front } } : {}),
      memories: (await memory.list(agent.id)).entries.length,
      ...(persona ? { persona } : {}),
      ...(agent.avatar ? { avatar: agent.avatar } : {}),
    });
  };

  let rosterFiles: string[] = [];
  try {
    rosterFiles = (await readdir(agentsDirPath(env)))
      .filter((file) => file.endsWith('.md'))
      .sort()
      .map((file) => path.join(agentsDirPath(env), file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  for (const soulPath of rosterFiles) {
    await addSoul(soulPath);
  }
  // A default soul can live outside ~/.stratus/agents (a project soul, a
  // hand-written file) — the roster would be lying without it.
  if (resolvedDefaultSoul && !rosterFiles.includes(resolvedDefaultSoul)) {
    await addSoul(resolvedDefaultSoul);
  }

  summaries.sort((a, b) => {
    if (a.default !== b.default) {
      return a.default ? -1 : 1;
    }
    return a.name.localeCompare(b.name);
  });

  return summaries;
};
