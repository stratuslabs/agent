import './home-guard.ts';
import test from 'node:test';
import assert from 'node:assert/strict';

import type { ApprovalContext, JsonObject, Session, Tool } from '@stratusagent/core';
import { createPermissionPolicy, type PermissionDecision } from '@stratusagent/permissions';

import { daemonLogRecord, decisionLogLine, logDecision, refusalLogLine, type DaemonLineAbout } from '../src/commands/serve.ts';
import { matchesFilter } from '../src/logs.ts';

const shell: Tool = {
  name: 'shell.run',
  risk: 'gated',
  commandFor: (input: JsonObject) => (typeof input.command === 'string' ? input.command : undefined),
  async execute() { return null; },
};

const context = (command: string): ApprovalContext => ({
  session: { id: 'sess-1', agent: { id: 'ava', name: 'Ava' }, status: 'running', messages: [] } as unknown as Session,
  call: { id: 'call-1', toolName: 'shell.run', input: { command } },
  tool: shell,
  risk: 'gated',
});

test('a headless refusal is logged with the layer that refused it first', async () => {
  const decisions: PermissionDecision[] = [];
  const policy = createPermissionPolicy({ mode: 'headless', commands: {}, onDecision: (decision) => decisions.push(decision) });

  // The refusal carries the logged reason, which is what the agent is told.
  assert.deepEqual(await policy.approve(context('git push')), { allowed: false, reason: decisions[0]?.reason ?? 'not logged yet' });
  assert.equal(
    refusalLogLine(decisions[0]!),
    'ava: [scope] shell.run was called outside every approved scope (git) and nobody is available to approve it (session sess-1)',
  );
  assert.equal((await policy.approve(context('echo "unterminated'))) === true, false);
  assert.match(refusalLogLine(decisions[1]!), /^ava: \[parse\] shell\.run cannot run unattended: /);
});

test('a decision without a layer logs exactly as before', () => {
  const { layer: _layer, ...older } = {
    allowed: false,
    mode: 'headless',
    risk: 'gated',
    toolName: 'notes.write',
    sessionId: 'sess-1',
    agentId: 'ava',
    reason: 'notes.write is gated and nobody is available to approve it',
    layer: 'grant',
  } as PermissionDecision;
  assert.equal(refusalLogLine(older), 'ava: notes.write is gated and nobody is available to approve it (session sess-1)');
});

test('review decisions log their verdict and code; shadow ones are marked and never logged as refusals', () => {
  const base = { mode: 'headless', risk: 'gated', toolName: 'notes.add', sessionId: 'sess-1', agentId: 'ava' } as const;
  const blocked: PermissionDecision = { ...base, allowed: false, layer: 'review', verdict: 'block', reviewCode: 'not-asked-for', reason: 'notes.add was blocked by the reviewer (not-asked-for)' };
  assert.deepEqual(decisionLogLine(blocked), {
    level: 'warn',
    line: 'ava: [review] notes.add was blocked by the reviewer (not-asked-for) verdict=block code=not-asked-for (session sess-1)',
  });
  const allowed: PermissionDecision = { ...base, allowed: true, layer: 'review', verdict: 'allow', reviewCode: 'asked-for', reason: 'notes.add was allowed by the reviewer (asked-for)' };
  assert.deepEqual(decisionLogLine(allowed), {
    level: 'log',
    line: 'ava: [review] notes.add was allowed by the reviewer (asked-for) verdict=allow code=asked-for (session sess-1)',
  });
  const shadow: PermissionDecision = { ...blocked, shadow: true };
  assert.deepEqual(decisionLogLine(shadow), {
    level: 'log',
    line: 'ava: shadow [review] notes.add was blocked by the reviewer (not-asked-for) verdict=block code=not-asked-for (session sess-1)',
  });
  const unreviewed: PermissionDecision = { ...base, allowed: true, layer: 'risk', shadow: true, reason: 'notes.add not reviewed: this conversation has read nothing from outside' };
  assert.equal(decisionLogLine(unreviewed)?.line, 'ava: shadow [risk] notes.add not reviewed: this conversation has read nothing from outside (session sess-1)');
  // An ordinary allowed call still logs nothing.
  assert.equal(decisionLogLine({ ...base, allowed: true, layer: 'risk', reason: 'notes.add runs without asking (approvals.posture is open)' }), undefined);
});

test('a shadow review line carries the reviewer\'s reason as one quoted field; enforced lines never do', () => {
  const base = { mode: 'headless', risk: 'gated', toolName: 'notes.add', sessionId: 'sess-1', agentId: 'ava' } as const;
  const shadow: PermissionDecision = {
    ...base,
    allowed: false,
    layer: 'review',
    verdict: 'ask',
    reviewCode: 'unclear',
    shadow: true,
    reason: 'notes.add was asked about by the reviewer (unclear)',
    reviewReason: 'not sure the person wanted "C999"\nsecond line',
  };
  assert.equal(
    decisionLogLine(shadow)?.line,
    'ava: shadow [review] notes.add was asked about by the reviewer (unclear) verdict=ask code=unclear why="not sure the person wanted \\"C999\\" second line" (session sess-1)',
  );
  // Capped, even from an emitter that didn't cut it.
  const long = decisionLogLine({ ...shadow, reviewReason: 'x'.repeat(400) })?.line ?? '';
  assert.ok(long.includes(`why="${'x'.repeat(300)}…"`));
  assert.equal(long.includes('x'.repeat(301)), false);
  // Blank adds nothing.
  assert.equal(decisionLogLine({ ...shadow, reviewReason: '  ' })?.line.includes('why='), false);
  // An enforced decision that somehow carries one logs without it.
  const enforced: PermissionDecision = { ...shadow, shadow: false };
  assert.equal(
    decisionLogLine(enforced)?.line,
    'ava: [review] notes.add was asked about by the reviewer (unclear) verdict=ask code=unclear (session sess-1)',
  );
});

// `stratus logs --agent <id>` and `--session <id>` filter on the record's
// own fields, so a line about one agent shows there only if it carries them.
test('a daemon line about one agent and session carries both, so the log filters find it', () => {
  const at = new Date('2026-12-09T04:00:00.000Z');
  const refusal = daemonLogRecord('warn', 'ava: [scope] shell.run was refused (session sess-1)', { agentId: 'ava', sessionId: 'sess-1' }, at);
  assert.deepEqual(refusal, { ts: '2026-12-09T04:00:00.000Z', level: 'warn', msg: 'ava: [scope] shell.run was refused (session sess-1)', agentId: 'ava', sessionId: 'sess-1' });
  assert.equal(matchesFilter(refusal, { agentId: 'ava' }), true);
  assert.equal(matchesFilter(refusal, { agentId: 'bea' }), false);
  assert.equal(matchesFilter(refusal, { sessionId: 'sess-1' }), true);
  // A Slack line knows its agent and no session.
  assert.deepEqual(daemonLogRecord('info', 'slack: ava connected', { agentId: 'ava' }, at), { ts: '2026-12-09T04:00:00.000Z', level: 'info', msg: 'slack: ava connected', agentId: 'ava' });
  // A line about the daemon as a whole keeps the shape it always had.
  assert.deepEqual(daemonLogRecord('info', 'stratusd ready', undefined, at), { ts: '2026-12-09T04:00:00.000Z', level: 'info', msg: 'stratusd ready' });
});

test('each permission decision line is logged as its agent\'s and its session\'s', () => {
  const logged: Array<{ level: 'log' | 'warn'; line: string; about: DaemonLineAbout | undefined }> = [];
  const log = (line: string, about?: DaemonLineAbout): void => { logged.push({ level: 'log', line, about }); };
  const warn = (line: string, about?: DaemonLineAbout): void => { logged.push({ level: 'warn', line, about }); };
  const base = { mode: 'headless', risk: 'gated', toolName: 'notes.add', sessionId: 'sess-1', agentId: 'ava' } as const;
  logDecision({ ...base, allowed: false, layer: 'review', verdict: 'block', reviewCode: 'not-asked-for', reason: 'notes.add was blocked by the reviewer (not-asked-for)' }, log, warn);
  logDecision({ ...base, agentId: 'bea', sessionId: 'sess-2', allowed: true, reason: 'granted', grant: { tool: 'notes.add', grantedAt: '2026-12-01T00:00:00.000Z' } }, log, warn);
  logDecision({ ...base, allowed: true, reason: 'safe' }, log, warn);
  assert.deepEqual(logged.map(({ level, line, about }) => [level, line.split(':')[0], about]), [
    ['warn', 'ava', { agentId: 'ava', sessionId: 'sess-1' }],
    ['log', 'bea', { agentId: 'bea', sessionId: 'sess-2' }],
  ]);
});
