import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, open, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  InMemoryAgentMemoryStore,
  MEMORY_ENTRY_MAX_BYTES,
  MEMORY_READ_MAX_BYTES,
  memoryContentByteLength,
  type MemoryEntry,
  type AgentMemoryStore,
} from '@stratusagent/core';

import { createFileMemoryStore, createShardedFileMemoryStore, withLegacyDefaultMemories } from '../src/index.ts';

const tempDir = () => mkdtemp(path.join(os.tmpdir(), 'stratus-memory-'));

const entryLine = (id: string, agentId: string, content: string, createdAt: string): string =>
  `${JSON.stringify({ id, agentId, content, createdAt })}\n`;

test('a fact remembered through one store is recalled through a fresh store over the same file', async () => {
  const filePath = path.join(await tempDir(), 'memory.jsonl');
  const first = createFileMemoryStore(filePath);
  await first.append('ava', 'the deploy password hint lives in the vault');

  // A new store instance is a daemon restart: no process-lifetime caching.
  const second = createFileMemoryStore(filePath);
  const found = await second.search('ava', 'vault deploy');
  assert.equal(found.entries.length, 1);
  assert.match(found.entries[0]?.content ?? '', /vault/);
});

test('a populated pre-existing JSONL is recallable with no import step', async () => {
  const filePath = path.join(await tempDir(), 'memory.jsonl');
  // Written by an older install — no store, no index, just the record.
  await writeFile(
    filePath,
    entryLine('ava:memory:one', 'ava', 'the staging cluster is named tortoise', '2026-01-01T00:00:00.000Z')
    + entryLine('ava:memory:two', 'ava', 'the prod cluster is named hare', '2026-01-02T00:00:00.000Z'),
  );
  const store = createFileMemoryStore(filePath);
  assert.equal((await store.search('ava', 'tortoise')).entries.length, 1);
  assert.equal((await store.search('ava', 'cluster')).entries.length, 2);
  assert.equal((await store.list('ava')).entries.length, 2);
});

test('deleting the index reproduces it; a stale schema stamp rebuilds rather than errors', async () => {
  const filePath = path.join(await tempDir(), 'memory.jsonl');
  const store = createFileMemoryStore(filePath);
  await store.append('ava', 'facts about the heron rookery', {
    kind: 'semantic',
    about: ['heron rookery'],
    validUntil: '2030-01-01T00:00:00.000Z',
  });
  const before = await store.search('ava', 'heron');
  assert.equal(before.entries.length, 1);
  // Every field is derived from the record, so the comparison is over all
  // of them — except `usage`, which is the one thing the index holds that
  // the record does not, and which a rebuild is documented to lose.
  const facts = (result: { entries: MemoryEntry[] }): MemoryEntry[] =>
    result.entries.map(({ usage: _usage, ...entry }) => entry);

  // Delete the index out from under a fresh store: same answers.
  await rm(`${filePath}.index`);
  const rebuilt = createFileMemoryStore(filePath);
  const afterDelete = await rebuilt.search('ava', 'heron');
  assert.deepEqual(facts(afterDelete), facts(before));
  assert.deepEqual(afterDelete.entries[0]?.about, ['heron rookery']);
  assert.equal(afterDelete.entries[0]?.kind, 'semantic');
  // The counters reset while no fact is lost — the stated bargain.
  assert.equal(before.entries[0]?.usage?.recallCount, 1);
  assert.equal(afterDelete.entries[0]?.usage?.recallCount, 1);

  // A wrong schema stamp is a rebuild trigger, not an error.
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(`${filePath}.index`);
  db.exec("UPDATE meta SET value = '0' WHERE key = 'schema_version'");
  db.close();
  const restamped = createFileMemoryStore(filePath);
  assert.deepEqual(facts(await restamped.search('ava', 'heron')), facts(before));
});

test('an entry appended to the JSONL by hand — daemon stopped or crashed mid-write — is recallable', async () => {
  const filePath = path.join(await tempDir(), 'memory.jsonl');
  const store = createFileMemoryStore(filePath);
  await store.append('ava', 'the original fact about ospreys');
  assert.equal((await store.search('ava', 'ospreys')).entries.length, 1);

  // Appended outside any store — an operator with a text editor, or the
  // crash case: JSONL landed, index write never happened.
  await appendFile(filePath, entryLine('ava:memory:hand', 'ava', 'a hand-written fact about kestrels', new Date().toISOString()));
  const found = await store.search('ava', 'kestrels');
  assert.equal(found.entries.length, 1);
  assert.equal(found.entries[0]?.id, 'ava:memory:hand');
});

test('an in-place edit rebuilds the index rather than being half-believed — even with an append after it', async () => {
  const filePath = path.join(await tempDir(), 'memory.jsonl');
  const store = createFileMemoryStore(filePath);
  await store.append('ava', 'the alpha word');
  await store.append('ava', 'an unrelated anchor fact');
  assert.equal((await store.search('ava', 'alpha')).entries.length, 1);

  // Fix a "typo" in the earlier entry without changing its length — the
  // edit an offset-plus-last-id watermark passes right over.
  const raw = await readFile(filePath, 'utf8');
  await writeFile(filePath, raw.replace('the alpha word', 'the omega word'));
  // And a normal append on top, so the tail-index path is the tempting one.
  await appendFile(filePath, entryLine('ava:memory:after', 'ava', 'appended after the edit', new Date().toISOString()));

  assert.equal((await store.search('ava', 'alpha')).entries.length, 0);
  assert.equal((await store.search('ava', 'omega')).entries.length, 1);
  assert.equal((await store.search('ava', 'appended')).entries.length, 1);
});

test('a second process appending while the first searches is never lost', async () => {
  const filePath = path.join(await tempDir(), 'memory.jsonl');
  const indexer = createFileMemoryStore(filePath);
  const writer = createFileMemoryStore(filePath);
  for (let i = 0; i < 50; i += 1) {
    await writer.append('ava', `seed fact number ${i}`);
  }
  // Interleave a search (which indexes) with concurrent appends.
  await Promise.all([
    indexer.search('ava', 'seed fact'),
    writer.append('ava', 'the racing fact about swifts'),
    writer.append('ava', 'another racing fact about swallows'),
  ]);
  assert.equal((await indexer.search('ava', 'swifts')).entries.length, 1);
  assert.equal((await indexer.search('ava', 'swallows')).entries.length, 1);
});

test('forget appends a tombstone: out of recall, list, and the audit read still shows it', async () => {
  const filePath = path.join(await tempDir(), 'memory.jsonl');
  const store = createFileMemoryStore(filePath);
  const kept = await store.append('ava', 'the kept fact about badgers');
  const dropped = await store.append('ava', 'the dropped fact about badgers');
  assert.equal((await store.search('ava', 'badgers')).entries.length, 2);

  assert.equal(await store.forget('ava', dropped.id), true);
  assert.equal(await store.forget('ava', dropped.id), false);
  assert.equal(await store.forget('scout', kept.id), false, 'another agent cannot forget it');

  assert.deepEqual((await store.search('ava', 'badgers')).entries.map((entry) => entry.id), [kept.id]);
  assert.deepEqual((await store.list('ava', { limit: 10 })).entries.map((entry) => entry.id), [kept.id]);

  const audit = await store.audit('ava');
  assert.equal(audit.length, 2);
  assert.ok(audit.find((entry) => entry.id === dropped.id)?.forgottenAt);

  // The record is still append-only: both original lines are still there.
  const raw = await readFile(filePath, 'utf8');
  assert.match(raw, /the dropped fact about badgers/);
  assert.match(raw, /"forgets"/);
});

test('the built-in stratus agent recalls and forgets memories stored under a legacy default id', async () => {
  const filePath = path.join(await tempDir(), 'memory.jsonl');
  const raw = createFileMemoryStore(filePath);
  await raw.append('demo-agent', 'the legacy fact about foxes');
  await raw.append('anthropic-agent', 'the legacy fact about wolves');
  const store = withLegacyDefaultMemories(raw);
  await store.append('stratus', 'the new fact about foxes');

  const foxes = await store.search('stratus', 'foxes');
  assert.equal(foxes.entries.length, 2, 'inherited entries are findable, not only listable');

  const legacyId = foxes.entries.find((entry) => entry.agentId === 'demo-agent')?.id;
  assert.ok(legacyId);
  assert.equal(await store.forget('stratus', legacyId), true);
  assert.equal((await store.search('stratus', 'foxes')).entries.length, 1);
  assert.ok((await store.audit('stratus')).find((entry) => entry.id === legacyId)?.forgottenAt);

  // The bound applies after the merge: a busy legacy id cannot crowd the rest out.
  for (let i = 0; i < 10; i += 1) {
    await raw.append('demo-agent', `legacy filler ${i}`);
  }
  const bounded = await store.list('stratus', { limit: 3 });
  assert.equal(bounded.entries.length, 3);
  assert.equal(bounded.truncated, true);
});

test('agent A cannot recall agent B’s entries', async () => {
  const filePath = path.join(await tempDir(), 'memory.jsonl');
  const store = createFileMemoryStore(filePath);
  await store.append('ava', 'the shared word is periwinkle');
  await store.append('scout', 'the shared word is periwinkle');
  const forScout = await store.search('scout', 'periwinkle');
  assert.equal(forScout.entries.length, 1);
  assert.equal(forScout.entries[0]?.agentId, 'scout');
});

test('recall over thousands of entries returns bounded results, and both stores agree — ties included', async () => {
  const filePath = path.join(await tempDir(), 'memory.jsonl');
  const fileStore = createFileMemoryStore(filePath);
  let lines = '';
  for (let i = 0; i < 3000; i += 1) {
    // Ids match the in-memory store's counter ids exactly: the tie-break is
    // id comparison, so parity is only meaningful over identical ids.
    lines += entryLine(`ava:memory:${i + 1}`, 'ava', `numbered fact ${i} about the archive`, `2026-01-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`);
  }
  await writeFile(filePath, lines);

  const clock = { value: new Date(0) };
  const memStore = new InMemoryAgentMemoryStore({ now: () => clock.value });
  const seeded: AgentMemoryStore = memStore;
  for (let i = 0; i < 3000; i += 1) {
    clock.value = new Date(`2026-01-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`);
    await seeded.append('ava', `numbered fact ${i} about the archive`);
  }

  const fromFile = await fileStore.search('ava', 'archive', { limit: 7 });
  const fromMemory = await seeded.search('ava', 'archive', { limit: 7 });
  assert.equal(fromFile.entries.length, 7);
  assert.equal(fromFile.truncated, true);
  // Same createdAt keys and plenty of ties: the ordering must match entry for
  // entry by (createdAt desc, id asc) — the case that separates a specified
  // ordering from an incidental one.
  assert.deepEqual(
    fromFile.entries.map((entry) => `${entry.createdAt} ${entry.content}`),
    fromMemory.entries.map((entry) => `${entry.createdAt} ${entry.content}`),
  );
  const bytes = fromFile.entries.reduce((sum, entry) => sum + memoryContentByteLength(entry.content), 0);
  assert.ok(bytes <= MEMORY_READ_MAX_BYTES);
});

test('awkward queries against the FTS index are searches, never syntax errors', async () => {
  const filePath = path.join(await tempDir(), 'memory.jsonl');
  const store = createFileMemoryStore(filePath);
  await store.append('ava', 'the C build AND the c runtime');
  for (const query of ['C++', 'what "did I say', "quote ' inside", 'this AND that', 'NEAR(x y)', '"""']) {
    const result = await store.search('ava', query);
    assert.ok(Array.isArray(result.entries), `query ${JSON.stringify(query)} should search, not throw`);
  }
  assert.equal((await store.search('ava', 'C++')).entries.length, 1, 'C++ finds the c token');
  assert.equal((await store.search('ava', 'this AND that')).entries.length, 0, 'AND is a word, not an operator');
});

test('a search of a record never written finds nothing and creates nothing', async () => {
  // `stratus memory search <agent>` with a mistyped id, or an agent's first
  // recall before it has remembered anything: a read, so it must not leave a
  // directory and an index database behind.
  const home = await tempDir();
  const agentsDir = path.join(home, 'agents');
  const sharded = createShardedFileMemoryStore((agentId) => path.join(agentsDir, agentId, 'memory.jsonl'), home);
  for (const strategy of ['recency', 'hybrid'] as const) {
    assert.deepEqual(await sharded.search('ghost', 'deploy vault', { strategy }), { entries: [], truncated: false, strategy });
  }
  await assert.rejects(async () => stat(agentsDir), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');

  // Once there is a record, search indexes and finds it as before.
  await sharded.append('ghost', 'the deploy password hint lives in the vault');
  assert.equal((await sharded.search('ghost', 'deploy vault')).entries.length, 1);
  await stat(path.join(agentsDir, 'ghost', 'memory.jsonl.index'));
});

test('a pin or re-assert on a record never written is refused and creates nothing', async () => {
  // `stratus memory pin <agent> <id>` with a mistyped agent id: the refusal
  // is the whole answer, so it must not leave a directory and a lock file
  // behind, as `forget` and `unpin` already do not.
  const home = await tempDir();
  const agentsDir = path.join(home, 'agents');
  const sharded = createShardedFileMemoryStore((agentId) => path.join(agentsDir, agentId, 'memory.jsonl'), home);
  await assert.rejects(() => sharded.pin!('ghost', 'm1'), /No live memory entry with id m1/);
  assert.equal(await sharded.reassertTrust!('ghost', 'm1', 'user'), false);
  await assert.rejects(async () => stat(agentsDir), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');

  // Once there is a record, both lock, check and write as before.
  const entry = await sharded.append('ghost', 'the deploy password hint lives in the vault');
  assert.equal((await sharded.pin!('ghost', entry.id)).pinned, true);
  assert.equal(await sharded.reassertTrust!('ghost', entry.id, 'user'), true);
  await assert.rejects(() => sharded.pin!('ghost', 'm1'), /No live memory entry with id m1/);
  assert.equal(await sharded.reassertTrust!('ghost', 'm1', 'user'), false);
});

test('the file store refuses an over-cap fact and the record stays clean', async () => {
  const filePath = path.join(await tempDir(), 'memory.jsonl');
  const store = createFileMemoryStore(filePath);
  await assert.rejects(() => store.append('ava', 'z'.repeat(MEMORY_ENTRY_MAX_BYTES + 1)), /capped/);
  await assert.rejects(async () => stat(filePath), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
});

test('an append after a hand edit that dropped the trailing newline keeps the record parseable', async () => {
  const filePath = path.join(await tempDir(), 'memory.jsonl');
  const store = createFileMemoryStore(filePath);
  await store.append('ava', 'the first fact about terns');
  // An operator adds a line with a tool that writes no trailing newline.
  const handLine = entryLine('ava:memory:hand', 'ava', 'a hand-written fact about gulls', new Date().toISOString());
  await appendFile(filePath, handLine.trimEnd());

  await store.append('ava', 'the next fact about puffins');
  const { entries } = await store.list('ava');
  assert.deepEqual(
    entries.map((entry) => entry.content).sort(),
    ['a hand-written fact about gulls', 'the first fact about terns', 'the next fact about puffins'],
  );
  assert.equal((await store.search('ava', 'gulls')).entries.length, 1);
  assert.equal((await store.search('ava', 'puffins')).entries.length, 1);
});

test('a hand-added line that parses but is not a record fails with the error that names the file', async () => {
  const filePath = path.join(await tempDir(), 'memory.jsonl');
  const store = createFileMemoryStore(filePath);
  await store.append('ava', 'a well-formed fact');
  await appendFile(filePath, 'null\n');
  await assert.rejects(() => store.list('ava'), /invalid line.*memory\.jsonl/);
  await assert.rejects(() => store.search('ava', 'fact'), /invalid line.*memory\.jsonl/);

  const missingField = path.join(await tempDir(), 'memory.jsonl');
  await writeFile(missingField, `${JSON.stringify({ id: 'x', agentId: 'ava', content: 'no createdAt' })}\n`);
  await assert.rejects(() => createFileMemoryStore(missingField).list('ava'), /invalid line.*memory\.jsonl/);
});

test('a line of zero bytes left by a crash or a live snapshot is skipped, and the agent keeps remembering', async () => {
  // What a running host's volume snapshot restored with (Fly, stratusd 0.13.5):
  // the file's size covered the last append but its data block never reached
  // the disk, so the tail read back as NUL bytes. A crash before writeback
  // leaves the same thing.
  const filePath = path.join(await tempDir(), 'memory.jsonl');
  const store = createFileMemoryStore(filePath);
  await store.append('ava', 'the first fact about terns');
  await appendFile(filePath, Buffer.alloc(2275));
  assert.deepEqual((await store.list('ava')).entries.map((entry) => entry.content), ['the first fact about terns']);
  assert.equal((await store.search('ava', 'terns')).entries.length, 1);

  await store.append('ava', 'the next fact about puffins');
  const reopened = createFileMemoryStore(filePath);
  assert.deepEqual(
    (await reopened.list('ava')).entries.map((entry) => entry.content).sort(),
    ['the first fact about terns', 'the next fact about puffins'],
  );
  assert.equal((await reopened.search('ava', 'puffins')).entries.length, 1);
});

test('a record that landed after a hole that swallowed a newline is kept', async () => {
  // Writeback order is not file order: a later append can reach the disk
  // while an earlier one, newline and all, reads back as zeros.
  const filePath = path.join(await tempDir(), 'memory.jsonl');
  const store = createFileMemoryStore(filePath);
  await store.append('ava', 'a fact before the hole');
  const lost = entryLine('ava:memory:lost', 'ava', 'a fact lost to the hole', '2026-10-25T07:37:48.000Z');
  const later = entryLine('ava:memory:later', 'ava', 'a fact that landed after it', '2026-10-25T07:37:49.000Z');
  await appendFile(filePath, Buffer.concat([Buffer.from(lost.slice(0, 30)), Buffer.alloc(lost.length - 30), Buffer.from(later)]));
  const reopened = createFileMemoryStore(filePath);
  assert.deepEqual(
    (await reopened.list('ava')).entries.map((entry) => entry.content).sort(),
    ['a fact before the hole', 'a fact that landed after it'],
  );
  assert.equal((await reopened.search('ava', 'landed')).entries.length, 1);
});

test('an index saved before the torn write reached the disk is not trusted by the next process', async () => {
  // The index is SQLite and flushes; the JSONL did not. Restored from a
  // live snapshot, the index can hold a record whose line is now zeros,
  // with the file's inode, size and mtime exactly as the index recorded.
  const filePath = path.join(await tempDir(), 'memory.jsonl');
  const store = createFileMemoryStore(filePath);
  await store.append('ava', 'a fact about terns');
  await store.append('ava', 'a fact about puffins');
  // A whole-millisecond mtime, so putting it back below restores it exactly.
  const mtime = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
  await utimes(filePath, mtime, mtime);
  assert.equal((await store.search('ava', 'puffins')).entries.length, 1);

  const raw = await readFile(filePath);
  const tornAt = raw.indexOf('\n') + 1;
  const before = await stat(filePath);
  const handle = await open(filePath, 'r+');
  await handle.write(Buffer.alloc(raw.length - tornAt), 0, raw.length - tornAt, tornAt);
  await handle.close();
  await utimes(filePath, mtime, mtime);
  const after = await stat(filePath);
  assert.equal(String(after.mtimeMs), String(before.mtimeMs), 'the test must reproduce an unchanged stat');

  const restarted = createFileMemoryStore(filePath);
  assert.deepEqual((await restarted.search('ava', 'puffins')).entries, []);
  assert.equal((await restarted.search('ava', 'terns')).entries.length, 1);
  assert.deepEqual((await restarted.list('ava')).entries.map((entry) => entry.content), ['a fact about terns']);
});

test('a record cut off where its block was lost is skipped too, wherever it sits', async () => {
  const filePath = path.join(await tempDir(), 'memory.jsonl');
  const store = createFileMemoryStore(filePath);
  await store.append('ava', 'a fact before the tear');
  const torn = entryLine('ava:memory:torn', 'ava', 'a fact that never fully landed', '2026-10-25T07:37:49.000Z');
  await appendFile(filePath, Buffer.concat([Buffer.from(torn.slice(0, 40)), Buffer.alloc(300), Buffer.from('\n')]));
  await store.append('ava', 'a fact after the tear');
  assert.deepEqual(
    (await createFileMemoryStore(filePath).list('ava')).entries.map((entry) => entry.content).sort(),
    ['a fact after the tear', 'a fact before the tear'],
  );
});

test('an over-budget hand-written entry cannot starve the entries behind it', async () => {
  const filePath = path.join(await tempDir(), 'memory.jsonl');
  const store = createFileMemoryStore(filePath);
  await store.append('ava', 'a small fact about plovers');
  // Newest, and larger than the whole read budget — first in recall order.
  await appendFile(filePath, entryLine('ava:memory:huge', 'ava', `plovers ${'x'.repeat(MEMORY_READ_MAX_BYTES)}`, '2027-01-01T00:00:00.000Z'));

  const listed = await store.list('ava', { limit: 10 });
  assert.deepEqual(listed.entries.map((entry) => entry.content), ['a small fact about plovers']);
  assert.equal(listed.truncated, true);
  const found = await store.search('ava', 'plovers');
  assert.deepEqual(found.entries.map((entry) => entry.content), ['a small fact about plovers']);
  assert.equal(found.truncated, true);
});

test('the index file is owner-only, like the JSONL it derives from', async () => {
  const filePath = path.join(await tempDir(), 'memory.jsonl');
  const store = createFileMemoryStore(filePath);
  await store.append('ava', 'a private fact');
  await store.search('ava', 'private');
  const jsonlMode = (await stat(filePath)).mode & 0o777;
  const indexMode = (await stat(`${filePath}.index`)).mode & 0o777;
  assert.equal(jsonlMode, 0o600);
  assert.equal(indexMode, 0o600);
});

test('the per-agent store forwards every method the file store has, optional ones included', async () => {
  // The optional half of `AgentMemoryStore` is the trap here. `pin`,
  // `unpin`, `pinned`, `topics`, and `importEntries` are all `?`, so a
  // facade that forgets one still satisfies the interface, still compiles,
  // and still passes `pnpm typecheck` — while `withLegacyDefaultMemories`
  // spreads those methods only when it finds them. On the per-agent layout
  // that is the production path, so a dropped `pinned` or `topics` leaves
  // two of the three injected blocks permanently empty with nothing
  // failing anywhere.
  //
  // Asserted against the wrapped store's own surface rather than a list
  // written here, so a method added to the file store later cannot be
  // forgotten in the facade without this failing.
  const dir = await mkdtemp(path.join(os.tmpdir(), 'stratus-memory-sharded-'));
  const single = createFileMemoryStore(path.join(dir, 'memory.jsonl'));
  const sharded = createShardedFileMemoryStore((agentId) => path.join(dir, agentId, 'memory.jsonl'), dir);
  const methodsOf = (store: object): string[] =>
    Object.entries(store).filter(([, value]) => typeof value === 'function').map(([key]) => key).sort();
  assert.deepEqual(methodsOf(sharded), methodsOf(single));

  // And each one actually reaches that agent's own file rather than a
  // shared one: the routing is the isolation.
  const entry = await sharded.append('ava', 'the rookery survey is quarterly', { about: ['rookery'] });
  assert.equal((await sharded.pin!('ava', entry.id)).pinned, true);
  assert.deepEqual((await sharded.pinned!('ava')).map((held) => held.id), [entry.id]);
  assert.deepEqual((await sharded.topics!('ava')).map((topic) => topic.name), ['rookery']);
  assert.deepEqual((await sharded.list('juno')).entries, []);
  assert.match(await readFile(path.join(dir, 'ava', 'memory.jsonl'), 'utf8'), /rookery survey/);
});
