import { createInterface } from 'node:readline';
import {
  AllowAllApprovalPolicy,
  escapeControlCharacters,
  originOf,
  sessionTrustOf,
  type ApprovalContext,
  type ApprovalPolicy,
} from '@stratusagent/core';
import {
  loadChannelCredentials,
  resolveAgentApprovals,
  resolveAgentPrincipals,
  type ApprovalsConfig,
  type PrincipalsConfig,
  type ChannelCredentials,
} from '@stratusagent/state';
import { createPermissionPolicy, describeReviewRule, type ReviewRule, type ReviewSettings } from '@stratusagent/permissions';
import type { CliStreams, CliEnvironment } from './environment.ts';
import { writeLine } from './io.ts';
import { packageInstalled } from './loaders.ts';
import type { CliApprovalMode } from './parse.ts';
import { isSlackMemberId } from './slack.ts';

/**
 * Where a call would act, for a tool that answers that — read through
 * `originOf` so this and the daemon's engine compare the same thing.
 */
const approvalOrigin = (context: ApprovalContext): string | undefined => {
  const reported = context.tool.originFor?.(context.session, context.call.input);
  return reported === undefined ? undefined : originOf(reported);
};

/**
 * What a local prompt asks about: the tool, where it would act when that is
 * a question at all, and the arguments.
 *
 * The origin is not in the arguments and cannot be — a `browser.act` call
 * carries a CSS selector, and `#submit` is equally "load more results" and
 * "confirm purchase". A prompt that showed only the selector would be
 * asking someone to authorize an effect whose location it withheld, which
 * is the same reason the daemon's prompt and the Slack request name it.
 *
 * The input is the model's text, printed on a terminal. JSON spells out the
 * C0 controls, but leaves C1 controls, DEL, the line separators and the
 * bidi controls raw, and a right-to-left override in a command reorders
 * what the person reads. So the whole line goes out with those spelled out
 * too, each as the escape JSON reads back as the same character: what is
 * shown is still exactly the call.
 */
export const describeApprovalCall = (context: ApprovalContext): string => {
  const origin = approvalOrigin(context);
  return escapeControlCharacters(`${context.call.toolName}${origin ? ` on ${origin}` : ''}`
    + ` with input ${JSON.stringify(context.call.input)}`);
};

/**
 * Whether the conversation is still on the page the prompt named.
 *
 * A y/N at a terminal takes as long as it takes, and the page is live for
 * all of it: a redirect between the question and the answer would have a
 * yes given for one site click on another, with the prompt still showing
 * the first. So the origin is read again and a page that moved refuses —
 * the same check the daemon's engine makes after its own approval wait.
 * This local policy needs its own because it is a separate policy sharing
 * none of that code: `--approvals ask` judges the call, not a scope.
 *
 * Said out loud rather than failing quietly: somebody typed `y` and is owed
 * an explanation for why nothing happened.
 */
const stillOnApprovedPage = (
  context: ApprovalContext,
  approved: string | undefined,
  streams: CliStreams,
): boolean => {
  if (context.tool.originFor === undefined) {
    return true;
  }
  const now = approvalOrigin(context);
  if (now === approved) {
    return true;
  }
  writeLine(
    streams.stderr,
    `Not running ${context.call.toolName}: it was approved on ${approved ?? 'a page with no origin'}, `
    + `and the conversation ${now === undefined ? 'no longer has that page open' : `is on ${now} now`}.`,
  );
  return false;
};

export const createApprovalPolicy = (
  mode: CliApprovalMode,
  streams: CliStreams,
  env: CliEnvironment,
  ask?: (prompt: string) => Promise<string>,
  /**
   * The mode was defaulted rather than chosen. `always` chosen with a
   * flag needs no commentary; `always` reached because nobody could be
   * asked gets one line, the first time a call that would have asked runs.
   */
  defaulted = false,
  /**
   * For `open`: `approvals.externalContent` is `gate` for this agent, so a
   * conversation that has read external content asks again. `review`: the
   * agent is on the review posture, and these are its settings.
   */
  openOptions: {
    gateExternalContent?: boolean;
    review?: ReviewSettings;
    /** The agent's stored credential values, for the review posture's rule against sending one out. */
    secretsFor?: (agentId: string) => Promise<readonly string[]>;
  } = {},
): ApprovalPolicy => {
  if (mode === 'always') {
    if (!defaulted) {
      return new AllowAllApprovalPolicy();
    }
    let noted = false;
    return {
      async approve(context) {
        if (!noted && context.risk !== 'safe') {
          noted = true;
          writeLine(
            streams.stderr,
            `Note: running ${context.call.toolName} without asking — stdin is not a terminal and --approvals was not given. `
            + 'Pass --approvals never to refuse gated tools.',
          );
        }
        return true;
      },
    };
  }

  // `open` is the daemon's open posture at a terminal: anything short of
  // `dangerous` runs, and a dangerous call still asks a person. So does a
  // gated call in a conversation that read external content, under
  // `externalContent: "gate"`, the same rule the daemon's policy applies.
  // The review posture at a terminal: the daemon's own policy, with its
  // rules, built-in rules and the gate's carve-outs, and no reviewer model
  // (chat and run have none), so a call that would reach it asks here.
  // Nobody to ask (a pipe, `--stdin`) refuses, and says so once.
  if (mode === 'open' && openOptions.review !== undefined) {
    const settings = openOptions.review;
    let noted = false;
    return createPermissionPolicy({
      ...(defaulted
        ? { mode: 'headless' as const }
        : { mode: 'interactive' as const, ask: ask ?? promptOnce(streams, env) }),
      review: {
        settingsFor: () => settings,
        ...(openOptions.secretsFor !== undefined ? { secretsFor: openOptions.secretsFor } : {}),
      },
      onDecision: (decision) => {
        // A shadow decision is what the review would have done; the call ran.
        if (defaulted && !decision.allowed && decision.shadow !== true && !noted) {
          noted = true;
          writeLine(
            streams.stderr,
            `Note: refusing ${decision.toolName} — ${decision.reason}. stdin is not a terminal, so nobody can be asked.`,
          );
        }
      },
    });
  }

  if (mode === 'open') {
    // Defaulted means nobody can answer (a pipe, `--stdin`): what would
    // ask is refused, never read from consumed stdin or taken from the
    // next piped chat line, and said once.
    let noted = false;
    const asking: ApprovalPolicy = defaulted
      ? {
        async approve(context) {
          if (!noted) {
            noted = true;
            writeLine(
              streams.stderr,
              `Note: refusing ${context.call.toolName} — it would ask for approval, and stdin is not a terminal. `
              + 'Pass --approvals always to run it unattended.',
            );
          }
          return false;
        },
      }
      : createApprovalPolicy('ask', streams, env, ask);
    return {
      async approve(context) {
        if (context.risk === 'safe') {
          return true;
        }
        const closedByContent = openOptions.gateExternalContent === true && sessionTrustOf(context.session) === 'external';
        return context.risk === 'dangerous' || closedByContent ? asking.approve(context) : true;
      },
    };
  }

  if (mode === 'never') {
    // Defaulted here only when the posture is guarded (or its config could
    // not be read) and nobody can be asked: say why, once.
    let noted = !defaulted;
    return {
      async approve(context) {
        if (!noted && context.risk !== 'safe') {
          noted = true;
          writeLine(
            streams.stderr,
            `Note: refusing ${context.call.toolName} — the approvals posture is guarded (or its config could not be read) and stdin is not a terminal. `
            + 'Pass --approvals open or always to run gated tools.',
          );
        }
        return false;
      },
    };
  }

  // A caller that already owns stdin (chat's readline) supplies its own
  // asker — two readers on one stream would race for the same bytes.
  // `gated` is `ask` for the calls that matter: a `safe` tool is what the
  // daemon runs unattended, and asking a person to confirm a memory read
  // is how they learn to type `y` without reading the question. `ask`
  // itself still asks about everything — the word says so.
  if (mode === 'gated') {
    const asking = createApprovalPolicy('ask', streams, env, ask);
    return {
      async approve(context) {
        return context.risk === 'safe' ? true : asking.approve(context);
      },
    };
  }

  if (ask) {
    return {
      async approve(context) {
        if (context.signal?.aborted) {
          return false;
        }
        const approved = approvalOrigin(context);
        const answer = await answerUnlessStopped(ask(`Approve tool call ${describeApprovalCall(context)}? [y/N] `), context.signal);
        return /^y(es)?$/i.test(answer.trim()) && stillOnApprovedPage(context, approved, streams);
      },
    };
  }

  return {
    async approve(context) {
      if (context.signal?.aborted) {
        return false;
      }
      const input = env.approvalInput ?? process.stdin;
      const readline = createInterface({ input, terminal: false });
      const approved = approvalOrigin(context);

      // Prompt on stderr so stdout stays parseable (e.g. --format json).
      streams.stderr.write(`Approve tool call ${describeApprovalCall(context)}? [y/N] `);

      try {
        const answer = await answerUnlessStopped(new Promise<string>((resolve) => {
          readline.once('line', resolve);
          readline.once('close', () => resolve(''));
        }), context.signal);
        writeLine(streams.stderr);
        return /^y(es)?$/i.test(answer.trim()) && stillOnApprovedPage(context, approved, streams);
      } finally {
        readline.close();
      }
    },
  };
};

/**
 * The answer to a question at the terminal, or none (a no) once the turn
 * is stopped: a policy waiting on a person must not outlive the turn it
 * asks for (`ApprovalContext.signal`), or a Ctrl+C at the question would
 * stop nothing until someone typed an answer.
 */
const answerUnlessStopped = (asked: Promise<string>, signal: AbortSignal | undefined): Promise<string> => {
  if (signal === undefined) {
    return asked;
  }
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<string>((resolve) => {
    onAbort = () => resolve('');
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([asked, stopped]).finally(() => {
    if (onAbort !== undefined) {
      signal.removeEventListener('abort', onAbort);
    }
  });
};

/**
 * One question at the terminal, answered by one line of stdin: the prompt
 * on stderr so stdout stays parseable (`--format json`).
 */
const promptOnce = (streams: CliStreams, env: CliEnvironment) => async (question: string): Promise<string> => {
  const readline = createInterface({ input: env.approvalInput ?? process.stdin, terminal: false });
  streams.stderr.write(question);
  try {
    const answer = await new Promise<string>((resolve) => {
      readline.once('line', resolve);
      readline.once('close', () => resolve(''));
    });
    writeLine(streams.stderr);
    return answer;
  } finally {
    readline.close();
  }
};

/**
 * The list key that would let someone reach these agents. An agent's own
 * `slackUsers`, even an empty one, wins over the top level, so pointing
 * it at `principals.slackUsers` would be advice that changes nothing.
 */
const listKeyFor = (principals: PrincipalsConfig, agentIds: string[]): string => {
  const own = agentIds.filter((agentId) => principals.agents?.[agentId]?.slackUsers !== undefined);
  const ownKeys = own.map((agentId) => `principals.agents.${agentId}.slackUsers`);
  if (own.length === agentIds.length) {
    return ownKeys.join(' or ');
  }
  return own.length === 0
    ? 'principals.slackUsers'
    : `principals.slackUsers (${own.map((agentId, at) => `${ownKeys[at]} for ${agentId}`).join(', ')})`;
};

/**
 * Under the open posture, `externalContent: "gate"` sends gated calls in a
 * conversation that read external content back to asking. Says so, for
 * every agent or naming the open agents it applies to; empty when none.
 */
const externalGateNote = (approvals: ApprovalsConfig, servedAgentIds?: readonly string[]): string => {
  const resolved = (agentId: string) => resolveAgentApprovals(approvals, agentId);
  const gates = (agentId: string) => resolved(agentId).posture === 'open' && resolved(agentId).externalContent === 'gate';
  // Only served agents, like the posture exceptions beside it: a stale
  // override for a removed agent is not an exception anyone will meet.
  const named = Object.keys(approvals.agents ?? {})
    .filter((agentId) => servedAgentIds === undefined || servedAgentIds.includes(agentId));
  if (gates('')) {
    const not = named.filter((agentId) => resolved(agentId).posture === 'open' && !gates(agentId));
    return `, except in a conversation that read external content (externalContent: gate${not.length > 0 ? `; not for ${not.join(', ')}` : ''})`;
  }
  const which = named.filter(gates);
  return which.length > 0
    ? `, except in ${which.map((agentId) => `${agentId}'s`).join(', ')} conversations that read external content (externalContent: gate)`
    : '';
};

/**
 * One line saying which agents run gated tools without asking, the way the
 * resolver decides it: the top-level posture with its exceptions named.
 */
export const describePosture = (
  approvals: ApprovalsConfig,
  mode: 'headless' | 'remote',
  servedAgentIds?: readonly string[],
): string => {
  const top = resolveAgentApprovals(approvals, '').posture;
  const exceptions = Object.keys(approvals.agents ?? {})
    .filter((agentId) => servedAgentIds === undefined || servedAgentIds.includes(agentId))
    .filter((agentId) => resolveAgentApprovals(approvals, agentId).posture !== top);
  const except = exceptions.length > 0 ? ` except ${exceptions.join(', ')}` : '';
  // Headless asks nobody: what the posture would ask about is refused.
  if (top === 'review') {
    return `posture review for every agent${except} (gated tools run without asking until a conversation reads outside content; `
      + `then rules and a reviewer decide, and what they ask about is ${mode === 'headless' ? 'refused, since headless asks nobody' : 'asked once in Slack'})`;
  }
  return top === 'open'
    ? `posture open for every agent${except} (gated tools run without asking${externalGateNote(approvals, servedAgentIds)}; dangerous ones ${mode === 'headless' ? 'are refused, since headless asks nobody' : 'still ask'})`
    : `posture guarded for every agent${except} (gated tools ${mode === 'headless' ? 'are refused, since headless asks nobody' : 'ask, or are refused with nobody to ask'})`;
};

/** What a startup line calls a scope hook. */
const MATCHER_WORDS = { command: 'a command', origin: 'an origin', destination: 'a destination' } as const;

/**
 * Rules that name a matcher a registered tool they cover doesn't offer:
 * `shell.run` with an `origin`, say. Such a rule never matches, so the call
 * goes on to the next step, which is not what whoever wrote a `block` meant.
 * Named at startup, once the tools are registered (a tool not loaded yet is
 * not judged). Only while some served agent is on the review posture.
 */
export const describeUnmatchableRules = (
  approvals: ApprovalsConfig,
  tools: ReadonlyArray<{ name: string; scopedBy?: 'command' | 'origin' | 'destination' }>,
  servedAgentIds: readonly string[],
): string[] => {
  if (!servedAgentIds.some((agentId) => resolveAgentApprovals(approvals, agentId).posture === 'review')) {
    return [];
  }
  const lists: Array<[string, readonly ReviewRule[]]> = [
    ['approvals.rules', approvals.rules ?? []],
    ...Object.entries(approvals.agents ?? {})
      .filter(([agentId]) => servedAgentIds.includes(agentId))
      .map(([agentId, agent]): [string, readonly ReviewRule[]] => [`approvals.agents.${agentId}.rules`, agent.rules ?? []]),
  ];
  const lines: string[] = [];
  for (const [where, rules] of lists) {
    rules.forEach((rule, index) => {
      const matcher = rule.command !== undefined ? 'command' : rule.origin !== undefined ? 'origin' : rule.destination !== undefined ? 'destination' : undefined;
      if (matcher === undefined) {
        return;
      }
      for (const tool of tools) {
        const covered = rule.tool.endsWith('.*') ? tool.name.startsWith(rule.tool.slice(0, -1)) : tool.name === rule.tool;
        if (covered && tool.scopedBy !== matcher) {
          lines.push(`${where}[${index}] (${describeReviewRule(rule)}) never matches ${tool.name}, which `
            + (tool.scopedBy === undefined ? 'names no command, origin or destination' : `is judged by ${MATCHER_WORDS[tool.scopedBy]}`));
        }
      }
    });
  }
  return lines;
};

/**
 * Slack people entries that match nobody. Slack identifies whoever writes
 * and whoever clicks Approve by member ID, and both lists are compared
 * exactly, so a handle, an email, a copied `<@U…>` mention or a lowercased
 * ID written in by hand names no one: that person is ignored, or told they
 * are not an approver while the agent's gated calls wait out the timeout.
 * Setup and `stratus people add` refuse such an entry; the loader keeps
 * one written by hand, so it is named here, one line per key, for `serve`
 * at start and for `doctor`.
 */
export const describeUnmatchablePeople = (
  principals: PrincipalsConfig,
  approvals: ApprovalsConfig,
): string[] => {
  const lists: Array<[string, readonly string[] | undefined]> = [
    ['principals.slackUsers', principals.slackUsers],
    ...Object.entries(principals.agents ?? {})
      .map(([agentId, entry]): [string, readonly string[] | undefined] => [`principals.agents.${agentId}.slackUsers`, entry?.slackUsers]),
    ['approvals.slackApprovers', approvals.slackApprovers],
    ...Object.entries(approvals.agents ?? {})
      .map(([agentId, entry]): [string, readonly string[] | undefined] => [`approvals.agents.${agentId}.slackApprovers`, entry?.slackApprovers]),
  ];
  const lines: string[] = [];
  for (const [key, entries] of lists) {
    const unmatchable = (entries ?? []).filter((entry) => !isSlackMemberId(entry));
    if (unmatchable.length > 0) {
      // Quoted, so a stray space shows and a control character is escaped
      // rather than written to the terminal.
      const quoted = unmatchable.map((entry) => JSON.stringify(entry));
      const named = quoted.length === 1 ? quoted[0] : `${quoted.slice(0, -1).join(', ')} and ${quoted.at(-1)}`;
      lines.push(
        `${key} lists ${named}, which `
        + `${unmatchable.length === 1 ? 'is not a Slack member ID, so it matches' : 'are not Slack member IDs, so they match'} nobody. `
        + 'Use member IDs, which look like U0123ABCD (in Slack: their profile → ⋯ → Copy member ID).',
      );
    }
  }
  return lines;
};

/**
 * The review posture's own startup lines: which served agents are on it,
 * with the reviewer's model and whether it is shadow; which of them have
 * no approver to ask (headless), so an ask is a refusal nobody meets at
 * 3am by surprise; and that rules are ignored for agents not on it.
 * Nothing when no agent is on review and none has rules.
 */
export const describeReviewPosture = (
  approvals: ApprovalsConfig,
  mode: 'headless' | 'remote',
  servedAgentIds: readonly string[],
): string[] => {
  const resolved = servedAgentIds.map((agentId) => [agentId, resolveAgentApprovals(approvals, agentId)] as const);
  const reviewing = resolved.filter(([, agent]) => agent.posture === 'review');
  const lines: string[] = [];
  if (reviewing.length > 0) {
    lines.push(`posture review for ${reviewing.map(([agentId, agent]) => {
      const model = agent.review?.model !== undefined ? `model ${agent.review.model}` : 'the agent\'s own model';
      return `${agentId} (${model}${agent.review?.shadow === true ? ', shadow: reviewed and logged, never enforced' : ''})`;
    }).join(', ')}`);
    const enforced = reviewing.filter(([, agent]) => agent.review?.shadow !== true).map(([agentId]) => agentId);
    if (mode === 'headless' && enforced.length > 0) {
      lines.push(`review asks are refused for ${enforced.join(', ')}: no approver (headless)`);
    }
  }
  const ignored = resolved.filter(([, agent]) => agent.posture !== 'review' && (agent.rules ?? []).length > 0).map(([agentId]) => agentId);
  if (ignored.length > 0) {
    lines.push(`approvals.rules are ignored for ${ignored.join(', ')}: they apply only under posture review`);
  }
  return lines;
};

/** One line saying whose messages arrive as the operator's, per Slack agent. */
export const describePrincipals = (principals: PrincipalsConfig, agentIds: string[]): string => {
  const covered = agentIds.filter((agentId) => (resolveAgentPrincipals(principals, agentId).slackUsers ?? []).length > 0);
  // Which agents refuse the unlisted outright, so an operator reading the
  // startup line knows whether the list is a label or a door. Worked out
  // before the no-list case: a closed agent with nobody listed refuses
  // everyone, which is a valid configuration and the opposite of "every
  // sender is unknown".
  const closed = agentIds.filter((agentId) => resolveAgentPrincipals(principals, agentId).admit === 'principals');
  const door = closed.length === 0
    ? '; every agent still admits unlisted senders as unknown (principals.admit: "principals" refuses them)'
    : closed.length === agentIds.length
      ? '; unlisted senders are refused'
      : `; unlisted senders are refused by ${closed.join(', ')} and admitted as unknown by the rest`;
  if (covered.length === 0) {
    return closed.length === 0
      ? 'no principals configured, so every Slack sender is unknown and every fact written in Slack carries that label — set principals.slackUsers in ~/.stratus/config.json'
      // Codex P2 4310107914: a refused sender never becomes a turn and never
      // gets a trust label, so only the agents that admit them may call
      // their senders unknown.
      : `no principals listed, so every Slack sender is refused${
        closed.length === agentIds.length
          ? ''
          : ` by ${closed.join(', ')} and unknown to ${agentIds.filter((agentId) => !closed.includes(agentId)).join(', ')}`
      } — nobody at all can talk to ${closed.join(', ')} until ${listKeyFor(principals, closed)} names someone`;
  }
  // An uncovered agent's senders are all unknown only if it admits them: a
  // closed agent with nobody listed refuses everyone, and saying its
  // senders are "all unknown" and then "refused" in one line is a summary
  // that contradicts itself about the one thing it exists to say.
  const uncovered = agentIds.filter((agentId) => !covered.includes(agentId));
  const uncoveredOpen = uncovered.filter((agentId) => !closed.includes(agentId));
  const uncoveredClosed = uncovered.filter((agentId) => closed.includes(agentId));
  return `principals set for ${covered.join(', ')}`
    + (uncoveredOpen.length > 0 ? `; none for ${uncoveredOpen.join(', ')}, whose Slack senders are all unknown` : '')
    + (uncoveredClosed.length > 0
      ? `; none for ${uncoveredClosed.join(', ')}, who refuse every sender until ${listKeyFor(principals, uncoveredClosed)} names someone`
      : '')
    + door;
};

/**
 * Which of these agents the Slack adapter would actually ask about, and
 * which it would decline for. Separated from the sentence below because
 * two callers need the *answer* and only one needs it as prose: a summary
 * that says a call "asks in Slack" must not say it about an agent the
 * adapter denies on arrival.
 */
const classifyApprovers = (
  approvals: ApprovalsConfig,
  agentIds: string[],
): { covered: string[]; uncovered: string[] } => {
  const covered = agentIds.filter((agentId) => (resolveAgentApprovals(approvals, agentId).slackApprovers ?? []).length > 0);
  return { covered, uncovered: agentIds.filter((agentId) => !covered.includes(agentId)) };
};

/**
 * Which calls reach the approval path for these agents (every configured
 * one when none is named): gated ones when all are guarded, dangerous ones
 * when all are open with no external-content gate, and otherwise (mixed, or
 * an open agent whose `externalContent: "gate"` sends gated calls back to
 * asking after external content) the calls that would ask.
 */
export const askingCalls = (approvals: ApprovalsConfig, agentIds: readonly string[]): { call: string; calls: string } => {
  const ids = agentIds.length > 0 ? agentIds : ['', ...Object.keys(approvals.agents ?? {})];
  const resolved = ids.map((agentId) => resolveAgentApprovals(approvals, agentId));
  const postures = new Set(resolved.map((agent) => agent.posture));
  if (!postures.has('open') && !postures.has('review')) {
    return { call: 'gated call', calls: 'gated calls' };
  }
  const externalGate = resolved.some((agent) => agent.posture === 'open' && agent.externalContent === 'gate');
  return postures.size === 1 && postures.has('open') && !externalGate
    ? { call: 'dangerous call', calls: 'dangerous calls' }
    : { call: 'call that would ask', calls: 'calls that would ask' };
};

/** The startup warning for served agents no running channel can ask for. */
export const describeUnreachable = (approvals: ApprovalsConfig, unreachable: readonly string[]): string =>
  `no channel can ask for ${unreachable.join(', ')}, so their ${askingCalls(approvals, unreachable).calls} will wait out the `
  + 'approval timeout and then be denied. Connect a Slack app for them, or run with --approvals headless.';

export const describeApprovers = (approvals: ApprovalsConfig, agentIds: string[]): string => {
  if (agentIds.length === 0) {
    return `but no channel is running to ask through, so ${askingCalls(approvals, agentIds).calls} will wait out the approval timeout and then be denied`;
  }
  const { covered, uncovered } = classifyApprovers(approvals, agentIds);
  if (covered.length === 0) {
    return `but no approvers are configured, so every ${askingCalls(approvals, agentIds).call} is denied on arrival`;
  }
  return uncovered.length === 0
    ? `approvers set for ${covered.join(', ')}`
    : `approvers set for ${covered.join(', ')}; none for ${uncovered.join(', ')}, whose calls are denied on arrival`;
};

/**
 * The served agents Slack cannot ask for that a plugin's channel carries,
 * each with the kinds of channel it is on, in roster order. A plugin
 * channel may put a parked call to a person by itself (plugin-photon texts
 * approvers a code), and only that plugin knows whether it does, so these
 * agents are not ones "no channel can ask for".
 */
export const agentsOnPluginChannels = (
  plugins: ReadonlyArray<{ channels?: ReadonlyArray<{ kind: string; agents: readonly string[] }> }>,
  served: readonly string[],
  askable: readonly string[],
): Map<string, string[]> => {
  const carried = new Map<string, string[]>();
  for (const agentId of served) {
    if (askable.includes(agentId)) {
      continue;
    }
    const kinds = [...new Set(plugins.flatMap((plugin) => (plugin.channels ?? [])
      .filter((channel) => channel.agents.includes(agentId))
      .map((channel) => channel.kind)))];
    if (kinds.length > 0) {
      carried.set(agentId, kinds);
    }
  }
  return carried;
};

/**
 * The remote-mode startup line, posture-aware: under the open posture only
 * dangerous calls (and, under `externalContent: "gate"`, gated calls in a
 * conversation that read external content) reach Slack, so it must not
 * promise that gated calls are parked.
 *
 * `onPluginChannels` is each served agent Slack cannot ask for that a
 * plugin's channel carries, with that channel's kinds. A plugin channel may
 * ask by itself (plugin-photon texts approvers a code), and nothing in the
 * channel contract says whether it does, so for those agents the line says
 * where they are and what follows if that channel does not ask, rather
 * than "asked in Slack" or "no channel is running".
 */
export const describeRemoteMode = (
  approvals: ApprovalsConfig,
  askable: string[],
  servedAgentIds?: readonly string[],
  onPluginChannels: ReadonlyMap<string, readonly string[]> = new Map(),
): string => {
  const top = resolveAgentApprovals(approvals, '').posture;
  const differing = Object.keys(approvals.agents ?? {})
    .filter((agentId) => servedAgentIds === undefined || servedAgentIds.includes(agentId))
    .filter((agentId) => resolveAgentApprovals(approvals, agentId).posture !== top);
  const elsewhere = [...onPluginChannels];
  const kinds = [...new Set(elsewhere.flatMap(([, agentKinds]) => agentKinds))];
  const asked = elsewhere.length === 0
    ? 'parked and asked in Slack'
    : `parked for ${[...(askable.length > 0 ? ['Slack'] : []), ...kinds].join(' or ')} to ask`;
  const pluginNote = elsewhere.length === 0
    ? ''
    : `${elsewhere.map(([agentId, agentKinds]) => `${agentId} is on ${agentKinds.join(' and ')}`).join(', ')}, not Slack, `
      + 'and a plugin channel asks only if it handles approvals itself; one that does not leaves '
      + `those ${askingCalls(approvals, elsewhere.map(([agentId]) => agentId)).calls} to wait out the approval timeout and then be denied`;
  const who = `(${[
    ...(elsewhere.length === 0 || askable.length > 0 ? [describeApprovers(approvals, askable)] : []),
    ...(pluginNote ? [pluginNote] : []),
  ].join('; ')})`;
  const postureOf = (agentId: string) => resolveAgentApprovals(approvals, agentId).posture;
  // Agents on the review posture park what a rule or the reviewer asks about.
  const reviewing = differing.filter((agentId) => postureOf(agentId) === 'review');
  const reviewNote = reviewing.length > 0 ? `; ${reviewing.join(', ')}'s calls the review asks about are parked too` : '';
  if (top === 'review') {
    const other = differing.filter((agentId) => postureOf(agentId) !== 'review');
    return `approvals: remote — calls the review asks about, and dangerous ones, are ${asked}, once each`
      + `${other.map((agentId) => `; ${agentId} is on posture ${postureOf(agentId)}`).join('')} ${who}`;
  }
  if (top === 'open') {
    const guardedIds = differing.filter((agentId) => postureOf(agentId) === 'guarded');
    const guarded = guardedIds.length > 0 ? `, except ${guardedIds.join(', ')}'s, whose gated calls are parked too` : '';
    return `approvals: remote — dangerous calls are ${asked}; gated ones run without asking under the open posture${externalGateNote(approvals, servedAgentIds)}${guarded}${reviewNote} ${who}`;
  }
  // "Only dangerous ones" holds only when no open agent gates on external
  // content; otherwise the note before it already says what else is parked.
  const gateNote = externalGateNote(approvals, servedAgentIds);
  const openIds = differing.filter((agentId) => postureOf(agentId) === 'open');
  const open = openIds.length > 0
    ? `, except ${openIds.join(', ')}'s, which run without asking${gateNote}${gateNote === '' ? ' (only dangerous ones are parked)' : ''}`
    : '';
  const reviewedInstead = reviewing.length > 0 ? `; ${reviewing.join(', ')}'s only when the review asks` : '';
  return `approvals: remote — gated calls are ${asked}${open}${reviewedInstead} ${who}`;
};

/**
 * The ways a gated call is already authorized before either mode's decision
 * is reached — the standing tool grants, the approved command scopes, the
 * approved sites, and a schedule's pre-authorized destination, in the order
 * `createPermissionPolicy` checks them.
 *
 * Written once because it is read twice: enumerating it separately per mode
 * is what left the destination path out of one of them and out of the other
 * entirely. It is prose about a rule `@stratusagent/permissions` owns, so
 * when that engine gains a path this string is what has to follow it.
 */
const ALREADY_AUTHORIZED = 'standing grants, approved command scopes and sites (stratus grants <agent>), '
  + 'and destinations pre-authorized with a schedule (stratus schedules)';

/**
 * The exception to "already-authorized ones still run", for the agents it
 * applies to: under `externalContent: "gate"`, a conversation that has read
 * a web page runs nothing on a grant. Without it, the line above would
 * promise unattended capability the engine withdraws the first time the
 * agent browses — and the operator who turned the gate on would read the
 * summary as saying it did nothing.
 *
 * The roster, when there is one, is who is asked about; without one, the
 * config's own keys are all there is to go on.
 */
const externalContentClause = (
  approvals: ApprovalsConfig,
  servedAgentIds: readonly string[] | undefined,
): string[] => {
  const gated = (agentId: string): boolean => resolveAgentApprovals(approvals, agentId).externalContent === 'gate';
  const exempt = Object.keys(approvals.agents ?? {}).filter((agentId) => !gated(agentId));
  const who = servedAgentIds === undefined
    ? approvals.externalContent === 'gate'
      ? exempt.length > 0 ? `every agent but ${exempt.join(', ')}` : 'every agent'
      : Object.keys(approvals.agents ?? {}).filter(gated).join(', ')
    : servedAgentIds.length > 0 && servedAgentIds.every(gated)
      ? 'every agent'
      : servedAgentIds.filter(gated).join(', ');
  return who === ''
    ? []
    : [`a conversation that has read external content runs nothing on a grant, for ${who} (approvals.externalContent)`];
};

/**
 * What a gated call would actually meet on this machine.
 *
 * The mode is not the answer on its own, in both directions. `headless`
 * refuses a gated call *last*: the engine checks the standing tool grants,
 * the approved command scopes, and the approved sites first, so an agent
 * that was ever told "always allow" runs that tool unattended for good
 * (`stratus grants <agent>` is what lists them). And `remote` only asks if
 * somebody can be asked — with no channel to render the request a gated
 * call waits out the timeout, and with no approver configured it is denied
 * on arrival, which is `headless` by another name.
 *
 * Stating either as "gated calls are refused" or "gated calls are asked in
 * Slack" would be wrong in exactly the configurations an operator runs this
 * command to understand.
 */
/**
 * Who can actually be asked, and what is missing for the rest. Split out of
 * the sentence below because two surfaces need the *answer*: `stratus
 * plugins` renders it as a paragraph, setup's Approvals row as a menu
 * summary, and a second hand-rolled copy of "who is askable" drifted from
 * this one within three PRs — stored tokens read as reachable agents when
 * the package was absent, when the agent had left the roster, and when the
 * only route left was the control API.
 */
export interface ApprovalReach {
  /** Tokens stored, package installed, agent still served. */
  askable: string[];
  /** Of those, the ones an approver is named for — the rest are denied on arrival. */
  covered: string[];
  /** Of those, the ones with no conversation to ask in for a turn that did not start in Slack. */
  noFallback: string[];
}

export const classifyApprovalReach = (
  approvals: ApprovalsConfig,
  channels: ChannelCredentials,
  servedAgentIds: readonly string[] | undefined,
  env: CliEnvironment,
): ApprovalReach => {
  // An adapter that is not installed renders nothing, so its stored tokens
  // are not a route — `runServe` starts without the Slack channel and says
  // so. Undefined served ids means the roster did not load, which is not
  // evidence that any token is orphaned.
  const stored = packageInstalled('@stratusagent/channel-slack', env)
    ? Object.keys(channels.slack ?? {})
    : [];
  const askable = servedAgentIds === undefined
    ? stored
    : stored.filter((agentId) => servedAgentIds.includes(agentId));
  const { covered } = classifyApprovers(approvals, askable);
  const noFallback = covered.filter((agentId) => resolveAgentApprovals(approvals, agentId).slackChannel === undefined);
  return { askable, covered, noFallback };
};

export const describeUnattendedReach = async (
  mode: 'headless' | 'remote',
  approvals: ApprovalsConfig,
  env: CliEnvironment,
  /**
   * The agents actually being served, or undefined when the roster did not
   * load. Stored Slack tokens outlive the agent they were stored for, and
   * the adapter skips an id the gateway is not serving — so a token with no
   * agent behind it must not read as somebody who can be asked.
   *
   * `runServe` prints its own line without this intersection, and is right
   * to: at startup the roster has not loaded yet. It reports the reverse
   * direction separately once it has one, warning about served agents no
   * channel can ask for. Here both are in view from the start.
   */
  servedAgentIds: readonly string[] | undefined,
  /**
   * Whether the control API would be serving. It is a second way to answer
   * a parked call — `GET /api/v1/approvals` lists them, `POST` settles one
   * — so an agent no Slack channel can ask for is not necessarily an agent
   * nobody can ask.
   */
  apiReachable: boolean,
): Promise<string> => {
  const channels = await loadChannelCredentials(env);
  return unattendedReachParts(mode, approvals, channels, servedAgentIds, apiReachable, env).join('; ');
};

/**
 * The clauses above, unjoined and without reading the filesystem, so a
 * caller holding unsaved state can render the same verdict. The first
 * element is always the verdict itself; the rest qualify it.
 *
 * Split out because setup's Approvals row wrote its own version of this
 * sentence, and every review round found it short a different clause the
 * daemon actually applies — the headless exceptions, an explicit
 * `timeoutMs: 0`, the control API on a mixed roster. There is one renderer
 * now; a menu that wants a shorter line takes fewer clauses, never
 * different words.
 */
/**
 * What reaches the approval path under the posture: gated calls when every
 * agent is guarded, dangerous ones when every agent is open (the open
 * posture runs gated calls before anything is asked), and, mixed, the calls
 * that would ask. With any agent open, the posture line follows the verdict
 * so the reader sees which agents run gated calls unasked.
 */
const postureReach = (
  approvals: ApprovalsConfig,
  mode: 'headless' | 'remote',
  servedAgentIds: readonly string[] | undefined,
): { call: string; calls: string; authorized: string; posture: string[] } => {
  // The served roster when it is known: an override left behind for an
  // agent no longer served changes nothing the daemon does.
  const agentIds = servedAgentIds ?? ['', ...Object.keys(approvals.agents ?? {})];
  const postures = new Set(agentIds.map((agentId) => resolveAgentApprovals(approvals, agentId).posture));
  if (!postures.has('open') && !postures.has('review')) {
    return { call: 'an uncovered gated call', calls: 'gated calls', authorized: ` Already-authorized ones still run: ${ALREADY_AUTHORIZED}`, posture: [] };
  }
  // No grant, scope, site or destination ever covers a dangerous call, so
  // the all-open line offers none of them, and the mixed one only for gated.
  const allOpen = postures.size === 1 && postures.has('open');
  return {
    call: allOpen ? 'an uncovered dangerous call' : 'an uncovered call that would ask',
    calls: allOpen ? 'dangerous calls' : 'calls that would ask',
    authorized: allOpen ? '' : ` Already-authorized gated calls still run: ${ALREADY_AUTHORIZED}`,
    posture: [describePosture(approvals, mode, servedAgentIds)],
  };
};

export const unattendedReachParts = (
  mode: 'headless' | 'remote',
  approvals: ApprovalsConfig,
  channels: ChannelCredentials,
  servedAgentIds: readonly string[] | undefined,
  apiReachable: boolean,
  env: CliEnvironment,
): string[] => {
  const reach = postureReach(approvals, mode, servedAgentIds);
  if (mode === 'headless') {
    return [
      `headless — ${reach.call} is refused${reach.authorized ? `.${reach.authorized}` : ''}`,
      ...reach.posture,
      ...externalContentClause(approvals, servedAgentIds),
    ];
  }
  // The same condition `runServe` reports at startup, through the same
  // helper: an agent is askable when its tokens are stored and something is
  // installed to render the request.
  const { askable, covered, noFallback } = classifyApprovalReach(approvals, channels, servedAgentIds, env);
  // Qualified the same way the headless line is: the engine allows an
  // already-authorized call before it asks anyone, so an unqualified "asks
  // in Slack" hides unattended capability in precisely the configuration
  // where Slack is set up correctly.
  //
  // The *verdict* is composed with the control API in view rather than
  // corrected afterwards. `describeApprovers` answers a Slack question and
  // is right to — `runServe` asks it before anything else is known — but
  // its no-channel and no-approver answers both end in "denied", which is
  // false wherever `POST /api/v1/approvals` can settle the call. Appending
  // the API as a later clause left the two halves contradicting each other.
  const slack = describeApprovers(approvals, askable);
  // An explicit `timeoutMs: 0` is documented as "wait indefinitely", and
  // the gateway arms no timer for it — so a call nobody answers is not
  // eventually denied, it is parked for the life of the daemon. Promising
  // a denial understates that, and holding a turn open forever is the more
  // alarming outcome to leave unsaid.
  const expires = approvals.timeoutMs !== 0;
  const unanswered = expires ? 'before the timeout denies it' : 'and nothing else will — this daemon\'s approval timeout is 0, so it parks indefinitely';
  // Three verdicts, selected by what can actually receive the request.
  //
  // With nobody askable there is no Slack adapter in the picture at all,
  // so neither of the first two may say the call "asks in Slack" —
  // appending `describeApprovers` to that phrasing produced a sentence
  // that asked Slack and then said no Slack was running.
  //
  // The control API is offered only where Slack leaves a request parked.
  // The Slack adapter handles the same event synchronously and *denies*
  // when an agent has no approvers or no conversation to ask in, so for an
  // agent it covers there is nothing left for an API client to answer.
  // That is only true of agents it covers: one with no tokens at all
  // reaches no adapter, and its request stays parked.
  const verdict = (): string => {
    if (askable.length === 0) {
      return apiReachable
        ? `remote — ${reach.call} parks with no Slack channel to ask through, so the control API is the only way to answer it ${unanswered}`
        : `remote — ${reach.call} parks with no channel to ask through and no control API to answer it, so it `
          + (expires
            ? 'waits out the approval timeout and is denied'
            : 'is never answered: this daemon\'s approval timeout is 0, so it parks indefinitely');
    }
    // "Parks and asks" is false for an agent the adapter declines: with no
    // approvers configured it calls `resolveApproval(deny)` synchronously
    // (channel-slack decline()), so nothing parks and nobody is asked.
    // Same defect as the branch above, one case over — found by auditing
    // the rest of this function after that one, not by review.
    if (covered.length === 0) {
      return `remote — ${reach.call} reaches Slack and is denied on arrival, because no approvers are configured`;
    }
    return `remote — ${reach.call} parks and asks in Slack, ${slack}`;
  };
  const parts = [verdict(), ...reach.posture];
  // The reverse of a stale token, and the failure that actually bites: an
  // agent the daemon serves that no channel can ask for parks its gated
  // calls until the timeout denies them. `runServe` warns about exactly
  // this once its roster loads; the difference here is only that both
  // halves are in view from the start.
  //
  // Named only when *some* agent is askable: with none, the verdict above
  // has already said no Slack channel is running at all, and listing every
  // served agent under it repeats that in more words.
  const unreachable = askable.length === 0
    ? []
    : (servedAgentIds ?? []).filter((agentId) => !askable.includes(agentId));
  if (unreachable.length > 0) {
    // Slack is not the only way to answer. `GET /api/v1/approvals` lists
    // what is parked and `POST` settles it, so with the control API up
    // these calls wait for a client rather than for the timeout — a very
    // different thing to tell an operator.
    parts.push(apiReachable
      ? `no Slack channel can ask for ${unreachable.join(', ')}, so their ${reach.calls} park until the control `
        + `API answers them${expires ? ' or the timeout denies them' : ' — with a timeout of 0, nothing else ever will'}`
      : `no channel can ask for ${unreachable.join(', ')}, so their ${reach.calls} `
        + (expires ? 'wait out the timeout and are denied' : 'park indefinitely: this daemon\'s approval timeout is 0'));
  }
  // Stored tokens are a *configured* route, not a live one. The adapter
  // pushes a connection only after `auth.test()` and `socket.start()` both
  // succeed, and `renderApprovalRequest` denies undeliverable for a
  // configured agent with no live connection — so a revoked token or a
  // dead app token turns "asks in Slack" into "denies on arrival". This
  // command reads config and manifests by design and starts no daemon, so
  // it cannot know which; saying so is the only honest option, and the
  // daemon log is where the answer actually is (`warn` writes there, so
  // `slack: could not connect <agent>` is in `stratus logs`).
  if (covered.length > 0) {
    parts.push('whether those apps are connected is not something this command can see — it reads config, '
      + 'and one whose token no longer authenticates denies its gated calls instead of asking; '
      + '`stratus logs` shows which came up');
  }
  // Approvers with nowhere to be asked outside their own thread. A turn
  // that did not start in Slack — the API, the dashboard, a delegation —
  // reaches the adapter with no destination and is denied undeliverable
  // (a schedule's firing is asked in the destination it reports to),
  // so "approvers set" is only half an answer without a fallback channel.
  if (noFallback.length > 0) {
    parts.push(`${noFallback.join(', ')} ${noFallback.length === 1 ? 'has' : 'have'} no slackChannel, `
      + 'so only turns already in Slack and schedules that report to Slack can be asked');
  }
  // What an "always allow" answer persists depends on what the call names,
  // and mostly it is not the session: `createPermissionPolicy` maps an
  // unscoped gated tool to a standing grant that outlives every restart,
  // a command to a scope, a click to a site, and only a schedule's
  // destination to the session. Saying "for the rest of its session" flat
  // understated durable unattended access, which is the wrong direction to
  // be wrong about approvals in.
  // The session case is a call scoped by *destination*, which an ordinary
  // outbound `message.send` is — not only a scheduled one. Naming the
  // schedule alone read as though the everyday case were durable.
  parts.push('an "always allow" answer persists — a standing grant for an unscoped tool, a command scope, '
    + 'or a site, all until revoked; only a call scoped by destination, such as message.send, '
    + 'lasts just the session');
  parts.push(...externalContentClause(approvals, servedAgentIds));
  return parts;
};
