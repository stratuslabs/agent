import { resolveToolActivity, type EventBus, type StratusEvent, type Tool } from '@stratusagent/core';

// The activity feed: `session.activity`, the one event a channel reads to
// show what an agent is doing in plain words. Every channel already got
// `tool.called` for its own session, and each put the tool's name into
// words its own way (a raw name in a Slack status, a name table in a
// voice plugin), and none of them heard a background task, whose calls run
// on the worker's session: the conversation went quiet exactly while the
// longest work ran. So the words come from the tool (`Tool.activity`) and
// the gateway, which holds the task links, sends them to the conversation.

/** What the feed reads from the gateway it runs in. */
export interface ActivityFeedDeps {
  bus: EventBus;
  /** The registered tool of that name, for its words. */
  toolNamed: (name: string) => Pick<Tool, 'activity'> | undefined;
  /** The agent whose turn is running on this session, or undefined when none is. */
  turnAgentOf: (sessionId: string) => string | undefined;
  /** A reviewer call or memory pass: model calls made for an agent, not conversations. */
  isSideRun: (sessionId: string) => boolean;
}

/** A running task's worker, by its session: where its calls are also told. */
interface TaskLink {
  /** The conversation that started the task. */
  origin: string;
  /** That conversation's agent. */
  agentId: string;
  taskId: string;
  workerAgentId: string;
}

type ActivityEvent = Extract<StratusEvent, { type: 'session.activity' }>;

/**
 * Subscribe the feed to the bus. Returns the unsubscribe.
 *
 * The task links come from `task.started` and the task's end, not from the
 * task table: a worker never runs past the process that started it (a
 * restart settles it as cut off and never continues it), so a link a
 * restart lost has no calls left to forward.
 */
export const startActivityFeed = (deps: ActivityFeedDeps): (() => void) => {
  const links = new Map<string, TaskLink>();
  /** The words last sent to each conversation, so a run of one tool is one event. */
  const said = new Map<string, string>();

  const send = async (event: ActivityEvent): Promise<void> => {
    if (said.get(event.sessionId) === event.activity) {
      return;
    }
    said.set(event.sessionId, event.activity);
    await deps.bus.emit(event);
  };

  return deps.bus.subscribe(async (event: StratusEvent) => {
    switch (event.type) {
      case 'task.started':
        links.set(event.workerSessionId, {
          origin: event.sessionId,
          agentId: event.agentId,
          taskId: event.taskId,
          workerAgentId: event.workerAgentId,
        });
        said.delete(event.sessionId);
        return;
      case 'task.completed':
      case 'task.failed':
      case 'task.cancelled':
      case 'task.interrupted':
        links.delete(event.workerSessionId);
        said.delete(event.sessionId);
        return;
      // A turn starting or ending starts the words over: a channel clears
      // its status with the reply, and the next call should be heard even
      // when it is the same tool as the last.
      case 'session.updated':
      case 'session.completed':
      case 'session.failed':
        said.delete(event.sessionId);
        return;
      case 'tool.called': {
        if (deps.isSideRun(event.sessionId)) {
          return;
        }
        const { toolName } = event.call;
        const activity = resolveToolActivity(deps.toolNamed(toolName), toolName);
        const own = deps.turnAgentOf(event.sessionId);
        if (own !== undefined) {
          await send({ type: 'session.activity', sessionId: event.sessionId, agentId: own, activity, toolName });
        }
        // Up the chain of tasks: a task's worker that started a task of its
        // own is itself told, and so is the conversation that started it.
        const caller = own ?? links.get(event.sessionId)?.workerAgentId;
        const seen = new Set<string>([event.sessionId]);
        let link = links.get(event.sessionId);
        while (link !== undefined && !seen.has(link.origin)) {
          seen.add(link.origin);
          await send({
            type: 'session.activity',
            sessionId: link.origin,
            agentId: link.agentId,
            activity,
            toolName,
            taskId: link.taskId,
            ...(caller !== undefined && caller !== link.agentId ? { workerAgentId: caller } : {}),
          });
          link = links.get(link.origin);
        }
        return;
      }
      default:
        return;
    }
  });
};
