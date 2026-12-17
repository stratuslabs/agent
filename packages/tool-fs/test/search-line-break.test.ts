import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ToolRegistry, type JsonObject, type Session, type Tool } from '@stratusagent/core';

import { createFsPlugin } from '../src/index.ts';

// `fs.search` reads a file a line at a time and matches within one line, so
// a query holding a line break can never match anything. Answered with an
// empty match list, that reads as "this text isn't here" when the text is
// right there across two lines, and a model that searched for a two-line
// snippet before writing it would conclude it was missing.

const searchUnder = async (root: string): Promise<Tool> => {
  const tools = new ToolRegistry();
  await createFsPlugin({ roots: [root] }).setup({
    bus: { emit: async () => undefined, subscribe: () => () => undefined } as never,
    tools,
  });
  return tools.get('fs.search') as Tool;
};

const session: Session = {
  id: 'session-ava',
  agent: { id: 'ava', name: 'ava' },
  status: 'running',
  messages: [],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

const search = (tool: Tool, input: JsonObject) => tool.execute(input, session, {});

const rootWith = async (content: string): Promise<string> => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-break-'));
  await writeFile(path.join(root, 'notes.md'), content);
  return root;
};

test('a query with a line break is refused instead of answered with no matches', async () => {
  const root = await rootWith('function greet(name) {\n  return `hi ${name}`;\n}\n');
  const tool = await searchUnder(root);

  // Both ways a search is aimed: a walk of the root and a file named outright.
  for (const input of [
    { query: 'greet(name) {\n  return' },
    { query: 'greet(name) {\r\n  return', path: 'notes.md' },
    { query: '\n' },
  ]) {
    await assert.rejects(search(tool, input), (error: Error) => {
      assert.match(error.message, /line break/);
      assert.match(error.message, /matches within one line/);
      assert.match(error.message, /search for one line of it/i);
      return true;
    });
  }
});

test('a query without a line break still finds its line', async () => {
  const root = await rootWith('function greet(name) {\n  return `hi ${name}`;\n}\n');
  const tool = await searchUnder(root);

  const result = (await search(tool, { query: 'greet(name) {' })) as { matches: Array<{ line: number }> };
  assert.deepEqual(
    result.matches.map((match) => match.line),
    [1],
  );
});

test('a carriage return alone is still searched, since a CRLF line keeps it at its end', async () => {
  // A file with Windows line endings is split at `\n`, so each line still
  // ends in `\r` and a query ending in one can match. Only `\n` makes a
  // query unmatchable.
  const root = await rootWith('first\r\nsecond\r\n');
  const tool = await searchUnder(root);

  const result = (await search(tool, { query: 'first\r' })) as { matches: Array<{ line: number }> };
  assert.deepEqual(
    result.matches.map((match) => match.line),
    [1],
  );
});
