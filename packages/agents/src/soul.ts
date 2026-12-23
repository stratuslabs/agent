import {
  EFFORT_LEVELS,
  isEffortLevel,
  isLanguageTag,
  isListensMode,
  LISTENS_MODES,
  type AgentDefinition,
  type AgentVoice,
  type EffortLevel,
} from '@stratusagent/core';
import { defineAgent } from './define.ts';
import {
  unquote,
  type ParsedFrontmatter,
  parseFrontmatterLines,
  extractFrontmatter,
  writeScalar,
} from './frontmatter.ts';

/**
 * Whether `agent` may delegate to the agent with id `targetId`. Exact ids
 * or `*`; no namespace globs, because agent ids have no namespaces. Omitted
 * is nobody — see `AgentDefinition.delegates`.
 */
export const isDelegateAllowed = (agent: Pick<AgentDefinition, 'delegates'>, targetId: string): boolean =>
  (agent.delegates ?? []).some((entry) => entry === '*' || entry === targetId);

/**
 * A parsed soul file: the agent it defines plus optional runtime hints.
 * Souls are markdown with frontmatter — the frontmatter carries structured
 * identity (name, tools, credentials, provider, model) and the body is the
 * persona itself, written in prose.
 */
export interface ParsedSoul {
  agent: AgentDefinition;
  /** Provider the soul prefers (e.g. "anthropic"). Runtimes may override. */
  provider?: string;
  /** Model the soul prefers (e.g. "claude-opus-5-5"). Runtimes may override. */
  model?: string;
  /**
   * The language this agent writes in (`en-GB`), over the config file's
   * `language` and the `en-US` default. See `resolveRuntimeConfig`.
   */
  language?: string;
  /**
   * How hard this agent's Claude model works on each turn (`high`). Sent
   * to the API and the Claude Code harness, lowered to what each model
   * takes; see `resolveEffort` in core. Absent sends nothing, so every
   * model stays on its own default.
   */
  effort?: EffortLevel;
  /**
   * The tools this agent's conversation turns run with, when the soul has a
   * `front:` block. See {@link SoulFront}. Absent means every turn runs with
   * the agent's own tools, as before the key existed.
   */
  front?: SoulFront;
  /**
   * The `model:` and `provider:` a `front:` block from an older build still
   * names. Never used to run a turn: a front runs on the agent's own model.
   * Kept so the host can say once that they are ignored, and so a rewrite
   * leaves them in the file, which an older build still needs to load it.
   */
  ignoredFront?: { model?: string; provider?: string };
}

/**
 * A soul's `front:` block: what answers a person who is waiting. Turns in a
 * conversation (a channel message, `stratus chat`, a task's outcome notice)
 * run with the front tools and a small step budget, so a quick question gets
 * a quick answer and longer work goes to a background task on the agent
 * itself. Always on the agent's own model and provider: a front that
 * answered on a cheaper model gave worse answers, which is not what it is
 * for. Schedules, triggers and task workers keep the agent's own tools.
 */
export interface SoulFront {
  /**
   * Replaces the default quick set the front gets beside the task tools.
   * Same entries as the soul's `tools:`, and never a grant: a tool the
   * agent's own `tools:` does not allow stays out of the front's reach.
   */
  tools?: string[];
  /**
   * The effort a front turn runs at, in place of the soul's own `effort:`,
   * so a person waiting gets a quicker first answer from the same model.
   * Every other turn (background work, schedules, triggers) keeps the
   * agent's effort. Absent, a front turn runs at the agent's effort too.
   */
  effort?: EffortLevel;
}

/**
 * What a front always has, beside its quick set: starting work in the
 * background, seeing it and stopping it, and passing a follow-up to it.
 * Literals, not the
 * tools' name constants: `tools/delegate.ts` imports this file, and a cycle
 * read at module load is a crash that depends on import order. A test holds
 * them equal.
 */
export const FRONT_TASK_TOOLS: readonly string[] = [
  'agent.delegate',
  'agent.tasks',
  'agent.cancelTask',
  'agent.messageTask',
];

/**
 * The quick set a front gets when `front.tools` names none: reads, memory,
 * messages and one-shot reminders, each answered in moments. No writes, no
 * shell, no web: a front and a task writing one file is the failure that is
 * hard to see, and a slow tool holds the conversation it exists to keep
 * moving. `schedule.at` is here because "remind me at 2pm" is asked in a
 * conversation and is one call: without it the front saved a memory nothing
 * read back at 2pm. It stays gated, so the person is asked before the
 * reminder exists. Recurring schedules and event triggers are standing
 * commitments, so they are not: a soul names them in `front.tools`.
 */
export const DEFAULT_FRONT_TOOLS: readonly string[] = [
  'memory.recall',
  'memory.remember',
  'message.read',
  'message.send',
  'fs.read',
  'fs.list',
  'fs.search',
  'schedule.at',
  'schedule.list',
  'schedule.cancel',
];

/**
 * Tool steps a front turn takes before it wraps up, or the agent's own
 * budget when that is lower. A proposal from the spec, held small so a
 * front that loops can't hold the conversation; the live checks may move it.
 */
export const FRONT_MAX_STEPS = 8;

/** Every tool entry a front turn is held to, before the agent's own `tools:` narrows it further. */
export const frontToolEntries = (front: SoulFront): string[] => [
  ...FRONT_TASK_TOOLS,
  ...(front.tools ?? DEFAULT_FRONT_TOOLS),
];

export interface ParseSoulOptions {
  /** Seed for deterministic identity generation when the soul has no name. */
  seed?: string;
}

const SOUL_SCALAR_KEYS = ['name', 'id', 'provider', 'model', 'listens', 'language', 'effort'] as const;

const SOUL_LIST_KEYS = ['tools', 'skills', 'credentials', 'delegates'] as const;

/** `model` and `provider` are read only to be ignored: see `ParsedSoul.ignoredFront`. */
const FRONT_SCALAR_KEYS = ['model', 'provider', 'effort'] as const;

const FRONT_LIST_KEYS = ['tools'] as const;

const VOICE_SCALAR_KEYS = ['provider', 'id', 'model', 'fallback'] as const;

/**
 * The frontmatter lines with a top-level block (`front:`, `voice:`) taken
 * out, and that block's lines dedented so the shared parser reads them as a
 * document of their own. The dialect has no nested maps, and these are the
 * soul keys that need one; reading them here keeps each block as strict as
 * the rest of the soul, where an unknown key is refused rather than skipped.
 */
const takeBlock = (lines: string[], key: string, example: string): { rest: string[]; block: string[] | undefined } => {
  const rest: string[] = [];
  let block: string[] | undefined;
  let inBlock = false;
  const openerPattern = new RegExp(`^${key}\\s*:(.*)$`);
  for (const line of lines) {
    const opener = openerPattern.exec(line);
    if (opener) {
      if (block !== undefined) {
        throw new Error(`Soul frontmatter has more than one ${key}: block.`);
      }
      const inline = (opener[1] ?? '').trim();
      if (inline.length > 0 && !inline.startsWith('#')) {
        throw new Error(
          `Soul frontmatter ${key}: must be a block of indented lines, like "${key}:" then ${example}: "${line.trim()}"`,
        );
      }
      block = [];
      inBlock = true;
      continue;
    }
    if (inBlock && (line.trim().length === 0 || /^\s/.test(line))) {
      block?.push(line);
      continue;
    }
    inBlock = false;
    rest.push(line);
  }
  if (block === undefined) {
    return { rest, block: undefined };
  }
  const indents = block.filter((line) => line.trim().length > 0).map((line) => line.length - line.trimStart().length);
  const indent = indents.length > 0 ? Math.min(...indents) : 0;
  return { rest, block: block.map((line) => line.slice(Math.min(indent, line.length - line.trimStart().length))) };
};

/**
 * The soul's voice. Only the shape is checked: a provider and an id, both
 * non-empty, and nothing the block does not name. Which providers exist is
 * the speaking plugin's business, not core's.
 */
const parseVoice = (lines: string[]): AgentVoice => {
  const { scalars } = parseFrontmatterLines(lines, {
    kind: 'soul voice:',
    scalarKeys: VOICE_SCALAR_KEYS,
    listKeys: [],
  });
  // The dialect keeps a trailing `# note` as part of a value, so a voice
  // copied with its annotations would hand plugins `elevenlabs  # …` as the
  // provider and send the note to a speech API as the voice id.
  for (const key of VOICE_SCALAR_KEYS) {
    if (scalars[key] !== undefined && /\s#/.test(scalars[key])) {
      throw new Error(`Soul frontmatter voice: ${key}: ${JSON.stringify(scalars[key])} has a # comment after the value; put comments on a line of their own.`);
    }
  }
  const provider = scalars.provider?.trim();
  const id = scalars.id?.trim();
  if (provider && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(provider)) {
    throw new Error(`Soul frontmatter voice: provider: ${JSON.stringify(provider)} is not a provider name; use one word, like elevenlabs, openai or local.`);
  }
  if (!provider) {
    throw new Error('Soul frontmatter voice: needs a provider, like "  provider: elevenlabs" (or openai, local).');
  }
  if (!id) {
    throw new Error('Soul frontmatter voice: needs an id, the voice the provider speaks with, like "  id: <voice id>".');
  }
  const model = scalars.model?.trim();
  const fallback = scalars.fallback?.trim();
  return {
    provider,
    id,
    ...(model ? { model } : {}),
    ...(fallback ? { fallback } : {}),
  };
};

/**
 * The block, and the model and provider an older soul names in it. Those
 * still load, so an upgrade never refuses a soul that worked, but they are
 * returned apart: nothing reads them to run a turn.
 */
const parseFront = (lines: string[]): { front: SoulFront; ignored: ParsedSoul['ignoredFront'] } => {
  const { scalars, lists } = parseFrontmatterLines(lines, {
    kind: 'soul front:',
    scalarKeys: FRONT_SCALAR_KEYS,
    listKeys: FRONT_LIST_KEYS,
  });
  // Strict like the soul's own effort: a misspelled level would leave the
  // front at the agent's effort, the one thing the key exists to change.
  if (scalars.effort !== undefined && !isEffortLevel(scalars.effort)) {
    throw new Error(
      `Soul frontmatter front: effort: ${JSON.stringify(scalars.effort)} is not an effort level; use one of ${EFFORT_LEVELS.join(', ')}.`,
    );
  }
  const ignored = {
    ...(scalars.model !== undefined ? { model: scalars.model } : {}),
    ...(scalars.provider !== undefined ? { provider: scalars.provider } : {}),
  };
  return {
    front: {
      ...(isEffortLevel(scalars.effort) ? { effort: scalars.effort } : {}),
      ...(lists.tools !== undefined ? { tools: lists.tools } : {}),
    },
    ignored: Object.keys(ignored).length > 0 ? ignored : undefined,
  };
};

/**
 * The soul edit that grants one delegate, as the refusal suggests it. The
 * inline form, `delegates: [a, "b, c"]`, quoted when the inline parser
 * would otherwise split or unquote the id, in whichever quote it does not
 * contain — and the block form when the id holds both quotes, since no
 * inline spelling of `a"',b` reads back as one entry, while a block line
 * is never split and is unquoted only for matching outer quotes, which
 * {@link writeScalar} guards. Rendered this carefully because
 * `delegates: [foo,bar]` is a grant to two agents and a refusal of the
 * one the message was about.
 */
export const suggestedDelegatesEdit = (value: string): string => {
  if (!/[,"'\s]/.test(value) && unquote(value) === value) {
    return `delegates: [${value}]`;
  }
  if (!value.includes('"')) {
    return `delegates: ["${value}"]`;
  }
  if (!value.includes("'")) {
    return `delegates: ['${value}']`;
  }
  return `a delegates: list with the line "- ${writeScalar(value, 'delegates entry')}"`;
};

/**
 * Parse a soul file (markdown with optional frontmatter) into an agent
 * definition. The body becomes the agent's instructions; a missing name is
 * generated, so the smallest possible soul is just prose.
 */
export const parseSoul = (source: string, options: ParseSoulOptions = {}): ParsedSoul => {
  const { lines, body } = extractFrontmatter(source, 'soul');
  const front = lines ? takeBlock(lines, 'front', '"  tools: [memory.recall, message.send]", or "front:" alone') : undefined;
  const voiceBlock = front ? takeBlock(front.rest, 'voice', '"  provider: elevenlabs" and "  id: <voice id>"') : undefined;
  const { scalars, lists } = voiceBlock
    ? parseFrontmatterLines(voiceBlock.rest, { kind: 'soul', scalarKeys: SOUL_SCALAR_KEYS, listKeys: SOUL_LIST_KEYS })
    : { scalars: {}, lists: {}, maps: {}, unknownKeys: [], skippedMapEntries: {} } as ParsedFrontmatter;
  const parsedFront = front?.block !== undefined ? parseFront(front.block) : undefined;
  const voice = voiceBlock?.block !== undefined ? parseVoice(voiceBlock.block) : undefined;

  const instructions = body.trim();

  // Strict, like every soul key: a misspelled mode would otherwise load as
  // the default, and an agent that answers every reply when it was meant
  // to judge is the failure this file is read to prevent.
  if (scalars.listens !== undefined && !isListensMode(scalars.listens)) {
    throw new Error(
      `Soul frontmatter listens: ${JSON.stringify(scalars.listens)} is not a listening mode; use one of ${LISTENS_MODES.join(', ')}.`,
    );
  }

  // Strict for the same reason, and for one more: the tag is interpolated
  // into every prompt the agent is sent, so it may only be a tag.
  if (scalars.language !== undefined && !isLanguageTag(scalars.language)) {
    throw new Error(
      `Soul frontmatter language: ${JSON.stringify(scalars.language)} is not a language tag; use one like en-US or en-GB.`,
    );
  }

  // Strict too: a misspelled level silently left the agent on the model's
  // default, which is the setting this key exists to change.
  if (scalars.effort !== undefined && !isEffortLevel(scalars.effort)) {
    throw new Error(
      `Soul frontmatter effort: ${JSON.stringify(scalars.effort)} is not an effort level; use one of ${EFFORT_LEVELS.join(', ')}.`,
    );
  }

  const agent = defineAgent({
    ...(scalars.name ? { name: scalars.name } : {}),
    ...(scalars.id ? { id: scalars.id } : {}),
    ...(instructions ? { instructions } : {}),
    ...(lists.tools ? { tools: lists.tools } : {}),
    ...(lists.skills ? { skills: lists.skills } : {}),
    ...(lists.credentials ? { credentials: lists.credentials } : {}),
    ...(lists.delegates ? { delegates: lists.delegates } : {}),
    ...(isListensMode(scalars.listens) ? { listens: scalars.listens } : {}),
    ...(voice !== undefined ? { voice } : {}),
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
  });

  return {
    agent,
    ...(scalars.provider ? { provider: scalars.provider } : {}),
    ...(scalars.model ? { model: scalars.model } : {}),
    ...(isLanguageTag(scalars.language) ? { language: scalars.language } : {}),
    ...(isEffortLevel(scalars.effort) ? { effort: scalars.effort } : {}),
    ...(parsedFront !== undefined ? { front: parsedFront.front } : {}),
    ...(parsedFront?.ignored !== undefined ? { ignoredFront: parsedFront.ignored } : {}),
  };
};

export const formatSoul = (soul: ParsedSoul): string => {
  const lines: string[] = ['---', `name: ${writeScalar(soul.agent.name, 'name')}`, `id: ${writeScalar(soul.agent.id, 'id')}`];

  if (soul.provider) {
    lines.push(`provider: ${writeScalar(soul.provider, 'provider')}`);
  }
  if (soul.model) {
    lines.push(`model: ${writeScalar(soul.model, 'model')}`);
  }
  if (soul.agent.listens) {
    lines.push(`listens: ${soul.agent.listens}`);
  }
  if (soul.language) {
    lines.push(`language: ${soul.language}`);
  }
  if (soul.effort) {
    lines.push(`effort: ${soul.effort}`);
  }
  if (soul.front) {
    lines.push('front:');
    if (soul.ignoredFront?.model !== undefined) {
      lines.push(`  model: ${writeScalar(soul.ignoredFront.model, 'front model')}`);
    }
    if (soul.ignoredFront?.provider !== undefined) {
      lines.push(`  provider: ${writeScalar(soul.ignoredFront.provider, 'front provider')}`);
    }
    if (soul.front.effort) {
      lines.push(`  effort: ${soul.front.effort}`);
    }
    if (soul.front.tools !== undefined) {
      // Kept when empty, like the soul's own tools: an empty list is the
      // task tools alone, and an omitted one adds the default quick set.
      if (soul.front.tools.length === 0) {
        lines.push('  tools: []');
      } else {
        lines.push('  tools:');
        for (const tool of soul.front.tools) {
          lines.push(`    - ${writeScalar(tool, 'front tools entry')}`);
        }
      }
    }
  }
  if (soul.agent.voice) {
    lines.push('voice:');
    lines.push(`  provider: ${writeScalar(soul.agent.voice.provider, 'voice provider')}`);
    lines.push(`  id: ${writeScalar(soul.agent.voice.id, 'voice id')}`);
    if (soul.agent.voice.model !== undefined) {
      lines.push(`  model: ${writeScalar(soul.agent.voice.model, 'voice model')}`);
    }
    if (soul.agent.voice.fallback !== undefined) {
      lines.push(`  fallback: ${writeScalar(soul.agent.voice.fallback, 'voice fallback')}`);
    }
  }
  for (const [key, values] of [
    ['tools', soul.agent.tools],
    ['skills', soul.agent.skills],
    ['credentials', soul.agent.credentials],
    ['delegates', soul.agent.delegates],
  ] as const) {
    if (values && values.length > 0) {
      lines.push(`${key}:`);
      for (const value of values) {
        lines.push(`  - ${writeScalar(value, `${key} entry`)}`);
      }
    } else if (key === 'tools' && values !== undefined) {
      // Kept, unlike the other lists: an omitted `tools:` is the safe
      // tools, and an empty one is nothing. Dropping it here widened every
      // agent allowed nothing whose soul went through a field edit.
      lines.push('tools: []');
    }
  }

  lines.push('---', '');
  lines.push(soul.agent.instructions ?? 'Describe who this agent is and how they talk.');
  lines.push('');
  return lines.join('\n');
};
