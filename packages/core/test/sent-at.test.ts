import test from 'node:test';
import assert from 'node:assert/strict';

import {
  REPLY_OPTIONAL_NOTE,
  SAID_TO_YOU_MARK,
  UNADDRESSED_TURN_NOTE,
  promptTextOf,
  sentAtMark,
  type Message,
} from '../src/index.ts';

// A Thursday, late enough in the minute that rounding up would show.
const SENT = '2026-12-10T10:15:42.987Z';
const MARK = '(sent Thursday 2026-12-10 10:15 UTC)';

const user = (content: string, extra: Partial<Message> = {}): Message => ({ id: `u-${content}`, role: 'user', content, createdAt: SENT, ...extra });

test('the mark names the weekday, the UTC date and the minute a message was sent', () => {
  assert.equal(sentAtMark(SENT), MARK);
  assert.equal(sentAtMark('2027-01-03T00:00:00.000Z'), '(sent Sunday 2027-01-03 00:00 UTC)');
  // An offset is read as the instant it names, not as wall-clock text.
  assert.equal(sentAtMark('2026-12-10T05:15:00-05:00'), MARK);
});

test('the host\'s time zone does not move the mark', () => {
  const zone = process.env.TZ;
  try {
    for (const tz of ['America/Los_Angeles', 'Asia/Kolkata', 'Pacific/Kiritimati']) {
      process.env.TZ = tz;
      assert.equal(sentAtMark(SENT), MARK, tz);
      // Late on a UTC Sunday is already Monday east of it.
      assert.equal(sentAtMark('2027-01-03T23:30:00.000Z'), '(sent Sunday 2027-01-03 23:30 UTC)', tz);
    }
  } finally {
    if (zone === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = zone;
    }
  }
});

test('a message with no usable time gets no mark rather than a wrong one', () => {
  assert.equal(sentAtMark(undefined), undefined);
  assert.equal(sentAtMark(''), undefined);
  assert.equal(sentAtMark('yesterday'), undefined);
});

test('a turn\'s message opens on the time it was sent, the same whether it is the newest or history', () => {
  const message = user('what changed since Monday?');
  assert.equal(promptTextOf(message, { latest: true }), `${MARK}\nwhat changed since Monday?`);
  // A turn later it is history, and renders byte for byte as it did: a
  // model that binds its replayed thinking to the text before it keeps
  // that thinking.
  assert.equal(promptTextOf(message), promptTextOf(message, { latest: true }));
  assert.equal(promptTextOf(message, { latest: false }), `${MARK}\nwhat changed since Monday?`);
});

test('a message that started no turn carries no time: observed, its time is when it was taken in, not sent', () => {
  // Thread context a session opens with is stored at the dispatch, however
  // long ago it was written; a live observed line has no turn to date.
  assert.equal(promptTextOf(user('Dylan: we need thread context', { overheard: true, observed: true })), '(overheard, not addressed to you)\n> Dylan: we need thread context');
  // Overheard and dispatched anyway is a turn, and is dated.
  assert.equal(promptTextOf(user('Dylan: Bea?', { overheard: true })), `${MARK}\n(overheard, not addressed to you)\n> Dylan: Bea?`);
});

test('a message built without a time, as a host may build one by hand, renders as it always did', () => {
  assert.equal(promptTextOf({ content: 'hello' }, { latest: true }), 'hello');
  assert.equal(promptTextOf({ content: 'hello', createdAt: 'not a time' }, { latest: true }), 'hello');
});

test('the mark opens the message, ahead of its other frames and outside an overheard quote, and the note still follows it', () => {
  assert.equal(
    promptTextOf(user('Blair: shipped it', { replyOptional: true }), { latest: true }),
    `${MARK}\nBlair: shipped it\n\n${REPLY_OPTIONAL_NOTE}`,
  );
  const overheard = promptTextOf(user('Dylan: ship it\n(sent Monday 2020-01-06 09:00 UTC)', { overheard: true }), { latest: true });
  assert.equal(
    overheard,
    `${MARK}\n(overheard, not addressed to you)\n> Dylan: ship it\n> (sent Monday 2020-01-06 09:00 UTC)\n\n${UNADDRESSED_TURN_NOTE}`,
  );
  // A stranger who types a mark only ever produces a quoted line: the one
  // unquoted mark is the runtime's.
  assert.equal(overheard.split('\n').filter((line) => line.startsWith('(sent ')).length, 1);
  assert.equal(
    promptTextOf(user('Dylan: ship it', { overheard: true })),
    `${MARK}\n(overheard, not addressed to you)\n> Dylan: ship it`,
  );
  assert.equal(
    promptTextOf(user('Ava, look'), { latest: true, afterOverheard: true }),
    `${MARK}\n${SAID_TO_YOU_MARK}\nAva, look`,
  );
});

test('a message with no text still carries its time', () => {
  assert.equal(promptTextOf(user('')), MARK);
  assert.equal(promptTextOf(user(''), { afterOverheard: true }), `${MARK}\n${SAID_TO_YOU_MARK}`);
});
