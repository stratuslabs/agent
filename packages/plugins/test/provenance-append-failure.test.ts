import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, open, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createFileLedger, LEDGER_FILENAME } from '../src/index.ts';

// A ledger write that lands only part of its bytes (a full disk, a file-size
// limit) or lands part and then fails. Every FileHandle shares one prototype,
// so the next write that carries a record is cut, and everything after it,
// the recovery included, goes through untouched.
const cutNextRecordWrite = async (
  t: TestContext,
  how: {
    /** How many of the record's bytes land. */
    keep: (length: number) => number;
    /** Reject after landing them, rather than reporting a short count. */
    reject?: boolean;
    /** Runs once the cut bytes are on disk, before the ledger sees the result. */
    after?: () => Promise<void>;
    /** Runs before the cut write, as a peer's append landing first would. */
    before?: () => Promise<void>;
  },
): Promise<void> => {
  const probe = await open(path.join(await mkdtemp(path.join(os.tmpdir(), 'stratus-ledger-probe-')), 'probe'), 'w');
  const proto = Object.getPrototypeOf(probe) as { write: (...args: unknown[]) => Promise<{ bytesWritten: number }> };
  await probe.close();
  const original = proto.write;
  let armed = true;
  t.mock.method(proto, 'write', async function (this: unknown, buffer: unknown, offset: number, length: number, ...rest: unknown[]) {
    if (armed && Buffer.isBuffer(buffer) && buffer.includes('"path"')) {
      armed = false;
      await how.before?.();
      const landed = how.keep(length);
      const result = landed > 0 ? await original.call(this, buffer, offset, landed, ...rest) : { bytesWritten: 0 };
      await how.after?.();
      if (how.reject === true) {
        throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
      }
      return { ...result, buffer };
    }
    return original.call(this, buffer, offset, length, ...rest);
  });
};

const setup = async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'stratus-ledger-torn-'));
  const ledger = createFileLedger((agentId) => path.join(home, agentId));
  const file = path.join(home, 'ava', LEDGER_FILENAME);
  return { home, ledger, file };
};

test('a record cut short leaves a ledger that still reads, and the next record lands whole', async (t) => {
  const { ledger, file } = await setup();
  await ledger.recordWrite('ava', '/notes/first.md', 'external');

  await cutNextRecordWrite(t, { keep: (length) => Math.floor(length / 2) });
  await assert.rejects(() => ledger.recordWrite('ava', '/notes/second.md', 'external'), /Short write/);
  t.mock.restoreAll();

  // The record that landed whole still stands; the one that did not is gone,
  // as its write never went ahead.
  assert.deepEqual(await ledger.snapshot('ava'), { '/notes/first.md': 'external' });
  await ledger.recordWrite('ava', '/notes/third.md', 'unknown');
  assert.deepEqual(await ledger.snapshot('ava'), { '/notes/first.md': 'external', '/notes/third.md': 'unknown' });
  // Blanked in place, not cut: the file only ever grows, and the next
  // record starts a line of its own.
  assert.match(await readFile(file, 'utf8'), /^\{"path":"\/notes\/first\.md".*\n +\n\{"path":"\/notes\/third\.md".*\n$/);
});

test('a write that lands part of its bytes and then fails is recovered the same way, and its error stands', async (t) => {
  const { ledger } = await setup();
  await ledger.recordWrite('ava', '/notes/first.md', 'external');

  await cutNextRecordWrite(t, { keep: (length) => length - 3, reject: true });
  await assert.rejects(() => ledger.recordWrite('ava', '/notes/second.md', 'unknown'), { code: 'ENOSPC' });
  t.mock.restoreAll();

  assert.deepEqual(await ledger.snapshot('ava'), { '/notes/first.md': 'external' });
  await ledger.recordWrite('ava', '/notes/second.md', 'unknown');
  assert.deepEqual(await ledger.snapshot('ava'), { '/notes/first.md': 'external', '/notes/second.md': 'unknown' });
});

test('whole records ahead of the cut in one write are kept: over-marking is the safe direction', async (t) => {
  const { ledger } = await setup();
  const first = `${JSON.stringify({ path: '/tree/a.md', trust: 'external', at: new Date(0).toISOString() })}\n`.length;
  // Lands the first record whole and a few bytes of the second.
  await cutNextRecordWrite(t, { keep: () => first + 5 });
  await assert.rejects(() => ledger.recordWrites!('ava', [['/tree/a.md', 'external'], ['/tree/b.md', 'external']]), /Short write/);
  t.mock.restoreAll();

  const recorded = await ledger.snapshot('ava');
  assert.equal(recorded['/tree/a.md'], 'external');
  assert.equal(recorded['/tree/b.md'], undefined);
  await ledger.recordWrite('ava', '/tree/b.md', 'external');
  assert.deepEqual(await ledger.snapshot('ava'), { '/tree/a.md': 'external', '/tree/b.md': 'external' });
});

test('a record that landed whole but for its newline stands: a peer may already have written on the strength of it', async (t) => {
  const { home, ledger } = await setup();
  await ledger.recordWrite('ava', '/notes/first.md', 'external');
  // A second process over the same workspace reads the ledger between the
  // cut write and its recovery, finds the path already labelled, records
  // nothing and goes on to write the file.
  const peer = createFileLedger((agentId) => path.join(home, agentId));
  await cutNextRecordWrite(t, {
    keep: (length) => length - 1,
    after: () => peer.recordWrite('ava', '/notes/second.md', 'external'),
  });
  await assert.rejects(() => ledger.recordWrite('ava', '/notes/second.md', 'external'), /Short write/);
  t.mock.restoreAll();

  assert.deepEqual(await ledger.snapshot('ava'), { '/notes/first.md': 'external', '/notes/second.md': 'external' });
  await ledger.recordWrite('ava', '/notes/third.md', 'unknown');
  assert.deepEqual(await peer.snapshot('ava'), {
    '/notes/first.md': 'external',
    '/notes/second.md': 'external',
    '/notes/third.md': 'unknown',
  });
});

test('a write that landed nothing leaves the ledger byte for byte as it was', async (t) => {
  const { ledger, file } = await setup();
  await ledger.recordWrite('ava', '/notes/first.md', 'external');
  const before = await readFile(file);

  await cutNextRecordWrite(t, { keep: () => 0 });
  await assert.rejects(() => ledger.recordWrite('ava', '/notes/second.md', 'external'), /Short write/);
  t.mock.restoreAll();

  assert.deepEqual(await readFile(file), before);
});

test('bytes a peer appended ahead of the cut record are never overwritten', async (t) => {
  const { ledger, file } = await setup();
  await ledger.recordWrite('ava', '/notes/first.md', 'external');
  const peer = `${JSON.stringify({ path: '/notes/peer.md', trust: 'unknown', at: 'y' })}\n`;

  // A peer's record lands between the size this write measured and its own
  // bytes, so what follows that size is not this write's to blank.
  await cutNextRecordWrite(t, { keep: (length) => Math.floor(length / 2), before: () => appendFile(file, peer) });
  await assert.rejects(() => ledger.recordWrite('ava', '/notes/second.md', 'external'), /Short write/);
  t.mock.restoreAll();

  const raw = await readFile(file, 'utf8');
  assert.ok(raw.includes(peer), 'the peer record was touched');
  assert.match(raw, /\{"path":"\/notes\/second\.md","tr[^\n]*$/);
});

test('bytes past this write\'s start that it did not send are left alone, even an unterminated piece', async (t) => {
  const { ledger, file } = await setup();
  await ledger.recordWrite('ava', '/notes/first.md', 'external');
  // This write lands nothing, and what follows the size it measured is a
  // peer's record still landing: not this write's to blank.
  const inFlight = '{"path":"/notes/peer.md","tru';
  await cutNextRecordWrite(t, { keep: () => 0, after: () => appendFile(file, inFlight) });
  await assert.rejects(() => ledger.recordWrite('ava', '/notes/second.md', 'external'), /Short write/);
  t.mock.restoreAll();

  assert.ok((await readFile(file, 'utf8')).endsWith(`\n${inFlight}`), 'the peer bytes were touched');
});

test('a ledger whose last line has no newline (a hand edit) takes the next record on a line of its own', async () => {
  const { ledger, file } = await setup();
  await ledger.recordWrite('ava', '/notes/first.md', 'external');
  await ledger.recordWrite('ava', '/notes/kept.md', 'unknown');
  // An operator removed the first record by hand, and the editor saved the
  // file without a final newline.
  const lines = (await readFile(file, 'utf8')).trimEnd().split('\n');
  await writeFile(file, lines.slice(1).join('\n'), { mode: 0o600 });

  await ledger.recordWrite('ava', '/notes/next.md', 'external');
  assert.deepEqual(await ledger.snapshot('ava'), { '/notes/kept.md': 'unknown', '/notes/next.md': 'external' });
});

test('a ledger name swapped for another file before recovery leaves that file alone', async (t) => {
  const { ledger, file } = await setup();
  await ledger.recordWrite('ava', '/notes/first.md', 'external');
  let decoy = '';

  await cutNextRecordWrite(t, {
    keep: (length) => Math.floor(length / 2),
    // Same bytes, different file: only the inode tells them apart.
    after: async () => {
      decoy = await readFile(file, 'utf8');
      await rename(file, `${file}.moved`);
      await writeFile(file, decoy, { mode: 0o600 });
    },
  });
  await assert.rejects(() => ledger.recordWrite('ava', '/notes/second.md', 'external'), /Short write/);
  t.mock.restoreAll();

  assert.equal(await readFile(file, 'utf8'), decoy);
});
