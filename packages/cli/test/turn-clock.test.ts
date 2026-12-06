import './home-guard.ts';
import test from 'node:test';
import assert from 'node:assert/strict';

import type { StratusEvent } from '@stratusagent/core';

import { createTurnClock } from '../src/events.ts';

const updated = (status: 'running' | 'pending_approval' | 'completed' | 'failed', sessionId = 's1'): StratusEvent =>
  ({ type: 'session.updated', sessionId, status }) as StratusEvent;
const called = (toolName: string, sessionId = 's1'): StratusEvent =>
  ({ type: 'tool.called', sessionId, call: { id: `c-${toolName}`, toolName, input: {} } }) as StratusEvent;
const denied = (toolName: string, sessionId = 's1'): StratusEvent =>
  ({ type: 'tool.denied', sessionId, call: { id: `d-${toolName}`, toolName, input: {} }, reason: 'no' }) as StratusEvent;
const completed = (sessionId = 's1'): StratusEvent => ({ type: 'session.completed', sessionId }) as StratusEvent;
const failed = (sessionId = 's1'): StratusEvent => ({ type: 'session.failed', sessionId, error: 'boom' }) as StratusEvent;

test('a turn is timed from its first running to its end, with its tool calls, denied ones included', () => {
  const clock = createTurnClock();
  assert.equal(clock.observe(updated('running'), 1_000), undefined);
  assert.equal(clock.observe(called('memory.recall'), 2_000), undefined);
  assert.equal(clock.observe(denied('shell.run'), 2_500), undefined);
  assert.equal(clock.observe(updated('running'), 3_000), undefined, 'a second running mid-turn does not restart the clock');
  assert.equal(clock.observe(updated('completed'), 12_800), undefined);
  assert.deepEqual(clock.observe(completed(), 12_843), { turnMs: 11_843, toolCalls: 2 });
  // The next turn in the same session starts fresh.
  clock.observe(updated('running'), 20_000);
  assert.deepEqual(clock.observe(completed(), 21_500), { turnMs: 1_500, toolCalls: 0 });
});

test('time parked on an approval is counted apart, and a failed turn is timed too', () => {
  const clock = createTurnClock();
  clock.observe(updated('running'), 0);
  clock.observe(called('message.send'), 1_000);
  clock.observe(updated('pending_approval'), 1_000);
  clock.observe(updated('pending_approval'), 5_000);
  clock.observe(updated('running'), 31_000);
  assert.deepEqual(clock.observe(completed(), 33_000), { turnMs: 33_000, toolCalls: 1, waitedMs: 30_000 });

  clock.observe(updated('running'), 40_000);
  clock.observe(updated('pending_approval'), 41_000);
  assert.deepEqual(clock.observe(failed(), 50_000), { turnMs: 10_000, toolCalls: 0, waitedMs: 9_000 }, 'still parked when it failed');
});

test('sessions are timed apart, and a turn the clock never saw start gets no timing', () => {
  const clock = createTurnClock();
  clock.observe(updated('running', 'a'), 0);
  clock.observe(updated('running', 'b'), 500);
  clock.observe(called('fs.read', 'b'), 600);
  assert.deepEqual(clock.observe(completed('b'), 2_500), { turnMs: 2_000, toolCalls: 1 });
  assert.deepEqual(clock.observe(completed('a'), 4_000), { turnMs: 4_000, toolCalls: 0 });
  // Resumed after a restart: its start was in the last daemon's life.
  clock.observe(called('fs.read', 'c'), 5_000);
  assert.equal(clock.observe(completed('c'), 6_000), undefined);
});
