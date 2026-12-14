import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fsPromises, { mkdtemp, open, readFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { createFileMemoryStore } from '../src/index.ts';

// A disk that fills (ENOSPC) or a file-size limit (EFBIG) in the middle of an
// append: Node's appendFile has already written part of the line when it
// rejects, and that part stays in the file. These tests stand in for the full
// disk by making appendFile do exactly that. Its own file, because the stub
// replaces a builtin for the whole process while it is in place.

const tempDir = () => mkdtemp(path.join(os.tmpdir(), 'stratus-memory-append-'));

const entryLine = (id: string, agentId: string, content: string, createdAt: string): string =>
  `${JSON.stringify({ id, agentId, content, createdAt })}\n`;

const noSpace = (): NodeJS.ErrnoException =>
  Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', errno: -28, syscall: 'write' });

const realAppendFile = fsPromises.appendFile;

/**
 * Make the next appendFile to `filePath` write `before` (another writer's
 * record, if any) and then only the first `keep` bytes of its own line, and
 * reject the way a full disk does. Returns the restore step.
 */
const failNextAppendPartway = (
  t: TestContext,
  filePath: string,
  keep: number,
  before = '',
): (() => void) => {
  const stub = t.mock.method(fsPromises, 'appendFile', async (...args: Parameters<typeof realAppendFile>) => {
    const [file, data, options] = args;
    if (file !== filePath) {
      return realAppendFile(...args);
    }
    if (before.length > 0) {
      await realAppendFile(file, before, options);
    }
    await realAppendFile(file, Buffer.from(String(data), 'utf8').subarray(0, keep), options);
    throw noSpace();
  });
  syncBuiltinESMExports();
  return () => {
    stub.mock.restore();
    syncBuiltinESMExports();
  };
};

/** The file is `intact` followed by `blanked` NUL bytes and nothing else. */
const assertBlankedAfter = async (filePath: string, intact: Buffer, blanked: number): Promise<void> => {
  const after = await readFile(filePath);
  assert.deepEqual(after.subarray(0, intact.length), intact);
  assert.deepEqual(after.subarray(intact.length), Buffer.alloc(blanked));
};

test('a remember cut short by a full disk is blanked, and every earlier fact still reads', async (t) => {
  const filePath = path.join(await tempDir(), 'memory.jsonl');
  const store = createFileMemoryStore(filePath);
  await store.append('ava', 'the staging cluster is named tortoise');
  await store.append('ava', 'deploys go out on Tuesdays');
  const intact = await readFile(filePath);

  const restore = failNextAppendPartway(t, filePath, 40);
  try {
    await assert.rejects(() => store.append('ava', 'a fact the disk had no room for'), { code: 'ENOSPC' });
  } finally {
    restore();
  }

  // Nothing of the failed record is left to fuse with the next append.
  await assertBlankedAfter(filePath, intact, 40);
  assert.equal((await store.list('ava')).entries.length, 2);
  // A fresh store is a daemon restart.
  const restarted = createFileMemoryStore(filePath);
  assert.equal((await restarted.search('ava', 'tortoise')).entries.length, 1);

  // Once there is room again, remembering works as before.
  await restarted.append('ava', 'the on-call rotation changes on Mondays');
  assert.deepEqual(
    (await restarted.list('ava')).entries.map((entry) => entry.content).sort(),
    ['deploys go out on Tuesdays', 'the on-call rotation changes on Mondays', 'the staging cluster is named tortoise'],
  );
});

test('a forget cut short by a full disk is blanked too', async (t) => {
  const filePath = path.join(await tempDir(), 'memory.jsonl');
  const store = createFileMemoryStore(filePath);
  const kept = await store.append('ava', 'the staging cluster is named tortoise');
  const intact = await readFile(filePath);

  const restore = failNextAppendPartway(t, filePath, 12);
  try {
    await assert.rejects(() => store.forget('ava', kept.id), { code: 'ENOSPC' });
  } finally {
    restore();
  }

  await assertBlankedAfter(filePath, intact, 12);
  assert.deepEqual((await store.list('ava')).entries.map((entry) => entry.id), [kept.id]);
});

test('a record another writer appended first is never touched, even when this append tore', async (t) => {
  const filePath = path.join(await tempDir(), 'memory.jsonl');
  const store = createFileMemoryStore(filePath);
  await store.append('ava', 'the staging cluster is named tortoise');
  const intact = await readFile(filePath, 'utf8');
  // A second process's append that landed between this one's look at the
  // file and its own write: only bytes this append wrote may be blanked.
  const other = entryLine('ava:memory:other', 'ava', 'written by another process', '2026-12-14T05:00:00.000Z');

  // Longer than the other record and the torn piece together, so only the
  // bytes themselves can tell the two writers apart.
  const long = `a fact the disk had no room for: ${'the detail that made it long, '.repeat(12)}`;
  const restore = failNextAppendPartway(t, filePath, 40, other);
  try {
    await assert.rejects(() => store.append('ava', long), { code: 'ENOSPC' });
  } finally {
    restore();
  }

  const after = await readFile(filePath, 'utf8');
  assert.ok(after.startsWith(`${intact}${other}`), 'the other writer’s record is still in the file');
});

test('a record another writer appends while the torn piece is being blanked survives it', async (t) => {
  const filePath = path.join(await tempDir(), 'memory.jsonl');
  const store = createFileMemoryStore(filePath);
  await store.append('ava', 'the staging cluster is named tortoise');
  const other = entryLine('ava:memory:other', 'ava', 'written by another process', '2026-12-14T05:00:00.000Z');

  // The other append completes right after recovery has read the torn piece
  // back and before it acts on it: the moment a cut back to the old size
  // would take the other record with it.
  let failed = false;
  let landed = false;
  const probe = await open(filePath, 'r');
  const handleProto = Object.getPrototypeOf(probe) as { read: (...args: unknown[]) => Promise<unknown> };
  await probe.close();
  const realRead = handleProto.read;
  t.mock.method(handleProto, 'read', async function (this: unknown, ...args: unknown[]) {
    const result = await realRead.apply(this, args);
    if (failed && !landed) {
      landed = true;
      await realAppendFile(filePath, other);
    }
    return result;
  });
  const stub = t.mock.method(fsPromises, 'appendFile', async (...args: Parameters<typeof realAppendFile>) => {
    const [file, data, options] = args;
    if (file !== filePath || failed) {
      return realAppendFile(...args);
    }
    failed = true;
    await realAppendFile(file, Buffer.from(String(data), 'utf8').subarray(0, 40), options);
    throw noSpace();
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(() => store.append('ava', 'a fact the disk had no room for'), { code: 'ENOSPC' });
  } finally {
    stub.mock.restore();
    syncBuiltinESMExports();
  }

  assert.ok(landed, 'the other append ran during recovery');
  assert.ok((await readFile(filePath, 'utf8')).endsWith(other), 'the other writer’s record is still in the file');
  assert.deepEqual(
    (await createFileMemoryStore(filePath).list('ava')).entries.map((entry) => entry.content).sort(),
    ['the staging cluster is named tortoise', 'written by another process'],
  );
});

test('an append that wrote nothing before the disk filled leaves the file as it was', async (t) => {
  const filePath = path.join(await tempDir(), 'memory.jsonl');
  const store = createFileMemoryStore(filePath);
  await store.append('ava', 'the staging cluster is named tortoise');
  const intact = await readFile(filePath);

  const restore = failNextAppendPartway(t, filePath, 0);
  try {
    await assert.rejects(() => store.append('ava', 'a fact the disk had no room for'), { code: 'ENOSPC' });
  } finally {
    restore();
  }

  assert.deepEqual(await readFile(filePath), intact);
  assert.equal((await store.list('ava')).entries.length, 1);
});

test('an append that landed whole before it failed keeps its record', async (t) => {
  const filePath = path.join(await tempDir(), 'memory.jsonl');
  const store = createFileMemoryStore(filePath);
  await store.append('ava', 'the staging cluster is named tortoise');
  const intact = await readFile(filePath, 'utf8');

  // Every byte written, then a failure (a close that reported EIO, say):
  // the record is whole and readable, so there is nothing to blank.
  const restore = failNextAppendPartway(t, filePath, Number.MAX_SAFE_INTEGER);
  try {
    await assert.rejects(() => store.append('ava', 'deploys go out on Tuesdays'), { code: 'ENOSPC' });
  } finally {
    restore();
  }

  assert.ok((await readFile(filePath, 'utf8')).startsWith(intact));
  assert.deepEqual(
    (await store.list('ava')).entries.map((entry) => entry.content).sort(),
    ['deploys go out on Tuesdays', 'the staging cluster is named tortoise'],
  );
});
