import type { AvatarTheme } from '@stratusagent/core';
import { listAgentSummaries, migrateLegacyMemory, withoutTrailingSlashes, type AgentSummary } from '@stratusagent/state';
import { callRunningGateway } from '../daemon.ts';
import type { CliStreams, CliEnvironment } from '../environment.ts';
import { asSentence, writeLine } from '../io.ts';
import type { ParsedAgentsCommand } from '../parse.ts';

/**
 * Ask a running gateway for its roster, as data. Reaching the daemon and
 * the token check go through the shared call, like every other command
 * that talks to one.
 */
const remoteAgentSummaries = async (
  command: ParsedAgentsCommand,
  env: CliEnvironment,
): Promise<AgentSummary[]> => {
  const base = withoutTrailingSlashes(String(command.gateway));
  const response = await callRunningGateway(env, command, base, '/api/v1/agents', undefined, 'GET');
  if (!response.ok) {
    throw new Error(`The gateway at ${base} answered HTTP ${response.status} for the roster.`);
  }
  const payload = await response.json() as { agents?: AgentSummary[] };
  return payload.agents ?? [];
};

export const runAgents = async (
  command: ParsedAgentsCommand,
  streams: CliStreams,
  env: CliEnvironment = {},
): Promise<number> => {
  // The same listing either way — the shared builder produces it locally, and
  // the control API serves exactly what that builder produced. Rendering is
  // the only thing this command does with it.
  let listings: AgentSummary[];
  if (command.gateway) {
    listings = await remoteAgentSummaries(command, env);
  } else {
    // Fold any legacy per-directory memory in first so the counts below
    // reflect everything each agent actually remembers.
    await migrateLegacyMemory(env);
    listings = await listAgentSummaries(env, (message) => {
      writeLine(streams.stderr, `Warning: ${asSentence(message)}`);
    });
  }

  // The palette travels structurally now, because a web or macOS surface has
  // to draw it. This output has always been one prose line, and a shape
  // change here would break every script reading it — so the rendering, not
  // the data, stays where it was.
  const describeAvatar = (avatar: AvatarTheme): string =>
    `${avatar.style} theme, hue ${avatar.hue}, palette ${avatar.palette.join(' ')}`;

  if (command.format === 'json') {
    writeLine(streams.stdout, JSON.stringify({
      agents: listings.map(({ default: isDefault, avatar, ...rest }) => ({
        ...rest,
        ...(avatar ? { avatar: describeAvatar(avatar) } : {}),
        default: isDefault,
      })),
    }, null, 2));
    return 0;
  }

  const describeRunsOn = (runsOn: { provider: string; model?: string }): string =>
    (runsOn.provider === 'demo'
      ? 'demo (offline)'
      : runsOn.provider === 'none'
        ? 'no provider — run `stratus setup`'
        : `${runsOn.provider}${runsOn.model ? ` · ${runsOn.model}` : ''}`);

  writeLine(streams.stdout, command.gateway ? `Agents on ${command.gateway}` : 'Agents');
  for (const agent of listings) {
    const labels = agent.default ? ['default'] : [];
    writeLine(streams.stdout);
    writeLine(streams.stdout, `  ${agent.name}${labels.length > 0 ? `  (${labels.join(', ')})` : ''}`);
    writeLine(streams.stdout, `    id        ${agent.id}`);
    if (agent.soulPath) {
      writeLine(streams.stdout, `    soul      ${agent.soulPath}`);
    }
    writeLine(streams.stdout, `    runs on   ${agent.provider ? describeRunsOn(agent.runsOn) : `follows your setup — currently ${describeRunsOn(agent.runsOn)}`}`);
    if (agent.front) {
      writeLine(streams.stdout, `    front     yes, for conversation turns, on the same model${agent.front.effort ? `, at effort ${agent.front.effort}` : ''}`);
    }
    writeLine(streams.stdout, `    memory    ${agent.memories === 0 ? 'nothing yet' : `${agent.memories} remembered fact${agent.memories === 1 ? '' : 's'}`}`);
    if (agent.persona) {
      writeLine(streams.stdout, `    persona   ${agent.persona}`);
    }
    if (agent.avatar) {
      writeLine(streams.stdout, `    avatar    ${describeAvatar(agent.avatar)}`);
    }
  }
  writeLine(streams.stdout);
  // `stratus run` with no --soul refuses when no agent is the default, so
  // only point at it when one is.
  writeLine(streams.stdout, listings.length === 0
    ? 'No agents yet. Create your first with stratus setup, or stratus agent new.'
    : listings.some((agent) => agent.default)
      ? 'Talk to the default with stratus run, or to anyone with stratus run --soul <file>.'
      : 'No default agent is set. Talk to one with stratus run --soul <file>, or pick a default with `stratus setup` → Agent.');
  return 0;
};
