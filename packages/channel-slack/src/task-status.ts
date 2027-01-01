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
 * A turn can leave its whole answer to a task and post nothing
 * (`handedOff`). The status is then the only sign the message was taken,
 * so it shows whether or not a step has words, and stays up past the
 * task's end until its outcome has posted.
 *
 * Kept in memory only. A task never runs past the process that started
 * it (a restart settles it as cut off), so a status this lost has no
 * calls left to show.
 */
import type { StratusEvent } from '@stratusagent/core';

import type { SlackWebLike } from './index.ts';
import { activityStatus, loadingMessage, STATUS_REFRESH_MS, THINKING_STATUS } from './reply.ts';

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
  /**
   * Whether a turn on this conversation is running in a renderer and shows
   * a status of its own, which it owns until it has posted.
   */
  turnShowing: (sessionId: string) => boolean;
  /** Where the renderer at the head of this conversation shows its status, when one is there. */
  headTarget: (sessionId: string) => StatusTarget | undefined;
  /** Where the turn that owns the status shows it, while one does. The head's, when not given. */
  ownerTarget?: (sessionId: string) => StatusTarget | undefined;
  /**
   * Have the running turn set its status again: one of this conversation's
   * task statuses was already with Slack when the turn took over, and may
   * have landed after the turn's own.
   */
  reassert?: (sessionId: string) => void;
  /** How often a shown status is set again. Slack drops one after two minutes with no message. */
  refreshMs?: number;
}

type TaskActivity = Extract<StratusEvent, { type: 'session.activity' }>;

interface Entry {
  sessionId: string;
  /**
   * The conversation's tasks still running, with the newest words each sent
   * and when. None when they all ended while a turn was still running, which
   * may yet leave its answer to one, or when an outcome is `owed`.
   */
  tasks: Map<string, { words?: string; seq: number }>;
  target?: StatusTarget | undefined;
  /** Where a status is showing, and which, while one is. */
  shown?: StatusTarget | undefined;
  shownStatus?: string | undefined;
  /** A turn left its answer to this conversation's tasks, and an outcome is still to post. */
  owed?: boolean;
  timer?: NodeJS.Timeout | undefined;
}

export interface TaskStatus {
  /** A task this conversation started is running. */
  started(sessionId: string, taskId: string): void;
  /** One of its tasks called a tool: `session.activity` with a `taskId`. */
  activity(event: TaskActivity): void;
  /** One of its tasks ended, however it did. */
  ended(sessionId: string, taskId: string): void;
  /**
   * The turn that is ending left its answer to a task it started, so the
   * status is this one's from here, still up: a task that has already ended
   * has an outcome to post like any other. False when this knows of none:
   * the turn then takes its own status down.
   */
  handedOff(sessionId: string): boolean;
  /** A turn on the conversation began in a renderer, whose status (once it shows one) is at `target`. */
  turnBegan(sessionId: string, target: StatusTarget | undefined): void;
  /**
   * That turn has posted everything it will: the conversation's status is
   * free again. With no target, a turn no renderer here started, which is
   * how a task's outcome is answered.
   */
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
  /** Orders words across a conversation's tasks: the newest a running task sent is the one shown. */
  let seq = 0;
  let stopped = false;

  const send = (sessionId: string, target: StatusTarget, status: string): void => {
    const setStatus = target.web.assistant?.threads.setStatus;
    if (!setStatus) {
      return;
    }
    const loading = loadingMessage(status);
    const call = chain
      .then(async () => {
        // A turn that took the status over since this was queued shows its
        // own under that key now, and this would overwrite it. Another key
        // (a DM's earlier message) is still this one's to clear.
        if (deps.turnShowing(sessionId)) {
          const owner = deps.ownerTarget?.(sessionId) ?? deps.headTarget(sessionId);
          if (owner !== undefined && sameKey(owner, target)) {
            return;
          }
        }
        await setStatus.call(target.web.assistant?.threads, {
          channel_id: target.channel,
          thread_ts: target.thread,
          status,
          ...(loading ? { loading_messages: [loading] } : {}),
        });
        // With Slack while a turn took over: it may have landed after the
        // turn's own status, which the turn then puts back.
        if (deps.turnShowing(sessionId)) {
          deps.reassert?.(sessionId);
        }
      })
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
      send(entry.sessionId, entry.shown, '');
    }
    entry.shown = undefined;
    entry.shownStatus = undefined;
  };

  /** The newest words a task still running sent, as a status; a conversation owed an answer has one without them. */
  const statusOf = (entry: Entry): string | undefined => {
    let newest: { words?: string; seq: number } | undefined;
    for (const task of entry.tasks.values()) {
      if (task.words !== undefined && (newest === undefined || task.seq > newest.seq)) {
        newest = task;
      }
    }
    return newest?.words !== undefined ? activityStatus(newest.words) : entry.owed === true ? THINKING_STATUS : undefined;
  };

  /** `again`: Slack took it down (the turn's reply), so the same status is sent anyway. */
  const show = (entry: Entry, again = false): void => {
    const status = statusOf(entry);
    if (stopped || status === undefined || entry.target === undefined || deps.turnShowing(entry.sessionId)) {
      return;
    }
    const target = entry.target;
    if (entry.shown && !sameKey(entry.shown, target)) {
      send(entry.sessionId, entry.shown, '');
    } else if (entry.shown && entry.shownStatus === status && !again) {
      return;
    }
    entry.shown = target;
    entry.shownStatus = status;
    send(entry.sessionId, target, status);
    // Not once every task has ended: see `ended`.
    if (!entry.timer && entry.tasks.size > 0) {
      entry.timer = setInterval(() => {
        if (deps.turnShowing(entry.sessionId)) {
          // A turn began without a word here: it owns the status now.
          hide(entry, false);
          return;
        }
        if (entry.shown && entry.shownStatus !== undefined) {
          send(entry.sessionId, entry.shown, entry.shownStatus);
        }
      }, refreshMs);
      entry.timer.unref?.();
    }
  };

  const taskOf = (sessionId: string, taskId: string): { entry: Entry; task: { words?: string; seq: number } } | undefined => {
    if (stopped) {
      return undefined;
    }
    let entry = entries.get(sessionId);
    if (!entry) {
      entry = { sessionId, tasks: new Map(), target: deps.headTarget(sessionId) };
      entries.set(sessionId, entry);
    }
    let task = entry.tasks.get(taskId);
    if (!task) {
      task = { seq: 0 };
      entry.tasks.set(taskId, task);
    }
    return { entry, task };
  };

  return {
    started(sessionId, taskId) {
      taskOf(sessionId, taskId);
    },

    activity(event) {
      if (event.taskId === undefined) {
        return;
      }
      const found = taskOf(event.sessionId, event.taskId);
      if (!found) {
        return;
      }
      seq += 1;
      found.task.words = event.activity;
      found.task.seq = seq;
      show(found.entry);
    },

    ended(sessionId, taskId) {
      const entry = entries.get(sessionId);
      if (!entry || !entry.tasks.delete(taskId)) {
        return;
      }
      if (entry.tasks.size > 0) {
        // The words showing may have been the ended task's: a task still
        // running gets its own back.
        if (entry.shown) {
          show(entry);
        }
        return;
      }
      if (entry.owed === true) {
        // Its outcome is still to be written and posted. What shows stays
        // up for that, but is not set again: if the outcome never posts,
        // Slack drops the status on its own rather than it standing for good.
        stopTimer(entry);
        return;
      }
      hide(entry, true);
      if (deps.turnShowing(sessionId)) {
        // Done before the turn that may have started it: kept until that
        // turn has posted, which is when it says whether the answer is
        // left to the task (`handedOff`).
        return;
      }
      entries.delete(sessionId);
    },

    handedOff(sessionId) {
      const entry = entries.get(sessionId);
      if (!entry) {
        return false;
      }
      entry.owed = true;
      return true;
    },

    turnBegan(sessionId, target) {
      const entry = entries.get(sessionId);
      if (!entry) {
        return;
      }
      if (!deps.turnShowing(sessionId)) {
        // A turn with no status of its own yet: the words stay up, under
        // the turn's key, and stay this one's to take down, since the turn
        // may end without ever putting up its own. Once it does, the timer
        // steps aside.
        if (target) {
          entry.target = target;
        }
        show(entry);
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
      if (entry.tasks.size === 0 && (!target || entry.owed !== true)) {
        // The outcome every task here was waiting to post, or a turn that
        // gave its own answer after its task ended. Cleared even though a
        // post in its thread clears it: a DM's reply does not.
        hide(entry, true);
        entries.delete(sessionId);
        return;
      }
      if (target) {
        entry.target = target;
      }
      show(entry, true);
    },

    appPosted(web, channel, thread) {
      for (const entry of entries.values()) {
        const shown = entry.shown;
        if (shown && shown.web === web && shown.channel === channel && shown.thread === thread && entry.shownStatus !== undefined) {
          send(entry.sessionId, shown, entry.shownStatus);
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
