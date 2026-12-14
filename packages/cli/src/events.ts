import { escapeControlCharacters, memorySupersededIds, type StratusEvent } from '@stratusagent/core';
import { FORGET_TOOL_NAME, MEMORY_TOOL_NAME, PIN_TOOL_NAME } from '@stratusagent/agents';

/**
 * The console's line for an event, or null for one it doesn't show.
 * `run`, `chat` and `serve --events` print it to a terminal, and it carries
 * text nobody at that terminal wrote: a provider's error, a tool name a
 * model produced. Every control character in it is spelled out, so none of
 * it can retitle the terminal, hide what follows, or start a line of its own.
 */
export const formatEvent = (event: StratusEvent): string | null => {
  const line = eventLine(event);
  return line === null ? null : escapeControlCharacters(line);
};

const eventLine = (event: StratusEvent): string | null => {
  switch (event.type) {
    case 'session.created':
      return `• session.created ${event.sessionId}`;
    case 'session.updated':
      return `• session.updated ${event.status}`;
    case 'session.observed':
      return `• session.observed ${event.sessionId}`;
    case 'provider.response':
      return `• provider.response ${event.parts.length} part(s)`;
    case 'tool.called':
      return `• tool.called ${event.call.toolName}`;
    case 'tool.completed':
      return `• tool.completed ${event.result.toolName} ok=${String(event.result.ok)}`;
    case 'tool.denied':
      return `• tool.denied ${event.call.toolName}`;
    case 'permission.decided': {
      // A shadow decision changed nothing: the call ran, and the real
      // decision has its own line. So it says what it would have done,
      // never that the call was refused.
      const outcome = event.allowed ? 'allowed' : 'refused';
      const review = event.verdict === undefined
        ? ''
        : `, ${event.verdict}${event.reviewCode === undefined ? '' : `: ${event.reviewCode}`}`;
      return `• permission.decided ${event.toolName} ${event.shadow === true ? `would be ${outcome}` : outcome} (${event.layer}${review})`;
    }
    case 'tool.approval-requested':
      return `• tool.approval-requested ${event.call.toolName} (${event.risk}) for ${event.agentId}${event.taskId !== undefined ? `, task ${event.taskId}` : ''}`;
    case 'tool.approval-resolved':
      return `• tool.approval-resolved ${event.answer} (${event.reason})${event.actor ? ` by ${event.actor}` : ''}`;
    case 'credential.requested':
      return `• credential.requested ${event.name} (${event.scope}) for ${event.agentId}${event.via === 'link' ? ' by link' : ''}`;
    case 'credential.provided':
      return `• credential.provided ${event.name} (${event.scope}) for ${event.agentId}${event.actor ? ` by ${event.actor}` : ''}`
        + (event.grantError !== undefined ? ' — stored, not granted' : '');
    case 'session.completed':
      return `• session.completed ${event.sessionId}`;
    case 'session.failed':
      return `• session.failed ${event.error}`;
    case 'session.tainted':
      return `• session.tainted ${event.trust} (${event.source})`;
    case 'session.context-trimmed':
      return `• session.context-trimmed dropped=${event.droppedMessages} floor=${event.floor}${event.summarized === undefined ? '' : ` summarized=${event.summarized}`}`;
    case 'session.continued':
      return `• session.continued #${event.continuation} (+${event.turns} turns)`;
    case 'session.stopped-early':
      return `• session.stopped-early ${event.reason} after ${event.continuations} continuation${event.continuations === 1 ? '' : 's'}`;
    case 'task.started':
    case 'task.waiting-approval':
    case 'task.completed':
    case 'task.failed':
    case 'task.cancelled':
    case 'task.interrupted':
      return `• ${event.type} ${event.taskId} (${event.agentId}${event.workerAgentId === event.agentId ? '' : ` → ${event.workerAgentId}`})`;
    default:
      return null;
  }
};

/** How long one turn took, as the log's completion line carries it. */
export interface TurnTiming {
  /** From the turn's first `running` to its end, wall clock. */
  turnMs: number;
  /** Tool calls the turn made, denied ones included. */
  toolCalls: number;
  /** Time parked on a person (an approval), part of `turnMs`; only when there was some. */
  waitedMs?: number;
}

/**
 * Times each session's turn from the bus, for the log: where an agent's
 * reply time goes, without a word of what was said. A turn runs from the
 * session's first `running` to its `session.completed` or `session.failed`.
 * Time a call spent waiting on a person counts apart, from
 * `tool.approval-requested` to `tool.approval-resolved` (the status the
 * runner saves while parked is never announced), since a person, not the
 * agent, held it. Tool calls rather than model steps are counted, because
 * a provider that hosts its own loop reports one response per turn.
 *
 * `observe` returns the timing on the event that ends a turn, else
 * undefined. A turn a restarted daemon picked back up (`resumed`) gets no
 * timing rather than one measured from the restart.
 */
export const createTurnClock = () => {
  const turns = new Map<string, { startedAt: number; toolCalls: number; waitedMs: number; waiting: Set<string>; parkedAt: number | undefined }>();
  return {
    observe(event: StratusEvent, now: number): TurnTiming | undefined {
      const turn = turns.get(event.sessionId);
      switch (event.type) {
        case 'session.updated':
          if (event.status === 'running' && !turn && event.resumed !== true) {
            turns.set(event.sessionId, { startedAt: now, toolCalls: 0, waitedMs: 0, waiting: new Set(), parkedAt: undefined });
          }
          return undefined;
        case 'tool.called':
        case 'tool.denied':
          if (turn) turn.toolCalls += 1;
          return undefined;
        case 'tool.approval-requested':
          if (turn) {
            if (turn.waiting.size === 0) turn.parkedAt = now;
            turn.waiting.add(event.requestId);
          }
          return undefined;
        case 'tool.approval-resolved':
          if (turn && turn.waiting.delete(event.requestId) && turn.waiting.size === 0 && turn.parkedAt !== undefined) {
            turn.waitedMs += now - turn.parkedAt;
            turn.parkedAt = undefined;
          }
          return undefined;
        case 'session.completed':
        case 'session.failed': {
          if (!turn) return undefined;
          turns.delete(event.sessionId);
          const waitedMs = turn.waitedMs + (turn.parkedAt !== undefined ? now - turn.parkedAt : 0);
          return { turnMs: now - turn.startedAt, toolCalls: turn.toolCalls, ...(waitedMs > 0 ? { waitedMs } : {}) };
        }
        default:
          return undefined;
      }
    },
  };
};

/**
 * The fields worth keeping per event type. Tool inputs and message text
 * are deliberately excluded: the log is a trace of what happened, not a
 * second copy of the transcript.
 *
 * The approval pair is the one place the trace carries a person's id, and
 * it earns it: `always` widens what an agent may do unattended for the rest
 * of the session, and "who decided that" is unanswerable afterwards from
 * anything else. The refusal path is warned about by `onDecision`, but an
 * *approval* produces no warning at all — without these two records a
 * granted permission leaves no trace whatsoever. Still no tool input: what
 * was asked is here, what it was asked with is not.
 */
export const eventDetail = (event: StratusEvent): Record<string, unknown> | undefined => {
  switch (event.type) {
    case 'session.updated':
      return { status: event.status };
    case 'provider.response':
      return { parts: event.parts.length };
    case 'tool.called':
    case 'tool.denied':
      return { tool: event.call.toolName };
    case 'tool.completed': {
      // A memory write, retirement, supersession, or pin names the entry it
      // touched — the id is a reference, not content, and "when did the
      // agent learn, drop, replace, or pin this" is unanswerable later
      // without it. The fact itself stays out of the trace, like every
      // other tool input and output.
      const output = event.result.output;
      const fields = (event.result.toolName === MEMORY_TOOL_NAME || event.result.toolName === FORGET_TOOL_NAME
        || event.result.toolName === PIN_TOOL_NAME)
        && event.result.ok && typeof output === 'object' && output !== null && !Array.isArray(output)
        ? output
        : undefined;
      const entry = typeof fields?.id === 'string' ? fields.id : undefined;
      // One id, or a merge's list of them: references either way.
      const supersededIds = fields !== undefined ? memorySupersededIds(fields) : [];
      const supersedes = supersededIds.length > 1 ? supersededIds : supersededIds[0];
      const pinned = event.result.toolName === PIN_TOOL_NAME && typeof fields?.pinned === 'boolean'
        ? fields.pinned
        : undefined;
      return {
        tool: event.result.toolName,
        ok: event.result.ok,
        ...(entry !== undefined ? { entry } : {}),
        ...(supersedes !== undefined ? { supersedes } : {}),
        ...(pinned !== undefined ? { pinned } : {}),
      };
    }
    // One line per decision with fixed fields, which is what a script
    // counts. Not the reason: it is prose a policy wrote, and the refusal
    // warning already carries it for the calls a person needs to read.
    case 'permission.decided':
      return {
        tool: event.toolName,
        callId: event.callId,
        risk: event.risk,
        allowed: event.allowed,
        layer: event.layer,
        ...(event.verdict === undefined ? {} : { verdict: event.verdict }),
        ...(event.reviewCode === undefined ? {} : { code: event.reviewCode }),
        ...(event.shadow === true ? { shadow: true } : {}),
      };
    case 'tool.approval-requested':
      return { tool: event.call.toolName, risk: event.risk, requestId: event.requestId, ...(event.taskId !== undefined ? { taskId: event.taskId } : {}) };
    case 'tool.approval-resolved':
      return {
        requestId: event.requestId,
        answer: event.answer,
        reason: event.reason,
        ...(event.actor ? { actor: event.actor } : {}),
      };
    // A credential's name and whose it is, and who provided it — the same
    // reason the approval pair names its actor: a key added from a chat is
    // a change to what an agent can do, and "who did that" has no other
    // record. The agent's reason is its own text and stays out; the value
    // never reaches the bus at all.
    case 'credential.requested':
      return { name: event.name, scope: event.scope, requestId: event.requestId, ...(event.via !== undefined ? { via: event.via } : {}) };
    case 'credential.provided':
      return {
        name: event.name,
        scope: event.scope,
        requestId: event.requestId,
        ...(event.actor ? { actor: event.actor } : {}),
        ...(event.grantError !== undefined ? { grantError: event.grantError } : {}),
      };
    case 'session.failed':
      return { error: event.error };
    case 'session.tainted':
      // The label and what lowered it — a tool's name, or `memory`,
      // `sender`, `legacy`. Never the content that did: same rule as every
      // other event here.
      return { trust: event.trust, source: event.source };
    case 'session.context-trimmed':
      // Counts, never the messages: the conversation that fell out of the
      // window is exactly the kind of thing the log does not carry.
      return {
        droppedMessages: event.droppedMessages,
        floor: event.floor,
        ...(event.summarized === undefined ? {} : { summarized: event.summarized }),
      };
    case 'session.continued':
      return { continuation: event.continuation, turns: event.turns };
    case 'session.stopped-early':
      // Why and how far, never the wrap-up's words: that is the reply.
      return { reason: event.reason, continuations: event.continuations };
    case 'task.started':
    case 'task.waiting-approval':
    case 'task.completed':
    case 'task.failed':
    case 'task.cancelled':
    case 'task.interrupted':
      // The ids that tie the task to its worker session; the record's own
      // session and agent are the conversation and agent that started it.
      // Never what it was asked or answered.
      return { taskId: event.taskId, workerSessionId: event.workerSessionId, workerAgentId: event.workerAgentId };
    case 'session.activity':
      // The tool's own fixed words, never anything from the call.
      return {
        tool: event.toolName,
        activity: event.activity,
        ...(event.taskId !== undefined ? { taskId: event.taskId } : {}),
        ...(event.workerAgentId !== undefined ? { workerAgentId: event.workerAgentId } : {}),
      };
    default:
      return undefined;
  }
};
