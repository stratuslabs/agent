import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SkillRegistry, STRATUS_SKILL_ID, escapeControlCharacters, matchesSkillAllowlist, type Skill } from '@stratusagent/core';
import { formatSoul, isLoadableSkillId, loadStratusSkill, STRATUS_SKILL_PATH, type ParsedSoul } from '@stratusagent/agents';
import {
  agentsDirPath,
  discoverSkillsInDirectory,
  installSkillsFromDirectory,
  loadOperatorSkills,
  loadRosterSouls,
  replaceSoulFile,
  skillsDirPath,
  readWorkingDirectory,
  gatewayInfoPath,
  withoutTrailingSlashes,
} from '@stratusagent/state';
import {
  runningGatewayBase,
  callRunningGateway,
  GatewayCallError,
  gatewayErrorMessage,
  gatewayFailureReason,
  noRunningDaemonMessage,
  readGatewayInfo,
} from '../daemon.ts';
import type { CliStreams, CliEnvironment } from '../environment.ts';
import { writeError, writeLine, writeWarning } from '../io.ts';
import type {
  ParsedSkillAddCommand,
  ParsedSkillValidateCommand,
  ParsedSkillReloadCommand,
  ParsedSkillsCommand,
} from '../parse.ts';
import { rosterSoulsWithConfigured } from '../roster.ts';
import { resolveSource, redactedSourceUrl, cloneSource } from '../source.ts';

// A skill's description, compatibility line and directory name are
// written by whoever published it, and reach the terminal here. Every
// one goes through the rule the other listings follow, so an escape
// sequence in them can't hide words, retitle the window or clear the
// screen. JSON output carries the text as written.
const safe = escapeControlCharacters;

export const runSkillAdd = async (
  command: ParsedSkillAddCommand,
  streams: CliStreams,
  env: CliEnvironment = {},
): Promise<number> => {
  const resolved = await resolveSource(command.source, env, 'skill');
  let sourceDir: string;
  let cleanup: (() => Promise<void>) | undefined;
  if (resolved.kind === 'local') {
    sourceDir = resolved.directory;
  } else {
    const scratch = await mkdtemp(path.join(os.tmpdir(), 'stratus-skill-add-'));
    cleanup = () => rm(scratch, { recursive: true, force: true });
    writeLine(streams.stdout, `Fetching ${redactedSourceUrl(resolved.url)} …`);
    try {
      await cloneSource(resolved.url, scratch);
    } catch (error) {
      await cleanup();
      throw error;
    }
    sourceDir = scratch;
  }

  try {
    // For a cloned source the temp directory's random basename must not
    // name a root-level skill — the repository's own name is what a
    // nameless root SKILL.md installs under.
    const rootId = resolved.kind === 'git'
      ? path.basename(new URL(resolved.url.replace(/^git@([^:]+):/, 'ssh://git@$1/')).pathname, '.git')
      : undefined;
    const result = await installSkillsFromDirectory(env, sourceDir, {
      ...(command.skillIds ? { only: command.skillIds } : {}),
      ...(command.force ? { force: true } : {}),
      ...(rootId !== undefined && rootId.length > 0 ? { rootId } : {}),
    });

    for (const skill of result.installed) {
      writeLine(streams.stdout, `installed ${skill.id} — ${safe(skill.description)}`);
      // The spec's compatibility field is written for exactly this reader:
      // the person deciding whether this environment can carry the skill.
      if (skill.compatibility !== undefined) {
        writeLine(streams.stdout, `  compatibility: ${safe(skill.compatibility)}`);
      }
    }
    // What installed with a caveat — a field another host owns, the
    // legacy key form, a bundled scripts/ — is said next to the install,
    // per skill: the operator deciding to enable it is the one who needs
    // to hear it, and this is the moment they are looking.
    for (const warning of result.warnings) {
      writeWarning(streams.stderr, `${safe(warning.id)}: ${safe(warning.message)}`);
    }
    // Present already is a no-op, not a failure — and exactly what the
    // "rerun with --agent" hint below produces, so these stay eligible
    // for the enablement step.
    for (const skill of result.alreadyInstalled) {
      writeLine(streams.stdout, `already installed ${skill.id} — ${safe(skill.description)}`);
    }
    for (const skip of result.skipped) {
      writeWarning(streams.stderr, `skipped ${safe(skip.id)}: ${safe(skip.reason)}`);
    }
    if (result.installed.length === 0 && result.alreadyInstalled.length === 0) {
      writeLine(streams.stderr, result.skipped.length > 0
        ? 'Error: nothing was installed.'
        : `Error: no skills found in ${command.source}. A skill is a directory with a SKILL.md.`);
      return 1;
    }
    // A skill the operator named and didn't get fails the command, after
    // the rest is installed, reloaded and enabled, the way `memory pin`
    // and `update` treat part of a request that failed. A skill found in
    // a whole source and refused does not: nobody asked for that one, and
    // its warning above says why. Got means installed or already there,
    // so a source offering the id twice (the second copy skipped) is fine.
    const got = new Set([...result.installed, ...result.alreadyInstalled].map((skill) => skill.id));
    const missed = [...new Set(command.skillIds ?? [])]
      .filter((id) => !got.has(id) && result.skipped.some((skip) => skip.id === id));
    const finish = (): number => {
      if (missed.length === 0) {
        return 0;
      }
      const names = missed.length === 1
        ? missed[0]!
        : `${missed.slice(0, -1).join(', ')} and ${missed.at(-1)!}`;
      writeLine(streams.stderr, `Error: ${safe(names)}, named with --skill, ${missed.length === 1 ? 'was' : 'were'} not installed.`);
      return 1;
    };

    // The ordinary path needs no second step: a daemon that is running
    // serves what was just installed from its next turn. Only when
    // something changed on disk — a re-run that installed nothing has
    // nothing to reload — and only where a daemon has said it is running.
    if (result.installed.length > 0 && command.reload !== false) {
      await reloadRunningDaemonSkills(streams, env);
    }

    // Installed is not enabled: a soul opts in through its skills:
    // allowlist, and that stays true when the install came through a
    // command. --agent is the explicit way to say both at once.
    const ids = [...result.installed, ...result.alreadyInstalled].map((skill) => skill.id);
    if (command.agentId === undefined) {
      writeLine(streams.stdout);
      writeLine(streams.stdout, 'Installed, not yet enabled. Add to an agent\'s soul frontmatter:');
      writeLine(streams.stdout, '  skills:');
      for (const id of ids) {
        writeLine(streams.stdout, `    - ${id}`);
      }
      writeLine(streams.stdout, `(or rerun with --agent <id>, or list them: stratus skills)`);
      return finish();
    }

    const { entries: roster } = await rosterSoulsWithConfigured(env, (line) => writeWarning(streams.stderr, line));
    const entry = roster.find((candidate) => candidate.soul.agent.id === command.agentId);
    if (!entry) {
      writeLine(streams.stderr, `Error: no agent with id ${command.agentId} in ${agentsDirPath(env)} or the configured soul. The skills are installed; enable them by editing a soul.`);
      return 1;
    }
    const existing = entry.soul.agent.skills ?? [];
    const additions = ids.filter((id) => !matchesSkillAllowlist(id, existing));
    if (additions.length === 0) {
      writeLine(streams.stdout, `${entry.soul.agent.name} already has all of these enabled.`);
      return finish();
    }
    // A field edit renders through formatSoul, which canonicalizes the
    // file — same trade the control API's field edits make — and replaces
    // it whole, so a daemon reading it meanwhile, or a write that fails
    // partway, never gets half a soul.
    const next: ParsedSoul = {
      ...entry.soul,
      agent: { ...entry.soul.agent, skills: [...existing, ...additions] },
    };
    await replaceSoulFile(entry.path, formatSoul(next));
    writeLine(streams.stdout, `enabled for ${next.agent.name} (${entry.path}): ${additions.join(', ')}`);
    return finish();
  } finally {
    await cleanup?.();
  }
};

/**
 * `stratus skill validate <target>`: the install-time check, run without
 * installing — for an author about to publish a skill, or an operator
 * asking why one was refused. A local path is a skill directory or a
 * directory of skills, discovered exactly as `skill add` would; a bare id
 * names an installed skill under `~/.stratus/skills/`. Exit 1 when
 * anything would be refused, so a publish step can gate on it.
 */
export const runSkillValidate = async (
  command: ParsedSkillValidateCommand,
  streams: CliStreams,
  env: CliEnvironment = {},
): Promise<number> => {
  let directory: string | undefined;
  let installed = false;
  const localPath = path.resolve(readWorkingDirectory(env), command.target);
  try {
    if ((await stat(localPath)).isDirectory()) {
      directory = localPath;
    }
  } catch {
    // Not a local directory; try it as an installed id.
  }
  // The loader's rule for the lookup, so a directory that loads with a
  // pre-spec id can be validated — and told what to rename.
  if (directory === undefined && isLoadableSkillId(command.target)) {
    const installedPath = path.join(skillsDirPath(env), command.target);
    try {
      if ((await stat(installedPath)).isDirectory()) {
        directory = installedPath;
        installed = true;
      }
    } catch {
      // Not installed either.
    }
  }
  if (directory === undefined) {
    writeLine(
      streams.stderr,
      `Error: ${JSON.stringify(command.target)} is neither a directory nor an installed skill id (stratus skills lists those).`,
    );
    return 1;
  }

  // An installed directory IS the layout the spec's directory rule is
  // about, so its name is checked; a path the author typed is a checkout
  // or a container, judged as `skill add` would judge it.
  const { candidates, skipped } = await discoverSkillsInDirectory(
    directory,
    installed ? { checkRootDirectoryName: true } : {},
  );
  if (candidates.length === 0 && skipped.length === 0) {
    writeLine(streams.stderr, `Error: no skills found in ${directory}. A skill is a directory with a SKILL.md.`);
    return 1;
  }
  for (const candidate of candidates) {
    const caveat = candidate.warnings.length > 0
      ? ` — ${candidate.warnings.length} warning${candidate.warnings.length === 1 ? '' : 's'}`
      : '';
    writeLine(streams.stdout, `${safe(candidate.id)}: ok${caveat}`);
    for (const warning of candidate.warnings) {
      writeLine(streams.stdout, `  warning: ${safe(warning)}`);
    }
  }
  for (const skip of skipped) {
    writeLine(streams.stdout, `${safe(skip.id)}: refused`);
    writeLine(streams.stdout, `  error: ${safe(skip.reason)}`);
  }
  if (skipped.length > 0) {
    const noun = skipped.length === 1 ? 'skill' : 'skills';
    writeLine(streams.stderr, `Error: ${skipped.length} ${noun} would be refused at install.`);
    return 1;
  }
  return 0;
};

/**
 * After `skill add`: tell the daemon, if one says it is running. Silent
 * when none does — a `stratus run` user with no daemon should not read a
 * note about one — and a warning, never a failure, when the file names a
 * daemon that did not answer: the install itself succeeded.
 */
const reloadRunningDaemonSkills = async (streams: CliStreams, env: CliEnvironment): Promise<void> => {
  const info = await readGatewayInfo(env);
  if (!info) {
    return;
  }
  const base = withoutTrailingSlashes(info.url);
  try {
    const response = await callRunningGateway(env, {}, base, '/api/v1/skills/reload');
    if (!response.ok) {
      throw new Error(await gatewayErrorMessage(response));
    }
    writeLine(streams.stdout, `reloaded the running daemon's skills (${base}) — no restart needed`);
  } catch (error) {
    writeLine(
      streams.stderr,
      `Warning: ${gatewayInfoPath(env)} names a daemon at ${base}, but `
      + (error instanceof GatewayCallError && error.timedOut
        // It may have reloaded with only the answer lost.
        ? `its skill reload ${error.reason}, so its skills may or may not have been reloaded.`
        : `its skills were not reloaded: ${gatewayFailureReason(error)}`)
      + ' If it is running, reload it with: stratus skill reload',
    );
  }
};

export const runSkillReload = async (
  command: ParsedSkillReloadCommand,
  streams: CliStreams,
  env: CliEnvironment = {},
): Promise<number> => {
  const base = await runningGatewayBase(env, command);
  if (!base) {
    writeError(streams.stderr, noRunningDaemonMessage(
      env,
      `A daemon loads the skills in ${skillsDirPath(env)} when it starts, so there is nothing to reload.`,
    ));
    return 1;
  }
  const response = await callRunningGateway(env, command, base, '/api/v1/skills/reload');
  if (!response.ok) {
    writeError(streams.stderr, await gatewayErrorMessage(response));
    return 1;
  }
  const { skills } = await response.json() as { skills?: Array<{ id: string }> };
  const ids = (skills ?? []).map((skill) => skill.id);
  writeLine(streams.stdout, `reloaded skills in the daemon at ${base} — ${ids.length} skill(s) serving${ids.length > 0 ? `: ${ids.join(', ')}` : ''}`);
  return 0;
};

/**
 * Loads the roster to say who enables what. A roster that will not load
 * (a duplicate agent id, deliberately fatal) is unreadable enablement, not
 * empty enablement: the warning goes to stderr and `rosterUnreadable` is
 * set, so the caller withholds the claim rather than reporting every skill
 * unused.
 */
const loadSkillEnablement = async (
  env: CliEnvironment,
  streams: CliStreams,
): Promise<{ roster: Awaited<ReturnType<typeof loadRosterSouls>>; rosterUnreadable: boolean }> => {
  try {
    const resolved = await rosterSoulsWithConfigured(env, (line) => writeWarning(streams.stderr, line));
    return { roster: resolved.entries, rosterUnreadable: !resolved.complete };
  } catch (error) {
    writeWarning(
      streams.stderr,
      `cannot say who enables what — the roster did not load: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { roster: [], rosterUnreadable: true };
  }
};

/**
 * The JSON document `stratus skills --format json` prints: one entry for
 * the built-in stratus skill (when it loaded) and one per installed skill,
 * each with the agents that enable it. `enabledBy` is `"every agent"` for
 * the built-in, an array of agent names for an installed skill, or `null`
 * when the roster could not be read — the same withholding the text output does.
 */
const skillsJsonReport = (
  builtin: Skill | undefined,
  installed: ReadonlyArray<{ id: string; description: string }>,
  roster: Awaited<ReturnType<typeof loadRosterSouls>>,
  rosterUnreadable: boolean,
): { skills: Array<{ id: string; description: string; builtIn: boolean; enabledBy: string | string[] | null }> } => {
  const skills: Array<{ id: string; description: string; builtIn: boolean; enabledBy: string | string[] | null }> = [];
  if (builtin !== undefined) {
    skills.push({ id: builtin.id, description: builtin.description, builtIn: true, enabledBy: 'every agent' });
  }
  for (const skill of installed) {
    const enabledBy = rosterUnreadable
      ? null
      : roster
          .filter((entry) => {
            const allowlist = entry.soul.agent.skills;
            return allowlist !== undefined
              && allowlist.length > 0
              && matchesSkillAllowlist(skill.id, allowlist);
          })
          .map((entry) => entry.soul.agent.id);
    skills.push({ id: skill.id, description: skill.description, builtIn: false, enabledBy });
  }
  return { skills };
};

export const runSkills = async (
  command: ParsedSkillsCommand,
  streams: CliStreams,
  env: CliEnvironment = {},
  loadBuiltin: () => Promise<Skill> = loadStratusSkill,
): Promise<number> => {
  // First, because an agent with no skills: still has it, and an operator
  // reading this to learn what an agent can read would otherwise not know.
  // Loaded the way the daemon loads it, so a broken install is said here
  // too rather than listed as serving.
  let builtinSkill: Skill | undefined;
  try {
    builtinSkill = await loadBuiltin();
  } catch (error) {
    writeLine(
      streams.stderr,
      `Warning: the built-in ${STRATUS_SKILL_ID} skill did not load from ${STRATUS_SKILL_PATH} (${error instanceof Error ? error.message : String(error)}), so no agent has it. Reinstall Stratus.`,
    );
  }
  const registry = new SkillRegistry();
  const skills = await loadOperatorSkills(env, registry, (line) => {
    writeWarning(streams.stderr, safe(line));
  });

  if (command.format === 'json') {
    const { roster, rosterUnreadable } = await loadSkillEnablement(env, streams);
    writeLine(streams.stdout, JSON.stringify(skillsJsonReport(builtinSkill, skills, roster, rosterUnreadable), null, 2));
    return 0;
  }

  if (builtinSkill !== undefined) {
    writeLine(streams.stdout, `${STRATUS_SKILL_ID.padEnd(24)}How Stratus itself works and how to set it up — built in, enabled for every agent (${STRATUS_SKILL_PATH})`);
  }

  if (skills.length === 0) {
    writeLine(streams.stdout, `No skills installed in ${skillsDirPath(env)}.`);
    writeLine(streams.stdout, 'Install some: stratus skill add <owner/repo | git url | path>');
    return 0;
  }

  // Who has each skill enabled, so the listing answers the question that
  // follows "what is installed" — read from the same roster a dispatch
  // serves. Plugin-contributed skills are the daemon's to list
  // (/catalog/tools); this command reads the operator directory.
  const { roster, rosterUnreadable } = await loadSkillEnablement(env, streams);
  for (const skill of skills) {
    let suffix = '';
    if (!rosterUnreadable) {
      const enabledBy = roster
        .filter((entry) => {
          const allowlist = entry.soul.agent.skills;
          return allowlist !== undefined
            && allowlist.length > 0
            && matchesSkillAllowlist(skill.id, allowlist);
        })
        .map((entry) => entry.soul.agent.name);
      suffix = enabledBy.length > 0 ? ` — enabled by ${enabledBy.join(', ')}` : ' — enabled by nobody yet';
    }
    writeLine(streams.stdout, `${skill.id.padEnd(24)}${safe(skill.description)}${suffix}`);
  }
  return 0;
};
