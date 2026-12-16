import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ToolRegistry, type JsonObject, type Session, type Tool } from '@stratusagent/core';

import { createFsPlugin } from '../src/index.ts';

// `fs.search` is `safe`, so it runs with nobody watching, and a search for
// text that isn't there reads every file under its root. When the turn is
// stopped, the runner stops waiting for the call after a short grace; these
// pin that the search stops too, instead of reading on to the end of the
// walk for an answer nobody will see.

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

const search = (tool: Tool, input: JsonObject, signal: AbortSignal) => tool.execute(input, session, { signal });

/** A root holding one folder of `files` small files, none of them holding "needle". */
const haystack = async (files: number): Promise<string> => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-stop-'));
  await mkdir(path.join(root, 'hay'));
  await Promise.all(Array.from({ length: files }, (_, file) => writeFile(path.join(root, 'hay', `f${file}.txt`), 'hay\n')));
  return root;
};

test('a search asked for after the turn was stopped reads nothing', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-stop-'));
  await writeFile(path.join(root, 'notes.md'), 'a needle in here\n');
  const tool = await searchUnder(root);
  const stopped = new AbortController();
  stopped.abort();

  // Neither the walk nor a file named outright: a match is there to be
  // found, so a result coming back at all means the file was read.
  for (const input of [{ query: 'needle' }, { query: 'needle', path: 'notes.md' }]) {
    await assert.rejects(search(tool, input, stopped.signal), (error: Error) => {
      assert.match(error.message, /turn was stopped before fs\.search began, so nothing was searched/);
      return true;
    });
  }
});

test('a stop during a walk ends the search instead of reading on to the end', async () => {
  // One folder, so the files come from a single directory read and only a
  // check between files can stop the walk.
  const root = await haystack(2_000);
  const tool = await searchUnder(root);
  const controller = new AbortController();

  const searching = search(tool, { query: 'needle' }, controller.signal);
  setImmediate(() => controller.abort());

  await assert.rejects(searching, (error: Error) => {
    assert.match(error.message, /turn was stopped, so fs\.search stopped after looking through \d+ files? under its root/);
    const looked = Number(/looking through (\d+) file/.exec(error.message)?.[1]);
    assert.ok(looked < 2_000, `it stopped partway, not after all 2,000 files (looked through ${looked})`);
    assert.match(error.message, /search again if it's still wanted/);
    return true;
  });
});

test('a stop while reading a file named outright ends the search partway through it', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-stop-'));
  // About 2 MB of short lines: past the walk limit, so only a file named
  // outright is read whole, and it is streamed in many reads.
  await writeFile(path.join(root, 'big.log'), 'hay\n'.repeat(500_000));
  const tool = await searchUnder(root);
  const controller = new AbortController();

  const searching = search(tool, { query: 'needle', path: 'big.log' }, controller.signal);
  setImmediate(() => controller.abort());

  await assert.rejects(searching, (error: Error) => {
    assert.match(error.message, /turn was stopped, so fs\.search stopped partway through big\.log/);
    return true;
  });
});

test('a stop while reading a file that is one long line ends the search partway through it', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-stop-'));
  // No newline at all: past the clip the line is read on to its end, which
  // here is the end of the file, so no line comes back to check between.
  await writeFile(path.join(root, 'one-line.min.js'), 'a'.repeat(2_000_000));
  const tool = await searchUnder(root);
  const controller = new AbortController();

  const searching = search(tool, { query: 'needle', path: 'one-line.min.js' }, controller.signal);
  setImmediate(() => controller.abort());

  await assert.rejects(searching, (error: Error) => {
    assert.match(error.message, /turn was stopped, so fs\.search stopped partway through one-line\.min\.js/);
    return true;
  });
});

test('a search that is never stopped answers as before', async () => {
  const root = await haystack(3);
  await writeFile(path.join(root, 'hay', 'found.txt'), 'the needle\n');
  const tool = await searchUnder(root);
  const controller = new AbortController();

  const result = await search(tool, { query: 'needle' }, controller.signal) as JsonObject;
  assert.deepEqual(result.matches, [{ path: path.join('hay', 'found.txt'), line: 1, text: 'the needle' }]);
  assert.equal(result.truncated, false);
});
