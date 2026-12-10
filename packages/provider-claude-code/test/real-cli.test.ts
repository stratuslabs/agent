import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { ProviderCallUsage, Session } from '@stratusagent/core';

import { createClaudeCodeProvider, SDK_SESSION_METADATA_KEY } from '../src/index.ts';

// These tests run the real Claude Code CLI that ships with the Agent SDK,
// against a local stand-in for the Messages API, so they check what the
// CLI actually sends rather than what this package hands the SDK. No
// account is involved: the sign-in is a placeholder the stand-in never
// checks, and HOME points at a scratch directory.

interface SeenRequest {
  system: string;
  body: string;
}

const textOf = (system: unknown): string => {
  if (typeof system === 'string') {
    return system;
  }
  if (Array.isArray(system)) {
    return system
      .map((block) => (typeof block === 'object' && block !== null && typeof (block as { text?: unknown }).text === 'string'
        ? (block as { text: string }).text
        : ''))
      .join('\n');
  }
  return '';
};

/** A Messages API that answers every turn with "ok" and records what it was sent. */
const startMessagesApi = async (): Promise<{ server: Server; url: string; seen: SeenRequest[] }> => {
  const seen: SeenRequest[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      if (!req.url?.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"input_tokens":10}');
        return;
      }
      let parsed: { system?: unknown; model?: string } = {};
      try {
        parsed = JSON.parse(body) as typeof parsed;
      } catch {
        // Recorded as sent; the turn still gets an answer.
      }
      seen.push({ system: textOf(parsed.system), body });
      const id = `msg_${seen.length}`;
      const model = parsed.model ?? 'stand-in';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const event = (type: string, data: Record<string, unknown>): void => {
        res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      };
      // Each request spends a different, known amount, so a turn's
      // reported usage says which requests it counted.
      const n = seen.length;
      event('message_start', {
        message: {
          id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null,
          usage: { input_tokens: 100 * n, cache_read_input_tokens: 1000 * n, cache_creation_input_tokens: 10_000 * n, output_tokens: 1 },
        },
      });
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'ok' } });
      event('content_block_stop', { index: 0 });
      event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 * n } });
      event('message_stop', {});
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}`, seen };
};

/** The provider inherits the process environment, so the CLI is pointed through it. */
const withCliEnvironment = async (url: string, home: string, run: () => Promise<void>): Promise<void> => {
  const names = ['ANTHROPIC_BASE_URL', 'HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'] as const;
  const saved = new Map(names.map((name) => [name, process.env[name]]));
  process.env.ANTHROPIC_BASE_URL = url;
  process.env.HOME = home;
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
  process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  try {
    await run();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
};

const findTranscript = async (dir: string, sessionId: string): Promise<string | undefined> => {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = await findTranscript(path, sessionId);
      if (found) return found;
    } else if (entry.name === `${sessionId}.jsonl`) {
      return path;
    }
  }
  return undefined;
};

// The calendar date the CLI and this package both use: the machine's own.
const localDate = (date: Date): string => [
  date.getFullYear(),
  String(date.getMonth() + 1).padStart(2, '0'),
  String(date.getDate()).padStart(2, '0'),
].join('-');

test('a resumed Claude Code session runs on the current system prompt and date, not the first turn\'s', { timeout: 120_000 }, async () => {
  const { server, url, seen } = await startMessagesApi();
  const home = await mkdtemp(join(tmpdir(), 'stratus-claude-code-'));
  try {
    await withCliEnvironment(url, home, async () => {
      const provider = createClaudeCodeProvider({ authToken: 'sk-ant-oat01-placeholder-not-a-token' });
      const now = new Date().toISOString();
      const session: Session = {
        id: 'real-cli-1',
        agent: { id: 'ava', name: 'Ava', instructions: 'Follow the FIRST-SOUL rules.' },
        status: 'running',
        messages: [{ id: 'real-cli-1:user:1', role: 'user', content: 'Hello there', createdAt: now }],
        createdAt: now,
        updatedAt: now,
      };

      await provider.generate({ session, memory: [] });
      const sdkSession = session.metadata?.[SDK_SESSION_METADATA_KEY];
      assert.equal(typeof sdkSession, 'string', 'the first turn should record the SDK session it made');
      assert.equal(seen.length, 1);
      assert.match(seen[0]!.system, /FIRST-SOUL/);

      // As if the conversation had started yesterday: every date the CLI
      // saved with the session, its own "Today's date is" line included,
      // moves back one day.
      const transcript = await findTranscript(join(home, '.claude'), sdkSession as string);
      assert.ok(transcript, 'the CLI should have saved the session under CLAUDE_CONFIG_DIR');
      const today = localDate(new Date());
      const yesterday = localDate(new Date(Date.now() - 24 * 60 * 60 * 1000));
      const saved = await readFile(transcript, 'utf8');
      assert.match(saved, new RegExp(`Today's date is ${today}`));
      await writeFile(transcript, saved.replaceAll(today, yesterday));

      // The soul changes between turns, the way an operator edits one.
      session.agent = { ...session.agent, instructions: 'Follow the SECOND-SOUL rules.' };
      session.messages.push(
        { id: 'real-cli-1:assistant:2', role: 'assistant', content: 'ok', createdAt: now },
        { id: 'real-cli-1:user:3', role: 'user', content: 'And now?', createdAt: now },
      );
      await provider.generate({ session, memory: [] });

      assert.equal(session.metadata?.[SDK_SESSION_METADATA_KEY], sdkSession, 'the second turn should resume the same SDK session');
      assert.equal(seen.length, 2);
      const resumed = seen[1]!;
      assert.match(resumed.system, /SECOND-SOUL/, 'the resumed request should carry the edited soul');
      assert.doesNotMatch(resumed.system, /FIRST-SOUL/, 'the resumed request should not carry the first turn\'s soul');
      // The CLI still shows its saved line in the history; the system
      // prompt is what says what day it is now.
      assert.match(resumed.body, new RegExp(`Today's date is ${yesterday}`));
      assert.match(resumed.system, new RegExp(`Today's date is ${today}\\.`));
    });
  } finally {
    server.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('a resumed Claude Code session reports only that turn\'s tokens, not the session\'s running total', { timeout: 120_000 }, async () => {
  const { server, url, seen } = await startMessagesApi();
  const home = await mkdtemp(join(tmpdir(), 'stratus-claude-code-'));
  try {
    await withCliEnvironment(url, home, async () => {
      const provider = createClaudeCodeProvider({ authToken: 'sk-ant-oat01-placeholder-not-a-token' });
      const now = new Date().toISOString();
      const session: Session = {
        id: 'real-cli-usage',
        agent: { id: 'ava', name: 'Ava', instructions: 'Be brief.' },
        status: 'running',
        messages: [{ id: 'real-cli-usage:user:1', role: 'user', content: 'Hello there', createdAt: now }],
        createdAt: now,
        updatedAt: now,
      };
      const turnUsage = async (): Promise<ProviderCallUsage[]> => {
        const records: ProviderCallUsage[] = [];
        await provider.generate({ session, memory: [], onUsage: (record) => records.push(record) });
        return records;
      };
      const strip = (records: ProviderCallUsage[]) => records.map(({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }) => (
        { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }
      ));

      const first = await turnUsage();
      assert.equal(seen.length, 1);
      assert.deepEqual(strip(first), [{ inputTokens: 100, outputTokens: 10, cacheReadTokens: 1000, cacheWriteTokens: 10_000 }]);

      for (const [turn, n] of [[2, 2], [3, 3]] as const) {
        session.messages.push(
          { id: `real-cli-usage:assistant:${turn}`, role: 'assistant', content: 'ok', createdAt: now },
          { id: `real-cli-usage:user:${turn}`, role: 'user', content: `Turn ${turn}`, createdAt: now },
        );
        const usage = await turnUsage();
        assert.equal(seen.length, n, 'each turn should make one request');
        assert.deepEqual(
          strip(usage),
          [{ inputTokens: 100 * n, outputTokens: 10 * n, cacheReadTokens: 1000 * n, cacheWriteTokens: 10_000 * n }],
          `turn ${turn} should report its own request only`,
        );
      }
    });
  } finally {
    server.close();
    await rm(home, { recursive: true, force: true });
  }
});
