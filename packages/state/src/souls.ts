import { randomUUID } from 'node:crypto';
import { chmod, chown, readdir, readFile, readlink, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { formatSoul, parseSoul, type ParsedSoul } from '@stratusagent/agents';
import { loadConfigFile } from './config-file.ts';
import { resolveConfigLocation } from './config-location.ts';
import type { StratusConfigFile, RuntimeSelection } from './config.ts';
import {
  type StateEnvironment,
  readProcessEnv,
  readWorkingDirectory,
  readNonEmptyString,
} from './environment.ts';
import { agentsDirPath, foldedAgentId } from './paths.ts';
import { syncDirectory, writeFileSynced } from './durable-write.ts';

/**
 * The id of the agent that used to live in code and answer every run with
 * no soul. No agent is defined in code any more; this stays for what reads
 * that agent's history: the upgrade that writes it a soul
 * (`migrations/stratus-soul.ts`), the legacy memory ids that read as it
 * (`withLegacyDefaultMemories`), and the per-agent layout moves, which ran
 * while it was still built in.
 */
export const LEGACY_DEFAULT_AGENT_ID = 'stratus';

/**
 * The persona a first agent gets from setup, with its name in it, and the
 * one the upgrade migration writes for the old built-in agent. It is saved
 * into the soul file when written, so an existing home keeps the text it
 * was set up with. It says who the agent is and nothing about how to write:
 * the shared reply rules cover that, and a second copy here only competed
 * with them. A Stratus agent is a Stratus agent, never "the model",
 * whichever provider serves it.
 */
export const stratusPersona = (name: string): string =>
  `You are ${name}, a personal agent on the Stratus Agent platform. `
  + `When asked who or what you are, you are ${name}, a Stratus agent, whichever model is serving the conversation.`;

/**
 * The `tools:` list that grants every registered tool. An omitted list is
 * only the tools registered as safe on a home this build set up (see
 * `unlistedToolsFor`), so a soul that should have everything says this,
 * and new souls are written with it.
 */
export const EVERY_TOOL: readonly string[] = ['*'];

// A soul travels with the run: an explicit soul path outranks STRATUS_SOUL,
// which outranks the config file's "soul" key.
//
// **An untrusted config does not get to name the soul.** The soul is what
// the model is told it is and what it may do, and an auto-discovered
// `stratus.config.json` ships in any repository somebody clones — a
// `soul: ./AGENT.md` in a cloned repo is not a persona setting, it is a
// system prompt written by whoever pushed the repo, taking effect on
// `stratus run` in that directory. `--soul` and `STRATUS_SOUL` still name
// one, because the flag and the environment are the operator's own.
export const resolveSoulPath = (
  selection: RuntimeSelection,
  env: StateEnvironment,
  fileConfig: StratusConfigFile,
  configTrusted?: boolean,
): string | undefined => {
  const processEnv = readProcessEnv(env);
  const soulPath = selection.soul
    ?? readNonEmptyString(processEnv.STRATUS_SOUL)
    ?? (configTrusted === false ? undefined : fileConfig.soul);

  if (!soulPath) {
    return undefined;
  }

  return path.resolve(readWorkingDirectory(env), String(soulPath));
};

export const resolveSoul = async (
  selection: RuntimeSelection,
  env: StateEnvironment,
  fileConfig: StratusConfigFile,
  configTrusted?: boolean,
): Promise<ParsedSoul | undefined> => {
  const resolvedPath = resolveSoulPath(selection, env, fileConfig, configTrusted);
  if (!resolvedPath) {
    return undefined;
  }
  return loadSoulFile(resolvedPath);
};

/**
 * Resolves and loads just the soul a selection points at (explicit path,
 * env var, or the config file's default) WITHOUT resolving providers or
 * credentials — for callers that need the agent's identity even when full
 * runtime resolution would fail validation (e.g. a daemon default
 * provider whose credentials are absent while the soul pins another).
 */
export const resolveConfiguredSoul = async (
  selection: RuntimeSelection,
  env: StateEnvironment = {},
): Promise<{ soul: ParsedSoul; path: string } | undefined> => {
  // A preset snapshot is read the way resolveRuntimeConfig reads it, so a
  // caller holding one resolves the identity from the same read as the
  // runtime instead of discovering again.
  const preset = selection.presetConfig;
  const configLocation = preset !== undefined ? undefined : await resolveConfigLocation(selection, env);
  const fileConfig = preset?.config ?? (configLocation ? await loadConfigFile(configLocation.path) : {});
  const soulPath = resolveSoulPath(selection, env, fileConfig, preset !== undefined ? preset.trusted : configLocation?.trusted);
  if (!soulPath) {
    return undefined;
  }
  return { soul: await loadSoulFile(soulPath), path: soulPath };
};

/**
 * A soul file that would not load. The message names the file, for a caller
 * that shows it on its own; `reason` leaves the path out, for one that names
 * the file already (the roster's skip warning), so it isn't said twice.
 */
class SoulFileError extends Error {
  readonly reason: string;

  constructor(message: string, reason: string) {
    super(message);
    this.reason = reason;
  }
}

/**
 * Why a soul file was skipped, for a warning that names the file already:
 * a `loadSoulFile` failure's reason without its path, any other error as is.
 */
export const soulSkipReason = (error: unknown): string => (error instanceof SoulFileError
  ? error.reason
  : error instanceof Error ? error.message : String(error));

/** Reads and parses one soul file, with identity seeded by its path. */
export const loadSoulFile = async (resolvedPath: string): Promise<ParsedSoul> => {
  let raw: string;
  try {
    raw = await readFile(resolvedPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      // A link whose target is gone reads as a missing file; say it is one,
      // and where it points, since that is what has to be put back.
      const target = await readlink(resolvedPath).catch(() => undefined);
      if (target === undefined) {
        throw new SoulFileError(`Soul file not found: ${resolvedPath}`, 'file not found');
      }
      const missing = `a link to ${path.resolve(path.dirname(resolvedPath), target)}, which does not exist`;
      throw new SoulFileError(`Soul file not found: ${resolvedPath} is ${missing}`, `it is ${missing}`);
    }
    throw error;
  }

  try {
    // Seeding with the resolved path keeps an unnamed soul's generated
    // identity (name, id, avatar) stable across runs — persisted memory is
    // keyed by that id, so it must not change between invocations.
    return parseSoul(raw, { seed: resolvedPath });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new SoulFileError(`Could not parse soul file ${resolvedPath}: ${reason}`, reason);
  }
};

/**
 * Replaces an existing soul file's contents with `contents`: written to a
 * flushed sibling, renamed over the file, then the directory flushed. Never
 * truncated and refilled in place, so a dispatch re-reading the soul sees
 * the old soul or the new one and never part of either, and a write that
 * fails partway (a full disk) or a crash leaves the old soul whole.
 *
 * The soul keeps what a rename would otherwise reset: its link (the rename
 * lands on the file a symlink points at), its permission bits, umask or
 * not, and its owner and group. A soul this user can't hand back to its
 * owner or group (another user's, or one in a group this user isn't in) is
 * written in place, as it always was, rather than taken over.
 *
 * It does not lock: a read-modify-write in the daemon runs it under
 * {@link withSoulFileLock}.
 */
export const replaceSoulFile = async (soulPath: string, contents: string): Promise<void> => {
  const target = await realpath(soulPath);
  const { mode, uid, gid } = await stat(target);
  const self = process.getuid?.();
  if (self !== undefined && self !== 0 && self !== uid) {
    await writeFile(target, contents);
    return;
  }
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFileSynced(temporary, contents, { mode: mode & 0o777 });
    // A new file takes this user's group or its directory's, which can
    // differ from the soul's (one shared through a group): hand it back.
    const created = await stat(temporary);
    if (created.uid !== uid || created.gid !== gid) {
      try {
        await chown(temporary, uid, gid);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EPERM') {
          throw error;
        }
        await rm(temporary, { force: true });
        await writeFile(target, contents);
        return;
      }
    }
    // The mode above passes through the umask, which would take a shared
    // soul's group bits away: set it back too.
    await chmod(temporary, mode & 0o777);
    await rename(temporary, target);
    await syncDirectory(path.dirname(target));
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
};

/**
 * Add a credential name to a soul's `credentials:` list, reporting whether
 * the file changed.
 *
 * The step that makes an approver's answer to `credential.request` usable:
 * storing a key grants no agent anything, so a form that only stored it
 * would leave the agent holding a key it may not resolve until somebody
 * edited the file by hand. It grants the one agent whose soul this is,
 * never another, whatever scope the key was stored under — and refuses when
 * the file no longer declares `agentId`, because a soul reassigned while a
 * request was pending would otherwise hand the key to whoever it names now.
 *
 * Rendered through `formatSoul`, which canonicalizes the file the way every
 * field edit does, and parsed back before it is written: a soul that
 * survives the write but not the next read is an agent that vanishes on
 * restart. Written to a sibling and renamed over the real file, so a
 * dispatch re-reading the soul never sees it half-written and a crash
 * leaves the old one; a symlinked soul keeps its link, since the rename
 * lands on the file the link points at.
 *
 * Serialized with every other soul write in the process
 * (`withSoulFileLock`): two requests answered at once for one agent, or a
 * grant beside a dashboard edit, would otherwise both read the same file,
 * and the second write would drop the first while both reported success.
 */
let soulWrites: Promise<unknown> = Promise.resolve();
/**
 * Serializes every read-modify-write of a soul within the process: the
 * control API's field edits and `grantSoulCredential` both go through it.
 * One chain for all of them, because a grant and a dashboard edit racing
 * on one file would each derive from the same old version, and the second
 * write would drop the first while both reported success.
 */
export const withSoulFileLock = async <T>(work: () => Promise<T>): Promise<T> => {
  const next = soulWrites.then(work, work);
  soulWrites = next.catch(() => undefined);
  return next;
};

export const grantSoulCredential = async (
  soulPath: string,
  name: string,
  agentId: string,
  options: {
    /**
     * Runs under the soul lock, before the file is read; throwing refuses
     * the grant with that error. For a caller whose own state decides
     * whether this file is still the right one (the gateway's served path),
     * checked where nothing that also takes the lock can change it.
     */
    check?: () => void;
  } = {},
): Promise<boolean> => {
  const grant = async (): Promise<boolean> => {
    options.check?.();
    // Identity is read at the configured path, which seeds a generated id,
    // and the bytes land on the file behind it.
    const soul = await loadSoulFile(soulPath);
    if (soul.agent.id !== agentId) {
      throw new Error(`${soulPath} now declares agent ${soul.agent.id}, not ${agentId}, so nothing was granted.`);
    }
    const granted = soul.agent.credentials ?? [];
    if (granted.includes(name)) {
      return false;
    }
    const next: ParsedSoul = { ...soul, agent: { ...soul.agent, credentials: [...granted, name] } };
    const rendered = formatSoul(next);
    parseSoul(rendered, { seed: soulPath });
    await replaceSoulFile(soulPath, rendered);
    return true;
  };
  return withSoulFileLock(grant);
};

export interface RosterEntry {
  soul: ParsedSoul;
  /** Absolute path of the soul file this entry came from. */
  path: string;
}

/**
 * Two soul files claiming the same agent id — or claiming two ids that a
 * filesystem would make the same.
 *
 * Typed so diagnostic callers can report it as a finding rather than
 * surfacing a stack trace, while the daemon lets it stop a start.
 */
export class DuplicateAgentIdError extends Error {
  readonly agentId: string;
  readonly paths: [string, string];
  /**
   * The id the second file declared: the same string as {@link agentId} for
   * an exact duplicate, the other spelling when the two collide by case.
   */
  readonly conflictingId: string;

  constructor(agentId: string, paths: [string, string], conflictingId: string = agentId) {
    super(
      agentId === conflictingId
        ? `Two soul files declare the agent id ${agentId}: ${paths[0]} and ${paths[1]}. `
          + 'Ids key sessions, memory, and credentials, so one of them has to change.'
        : `The agent ids ${agentId} and ${conflictingId} differ only in case: ${paths[0]} and ${paths[1]}. `
          + 'An id names a directory under ~/.stratus/agents, and macOS and Windows fold those two names onto '
          + 'one — the agents would share their sessions, their memories, and the grant file that says what '
          + 'may run unattended. One of them has to change.',
    );
    this.name = 'DuplicateAgentIdError';
    this.agentId = agentId;
    this.paths = paths;
    this.conflictingId = conflictingId;
  }
}

/**
 * Loads the soul roster from ~/.stratus/agents. Unreadable files degrade
 * to a warning: one broken soul must never take the rest of the team down.
 *
 * A duplicate id does NOT degrade, and the difference is the point.
 * Skipping an unreadable file loses one agent, and which one is obvious.
 * Picking a winner between two files claiming one id makes an agent
 * silently inherit another's sessions, memory, and credentials, with the
 * winner decided by filename sort order — there is no degraded behaviour
 * that is right, so this refuses instead of guessing. Two ids that differ
 * only in case are that same collision on the filesystems most operators
 * run, so they count as duplicates here too — `foldedAgentId` in
 * `paths.ts` carries the reason.
 */
export const loadRosterSouls = async (
  env: StateEnvironment,
  warn: (message: string) => void = () => {},
): Promise<RosterEntry[]> => {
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

  const entries: RosterEntry[] = [];
  const byId = new Map<string, { id: string; path: string }>();
  for (const soulPath of rosterFiles) {
    let entry: RosterEntry;
    try {
      entry = { soul: await loadSoulFile(soulPath), path: soulPath };
    } catch (error) {
      warn(`skipping ${soulPath}: ${soulSkipReason(error)}`);
      continue;
    }
    const claimed = byId.get(foldedAgentId(entry.soul.agent.id));
    if (claimed !== undefined) {
      throw new DuplicateAgentIdError(claimed.id, [claimed.path, soulPath], entry.soul.agent.id);
    }
    byId.set(foldedAgentId(entry.soul.agent.id), { id: entry.soul.agent.id, path: soulPath });
    entries.push(entry);
  }
  return entries;
};
