import test from 'node:test';
import assert from 'node:assert/strict';

import type { SlackWebLike } from '../src/index.ts';
import { createTaskStatus, type StatusTarget } from '../src/task-status.ts';

type Sent = { channel_id: string; thread_ts: string; status: string; loading_messages?: string[] };

const fakeWeb = (refuse = false): { web: SlackWebLike; sent: Sent[] } => {
  const sent: Sent[] = [];
  const web = {
    assistant: {
      threads: {
        async setStatus(args: Sent) {
          sent.push(args);
          if (refuse) {
            throw new Error('not_allowed');
          }
          return {};
        },
      },
    },
  } as unknown as SlackWebLike;
  return { web, sent };
};

const target = (web: SlackWebLike, thread = '100.1', channel = 'C1'): StatusTarget => ({
  web,
  channel,
  thread,
  warned: { value: false },
});

const settle = () => new Promise((resolve) => setImmediate(resolve));

const activity = (sessionId: string, taskId: string, words: string, toolName = 'web.search') => ({
  type: 'session.activity' as const,
  sessionId,
  agentId: 'ava',
  activity: words,
  toolName,
  taskId,
});

test('a background task\'s words show in the conversation\'s thread between turns, and clear when it ends', async () => {
  const { web, sent } = fakeWeb();
  const status = createTaskStatus({ warn: () => {}, turnShowing: () => false, headTarget: () => target(web) });
  status.started('s1', 't1');
  status.activity(activity('s1', 't1', 'searching the web'));
  status.activity(activity('s1', 't1', 'reading a page', 'web.fetch'));
  status.ended('s1', 't1');
  await status.stop();

  assert.deepEqual(sent.map(({ status: text, thread_ts, channel_id, loading_messages }) => [text, channel_id, thread_ts, loading_messages]), [
    ['is searching the web…', 'C1', '100.1', ['Searching the web…']],
    ['is reading a page…', 'C1', '100.1', ['Reading a page…']],
    ['', 'C1', '100.1', undefined],
  ]);
  assert.ok(sent.filter((entry) => entry.status === '').every((entry) => !('loading_messages' in entry)));
});

test('while a turn on the conversation is running, the task\'s words wait, and show once that turn has posted', async () => {
  const { web, sent } = fakeWeb();
  let running = true;
  const status = createTaskStatus({ warn: () => {}, turnShowing: () => running, headTarget: () => target(web) });
  status.started('s1', 't1');
  status.activity(activity('s1', 't1', 'searching the web'));
  await settle();
  assert.equal(sent.length, 0);

  running = false;
  status.turnPosted('s1', target(web));
  await settle();
  assert.deepEqual(sent.map((entry) => entry.status), ['is searching the web…']);
  await status.stop();
});

test('a turn starting on the conversation takes the status over without clearing it under the same key', async () => {
  const { web, sent } = fakeWeb();
  let running = false;
  const status = createTaskStatus({ warn: () => {}, turnShowing: () => running, headTarget: () => target(web) });
  status.started('s1', 't1');
  status.activity(activity('s1', 't1', 'searching the web'));
  await settle();

  running = true;
  status.turnBegan('s1', target(web));
  // Still words from the task, but the turn owns the status now.
  status.activity(activity('s1', 't1', 'reading a page', 'web.fetch'));
  // The task ends while the turn runs: the turn's status is not taken down.
  status.ended('s1', 't1');
  await status.stop();

  assert.deepEqual(sent.map((entry) => entry.status), ['is searching the web…']);
});

test('in a DM the next message moves the key: the old one is cleared, and the words come back under the new one', async () => {
  const { web, sent } = fakeWeb();
  let running = false;
  // The renderer at the head: the first message's, then the next one's.
  let head = target(web, '300.1', 'D1');
  const status = createTaskStatus({ warn: () => {}, turnShowing: () => running, headTarget: () => head });
  status.started('s1', 't1');
  status.activity(activity('s1', 't1', 'searching the web'));
  await settle();

  running = true;
  head = target(web, '301.1', 'D1');
  status.turnBegan('s1', head);
  await settle();
  running = false;
  status.turnPosted('s1', target(web, '301.1', 'D1'));
  status.ended('s1', 't1');
  await status.stop();

  assert.deepEqual(sent.map((entry) => [entry.status, entry.thread_ts]), [
    ['is searching the web…', '300.1'],
    ['', '300.1'],
    ['is searching the web…', '301.1'],
    ['', '301.1'],
  ]);
});

test('the status stays up until every task the conversation started has ended', async () => {
  const { web, sent } = fakeWeb();
  const status = createTaskStatus({ warn: () => {}, turnShowing: () => false, headTarget: () => target(web) });
  status.started('s1', 't1');
  status.started('s1', 't2');
  status.activity(activity('s1', 't1', 'searching the web'));
  status.activity(activity('s1', 't2', 'running a command', 'shell.run'));
  status.ended('s1', 't1');
  await settle();
  assert.deepEqual(sent.map((entry) => entry.status), ['is searching the web…', 'is running a command…']);
  status.ended('s1', 't2');
  await status.stop();
  assert.deepEqual(sent.map((entry) => entry.status), ['is searching the web…', 'is running a command…', '']);
});

test('the status is set again on a timer, since Slack drops one after two minutes without a message', async () => {
  const { web, sent } = fakeWeb();
  const status = createTaskStatus({ warn: () => {}, turnShowing: () => false, headTarget: () => target(web), refreshMs: 5 });
  status.started('s1', 't1');
  status.activity(activity('s1', 't1', 'searching the web'));
  await new Promise((resolve) => setTimeout(resolve, 30));
  status.ended('s1', 't1');
  await status.stop();
  const shown = sent.filter((entry) => entry.status === 'is searching the web…').length;
  assert.ok(shown >= 2, `set ${shown} times`);
  assert.equal(sent.at(-1)?.status, '');
  // Nothing after the clear: the timer stopped with the task.
  const count = sent.length;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(sent.length, count);
});

test('a post of the app\'s into that thread takes the status down, and it is put back', async () => {
  const { web, sent } = fakeWeb();
  const other = fakeWeb();
  const status = createTaskStatus({ warn: () => {}, turnShowing: () => false, headTarget: () => target(web) });
  status.started('s1', 't1');
  status.activity(activity('s1', 't1', 'searching the web'));
  status.appPosted(web, 'C1', '200.1');
  status.appPosted(other.web, 'C1', '100.1');
  status.appPosted(web, 'C1', '100.1');
  await status.stop();
  assert.deepEqual(sent.map((entry) => entry.status), ['is searching the web…', 'is searching the web…', '']);
});

test('a conversation with nowhere to show it shows nothing, and a refusal is said once', async () => {
  const quiet = createTaskStatus({ warn: () => {}, turnShowing: () => false, headTarget: () => undefined });
  quiet.started('s1', 't1');
  quiet.activity(activity('s1', 't1', 'searching the web'));
  quiet.ended('s1', 't1');
  await quiet.stop();

  const { web, sent } = fakeWeb(true);
  const warnings: string[] = [];
  const shared = target(web);
  const refused = createTaskStatus({ warn: (line) => warnings.push(line), turnShowing: () => false, headTarget: () => shared });
  refused.started('s1', 't1');
  refused.activity(activity('s1', 't1', 'searching the web'));
  refused.activity(activity('s1', 't1', 'reading a page', 'web.fetch'));
  refused.ended('s1', 't1');
  await refused.stop();
  assert.equal(sent.length, 3);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? '', /could not show a loading status/);
});

test('an adapter stopping takes down a status it is showing', async () => {
  const { web, sent } = fakeWeb();
  const status = createTaskStatus({ warn: () => {}, turnShowing: () => false, headTarget: () => target(web) });
  status.started('s1', 't1');
  status.activity(activity('s1', 't1', 'searching the web'));
  await status.stop();
  assert.deepEqual(sent.map((entry) => entry.status), ['is searching the web…', '']);
  // A late event after the stop shows nothing.
  status.activity(activity('s1', 't1', 'reading a page', 'web.fetch'));
  await settle();
  assert.equal(sent.length, 2);
});

test('when the task whose words are showing ends, a task still running gets its own words back', async () => {
  const { web, sent } = fakeWeb();
  const status = createTaskStatus({ warn: () => {}, turnShowing: () => false, headTarget: () => target(web) });
  status.started('s1', 't1');
  status.started('s1', 't2');
  status.activity(activity('s1', 't1', 'searching the web'));
  status.activity(activity('s1', 't2', 'running a command', 'shell.run'));
  status.ended('s1', 't2');
  await settle();
  assert.deepEqual(sent.map((entry) => entry.status), ['is searching the web…', 'is running a command…', 'is searching the web…']);
  // Its refresh says the same.
  status.appPosted(web, 'C1', '100.1');
  status.ended('s1', 't1');
  await status.stop();
  assert.deepEqual(sent.map((entry) => entry.status), ['is searching the web…', 'is running a command…', 'is searching the web…', 'is searching the web…', '']);
});

test('a turn taking the status over drops task words still queued, and has its own put back after one that was in flight', async () => {
  const sent: Sent[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let first = true;
  const web = {
    assistant: {
      threads: {
        async setStatus(args: Sent) {
          sent.push(args);
          if (first) {
            first = false;
            // Slack is slow to answer the first one.
            await gate;
          }
          return {};
        },
      },
    },
  } as unknown as SlackWebLike;
  let running = false;
  const reasserted: string[] = [];
  const status = createTaskStatus({
    warn: () => {},
    turnShowing: () => running,
    headTarget: () => target(web),
    reassert: (sessionId) => reasserted.push(sessionId),
  });
  status.started('s1', 't1');
  status.activity(activity('s1', 't1', 'searching the web'));
  status.activity(activity('s1', 't1', 'reading a page', 'web.fetch'));
  await settle();
  // The first is with Slack; the second waits behind it. A turn begins.
  running = true;
  status.turnBegan('s1', target(web));
  release();
  await settle();
  await settle();
  assert.deepEqual(sent.map((entry) => entry.status), ['is searching the web…']);
  // The one in flight may have landed after the turn's own status: the turn puts its back.
  assert.deepEqual(reasserted, ['s1']);
  await status.stop();
});

test('a turn having posted sets the words again even when they have not changed, since its reply took them down', async () => {
  const { web, sent } = fakeWeb();
  const status = createTaskStatus({ warn: () => {}, turnShowing: () => false, headTarget: () => target(web) });
  status.started('s1', 't1');
  status.activity(activity('s1', 't1', 'searching the web'));
  status.turnPosted('s1', target(web));
  status.ended('s1', 't1');
  await status.stop();
  assert.deepEqual(sent.map((entry) => entry.status), ['is searching the web…', 'is searching the web…', '']);
});

test('a turn that shows no status of its own yet leaves the task\'s words up, still this holder\'s to take down', async () => {
  const { web, sent } = fakeWeb();
  // Nothing of its own is showing when it begins.
  const status = createTaskStatus({ warn: () => {}, turnShowing: () => false, headTarget: () => target(web) });
  status.started('s1', 't1');
  status.activity(activity('s1', 't1', 'searching the web'));
  status.turnBegan('s1', target(web));
  status.ended('s1', 't1');
  await settle();
  // The turn may yet end without a word, and nothing else would clear it.
  assert.deepEqual(sent.map((entry) => entry.status), ['is searching the web…', '']);
  await status.stop();
});

test('in a DM, a turn that shows nothing yet moves the task\'s words to the newest message', async () => {
  const { web, sent } = fakeWeb();
  const status = createTaskStatus({ warn: () => {}, turnShowing: () => false, headTarget: () => target(web, '300.1', 'D1') });
  status.started('s1', 't1');
  status.activity(activity('s1', 't1', 'searching the web'));
  status.turnBegan('s1', target(web, '301.1', 'D1'));
  status.ended('s1', 't1');
  await status.stop();
  assert.deepEqual(sent.map((entry) => [entry.status, entry.thread_ts]), [
    ['is searching the web…', '300.1'],
    ['', '300.1'],
    ['is searching the web…', '301.1'],
    ['', '301.1'],
  ]);
});

test('a turn that left its answer to a task keeps the status up from its end until the outcome posts, words or not', async () => {
  const { web, sent } = fakeWeb();
  let running = true;
  const status = createTaskStatus({ warn: () => {}, turnShowing: () => running, headTarget: () => target(web) });
  status.started('s1', 't1');
  assert.equal(status.handedOff('s1'), true);
  running = false;
  status.turnPosted('s1', target(web));
  await settle();
  // No step of the task's has words yet, and the status is all the person has.
  assert.deepEqual(sent.map((entry) => entry.status), ['is thinking…']);

  status.activity(activity('s1', 't1', 'searching the web'));
  // The task is done and its outcome is being written: still no clear.
  status.ended('s1', 't1');
  await settle();
  assert.deepEqual(sent.map((entry) => entry.status), ['is thinking…', 'is searching the web…']);

  // The outcome's turn has posted: no renderer of its own, so no target.
  status.turnPosted('s1', undefined);
  await settle();
  assert.deepEqual(sent.map((entry) => entry.status), ['is thinking…', 'is searching the web…', '']);
  await status.stop();
  assert.equal(sent.length, 3);
});

test('a person\'s message answered while the outcome is being written does not end the wait for it', async () => {
  const { web, sent } = fakeWeb();
  let running = false;
  const status = createTaskStatus({ warn: () => {}, turnShowing: () => running, headTarget: () => target(web) });
  status.started('s1', 't1');
  status.handedOff('s1');
  status.ended('s1', 't1');
  running = true;
  status.turnBegan('s1', target(web));
  running = false;
  status.turnPosted('s1', target(web));
  await settle();
  assert.deepEqual(sent.map((entry) => entry.status), ['is thinking…']);
  status.turnPosted('s1', undefined);
  await status.stop();
  assert.deepEqual(sent.map((entry) => entry.status), ['is thinking…', '']);
});

test('a status waiting on an outcome that never posts is not set again, so Slack takes it down itself', async () => {
  const { web, sent } = fakeWeb();
  const status = createTaskStatus({ warn: () => {}, turnShowing: () => false, headTarget: () => target(web), refreshMs: 5 });
  status.started('s1', 't1');
  status.handedOff('s1');
  status.turnPosted('s1', target(web));
  status.ended('s1', 't1');
  await settle();
  const count = sent.length;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(sent.length, count);
  await status.stop();
});

test('a conversation with no task running has nothing to hold its status for', async () => {
  const { web, sent } = fakeWeb();
  const status = createTaskStatus({ warn: () => {}, turnShowing: () => false, headTarget: () => target(web) });
  assert.equal(status.handedOff('s1'), false);
  status.started('s1', 't1');
  status.ended('s1', 't1');
  assert.equal(status.handedOff('s1'), false);
  await status.stop();
  assert.equal(sent.length, 0);
});

test('a task that ends before the turn that started it has posted still keeps the status up for its outcome', async () => {
  const { web, sent } = fakeWeb();
  let running = true;
  const status = createTaskStatus({ warn: () => {}, turnShowing: () => running, headTarget: () => target(web) });
  status.started('s1', 't1');
  // Done in moments, while the turn is still on its last model call.
  status.ended('s1', 't1');
  assert.equal(status.handedOff('s1'), true);
  running = false;
  status.turnPosted('s1', target(web));
  await settle();
  assert.deepEqual(sent.map((entry) => entry.status), ['is thinking…']);
  status.turnPosted('s1', undefined);
  await status.stop();
  assert.deepEqual(sent.map((entry) => entry.status), ['is thinking…', '']);
});

test('a task that ends before a turn that answered for itself leaves no status behind', async () => {
  const { web, sent } = fakeWeb();
  let running = true;
  const status = createTaskStatus({ warn: () => {}, turnShowing: () => running, headTarget: () => target(web) });
  status.started('s1', 't1');
  status.ended('s1', 't1');
  running = false;
  status.turnPosted('s1', target(web));
  await settle();
  assert.equal(sent.length, 0);
  // Nothing is kept for it either: a later turn has no task to wait on.
  assert.equal(status.handedOff('s1'), false);
  await status.stop();
  assert.equal(sent.length, 0);
});
