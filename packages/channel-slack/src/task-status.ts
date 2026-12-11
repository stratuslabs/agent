/*
 * What a conversation's background task is doing, in that conversation's
 * Slack status, once the turn that started it has replied.
 *
 * A turn's own status belongs to its renderer, and ends with its reply.
 * A task outlives that turn, and its calls run on the worker's session,
 * so the gateway tells the conversation that started it what they are
 * (`session.activity` with a `taskId`). Between turns nothing else owns
 * the conversation's status, so the words go there, through the same
 * status call, and come down when the conversation's last task ends.
 * Never a message per step: the status is the only thing set.
 *
 * Kept in memory only. A task never runs past the process that started
 * it (a restart settles it as cut off), so a status this lost has no
 * calls left to show.
 */
import type { StratusEvent } from '@stratusagent/core';

import type { SlackWebLike } from './index.ts';
import { activityStatus, loadingMessage, STATUS_REFRESH_MS } from './reply.ts';

/** Where a conversation's status is shown: the agent's app, and the key a turn's status used. */
export interface StatusTarget {
  web: SlackWebLike;
  channel: string;
  /** The thread the status is keyed to: a DM's is the message it answers. */
  thread: string;
  /** Whether a refused status has been said for this app yet: shared with its renderers. */
  warned: { value: boolean };
}

export interface TaskStatusDeps {
  warn: (line: string) => void;
  /** Whether a turn on this conversation is running in a renderer, which owns the status until it has posted. */
  turnShowing: (sessionId: string) => boolean;
  /** Where the renderer at the head of this conversation shows its status, when one is there. */
  headTarget: (sessionId: string) => StatusTarget | undefined;
  /** How often a shown status is set again. Slack drops one after two minutes with no message. */
  refreshMs?: number;
}

type TaskActivity = Extract<StratusEvent, { type: 'session.activity' }>;

interface Entry {
  /** The conversation's tasks still running. */
  tasks: Set<string>;
  target?: StatusTarget;
  /** The newest words from any of them. */
  words?: string;
  /** Where the words are showing, while they are. */
  shown?: StatusTarget | undefined;
  timer?: NodeJS.Timeout | undefined;
}

export interface TaskStatus {
  /** A task this conversation started is running. */
  started(sessionId: string, taskId: string): void;
  /** One of its tasks called a tool: `session.activity` with a `taskId`. */
  activity(event: TaskActivity): void;
  /** One of its tasks ended, however it did. */
  ended(sessionId: string, taskId: string): void;
  /** A turn on the conversation began in a renderer, which shows its own status at `target`. */
  turnBegan(sessionId: string, target: StatusTarget | undefined): void;
  /** That turn has posted everything it will: the conversation's status is free again. */
  turnPosted(sessionId: string, target: StatusTarget | undefined): void;
  /** The app posted into a thread, which takes its status there down. */
  appPosted(web: SlackWebLike, channel: string, thread: string): void;
  /** Take down every status still showing and stop. */
  stop(): Promise<void>;
}

const sameKey = (a: StatusTarget, b: StatusTarget): boolean =>
  a.web === b.web && a.channel === b.channel && a.thread === b.thread;

export const createTaskStatus = (deps: TaskStatusDeps): TaskStatus => {
  const refreshMs = deps.refreshMs ?? STATUS_REFRESH_MS;
  const entries = new Map<string, Entry>();
  /** Status calls not yet settled, so `stop` can wait for its clears. */
  const pending = new Set<Promise<void>>();
  /** Calls in the order they were made, so the last one Slack applies is the last one sent. */
  let chain: Promise<void> = Promise.resolve();
  let stopped = false;

  const send = (target: StatusTarget, status: string): void => {
    const setStatus = target.web.assistant?.threads.setStatus;
    if (!setStatus) {
      return;
    }
    const loading = loadingMessage(status);
    const call = chain
      .then(() => setStatus.call(target.web.assistant?.threads, {
        channel_id: target.channel,
        thread_ts: target.thread,
        status,
        ...(loading ? { loading_messages: [loading] } : {}),
      }))
      .then(() => undefined, (error: unknown) => {
        // Said once per app, as a turn's own refused status is: the
        // conversation still gets the task's outcome, just without this.
        if (!target.warned.value) {
          target.warned.value = true;
          deps.warn(
            `slack: could not show a loading status (${error instanceof Error ? error.message : String(error)}); `
            + 'replies still post when they are ready, without one',
          );
        }
      });
    chain = call;
    pending.add(call);
    void call.finally(() => pending.delete(call));
  };

  const stopTimer = (entry: Entry): void => {
    if (entry.timer) {
      clearInterval(entry.timer);
      entry.timer = undefined;
    }
  };

  /** Stop showing. Cleared only when asked: a turn that took the status over is showing its own under the same key. */
  const hide = (entry: Entry, clear: boolean): void => {
    stopTimer(entry);
    if (clear && entry.shown) {
      send(entry.shown, '');
    }
    entry.shown = undefined;
  };

  const show = (sessionId: string, entry: Entry): void => {
    if (stopped || entry.words === undefined || entry.target === undefined || deps.turnShowing(sessionId)) {
      return;
    }
    const target = entry.target;
    if (entry.shown && !sameKey(entry.shown, target)) {
      send(entry.shown, '');
    }
    entry.shown = target;
    send(target, activityStatus(entry.words));
    if (!entry.timer) {
      entry.timer = setInterval(() => {
        if (deps.turnShowing(sessionId)) {
          // A turn began without a word here: it owns the status now.
          hide(entry, false);
          return;
        }
        if (entry.shown && entry.words !== undefined) {
          send(entry.shown, activityStatus(entry.words));
        }
      }, refreshMs);
      entry.timer.unref?.();
    }
  };

  const entryFor = (sessionId: string, taskId: string): Entry | undefined => {
    if (stopped) {
      return undefined;
    }
    let entry = entries.get(sessionId);
    if (!entry) {
      entry = { tasks: new Set() };
      const target = deps.headTarget(sessionId);
      if (target) {
        entry.target = target;
      }
      entries.set(sessionId, entry);
    }
    entry.tasks.add(taskId);
    return entry;
  };

  return {
    started(sessionId, taskId) {
      entryFor(sessionId, taskId);
    },

    activity(event) {
      if (event.taskId === undefined) {
        return;
      }
      const entry = entryFor(event.sessionId, event.taskId);
      if (!entry || entry.words === event.activity && entry.shown) {
        return;
      }
      entry.words = event.activity;
      show(event.sessionId, entry);
    },

    ended(sessionId, taskId) {
      const entry = entries.get(sessionId);
      if (!entry || !entry.tasks.delete(taskId) || entry.tasks.size > 0) {
        return;
      }
      hide(entry, true);
      entries.delete(sessionId);
    },

    turnBegan(sessionId, target) {
      const entry = entries.get(sessionId);
      if (!entry) {
        return;
      }
      // The turn shows its own status from now on. Under the same key it
      // overwrites this one, and a clear sent now could land after it; a
      // DM's next message is a key of its own, and the old one would
      // otherwise stand until Slack's timeout.
      hide(entry, entry.shown !== undefined && target !== undefined && !sameKey(entry.shown, target));
      if (target) {
        entry.target = target;
      }
    },

    turnPosted(sessionId, target) {
      const entry = entries.get(sessionId);
      if (!entry) {
        return;
      }
      if (target) {
        entry.target = target;
      }
      show(sessionId, entry);
    },

    appPosted(web, channel, thread) {
      for (const entry of entries.values()) {
        const shown = entry.shown;
        if (shown && shown.web === web && shown.channel === channel && shown.thread === thread && entry.words !== undefined) {
          send(shown, activityStatus(entry.words));
        }
      }
    },

    async stop() {
      stopped = true;
      for (const entry of entries.values()) {
        hide(entry, true);
      }
      entries.clear();
      await Promise.allSettled([...pending]);
    },
  };
};
