import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, chown, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { agentsDirPath, claimAgentsHome, replaceSoulFile, runStateMigrations, saveConfigFile, saveCredentials, syncDirectory, writeFileSynced, writeNewSoulFile } from '../src/index.ts';

const newDir = async (): Promise<string> => mkdtemp(path.join(os.tmpdir(), 'stratus-durable-'));

type HandleProto = { sync: () => Promise<void>; stat: () => Promise<{ ino: number }> };

const handleProto = async (): Promise<HandleProto> => {
  const probe = await open(path.join(await newDir(), 'probe'), 'w');
  const proto = Object.getPrototypeOf(probe) as HandleProto;
  await probe.close();
  return proto;
};

interface SyncEvent {
  ino: number;
  /** Which of the watched paths named this inode when it was synced. */
  named: string[];
}

/**
 * Records every `FileHandle.sync()` by the inode it was on, in order, and
 * which of `watch` already named that inode at the time. Durability can't
 * be shown by pulling a test machine's power, so this checks what the
 * kernel is asked for: a file's bytes flushed while it is still the
 * temporary (before its final name points at it), and the directory
 * flushed after the rename.
 */
const recordSyncs = async (t: test.TestContext, watch: string[] = []): Promise<SyncEvent[]> => {
  const events: SyncEvent[] = [];
  const proto = await handleProto();
  const { sync } = proto;
  t.mock.method(proto, 'sync', async function (this: HandleProto) {
    const { ino } = await this.stat();
    const named: string[] = [];
    for (const at of watch) {
      if ((await stat(at).catch(() => undefined))?.ino === ino) named.push(at);
    }
    events.push({ ino, named });
    return sync.call(this);
  });
  return events;
};

const inode = async (at: string): Promise<number> => (await stat(at)).ino;

test('writeFileSynced writes the bytes with the mode asked for, and wx refuses a file that exists', async () => {
  const dir = await newDir();
  const file = path.join(dir, 'token');
  await writeFileSynced(file, 'secret\n', { flag: 'wx', mode: 0o600 });
  assert.equal(await readFile(file, 'utf8'), 'secret\n');
  if (process.platform !== 'win32') {
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  }
  await assert.rejects(writeFileSynced(file, 'other\n', { flag: 'wx' }), (error: NodeJS.ErrnoException) => error.code === 'EEXIST');
  assert.equal(await readFile(file, 'utf8'), 'secret\n', 'an exclusive write never touches the file it found');
  await writeFileSynced(file, 'replaced\n');
  assert.equal(await readFile(file, 'utf8'), 'replaced\n');
});

test('writeFileSynced flushes the bytes to disk', async (t) => {
  const events = await recordSyncs(t);
  const file = path.join(await newDir(), 'state.json');
  await writeFileSynced(file, '{}\n');
  const ino = await inode(file);
  assert.equal(events.filter((event) => event.ino === ino).length, 1);
});

test('syncDirectory flushes the directory; a filesystem that cannot is not an error, a failing disk is', async (t) => {
  const events = await recordSyncs(t);
  const dir = await newDir();
  await syncDirectory(dir);
  const ino = await inode(dir);
  assert.equal(events.filter((event) => event.ino === ino).length, 1);

  // Some filesystems answer fsync on a directory with EINVAL; the rename
  // before it already happened, so that is not a failed write.
  // Mocks stacked on one method restore in creation order, so each is put
  // back by hand, last first.
  const proto = await handleProto();
  const refused = t.mock.method(proto, 'sync', async () => {
    throw Object.assign(new Error('not supported'), { code: 'EINVAL' });
  });
  await syncDirectory(dir);
  refused.mock.restore();
  const failing = t.mock.method(proto, 'sync', async () => {
    throw Object.assign(new Error('disk on fire'), { code: 'EIO' });
  });
  await assert.rejects(syncDirectory(dir), /disk on fire/, 'a real I/O error is not swallowed');
  failing.mock.restore();
});

// The live finding behind this: on a Fly volume snapshot taken 65 s after a
// fresh start, gateway-token, state.json and gateway.json were all zero
// bytes, and the restored daemon refused to start.
for (const [name, write] of [
  ['state.json', (env: { homeDir: string; cwd: string; processEnv: Record<string, string> }) => runStateMigrations(env, { exclusive: true })],
  ['credentials.json', (env: { homeDir: string; cwd: string; processEnv: Record<string, string> }) => saveCredentials(env, {})],
] as const) {
  test(`${name} is flushed as its temporary, then the directory it is renamed into`, async (t) => {
    const home = await newDir();
    const env = { homeDir: home, cwd: home, processEnv: {} };
    const stratus = path.join(home, '.stratus');
    // A home the daemon has run in.
    await mkdir(stratus, { recursive: true });
    const final = path.join(stratus, name);
    const events = await recordSyncs(t, [final]);
    await write(env);
    const ino = await inode(final);
    const bytes = events.findIndex((event) => event.ino === ino);
    assert.ok(bytes !== -1, `${name}'s bytes are synced`);
    assert.deepEqual(events[bytes]!.named, [], `${name} is synced as the temporary, before it is renamed into place`);
    const dirIno = await inode(stratus);
    assert.ok(events.some((event, index) => index > bytes && event.ino === dirIno), `then ${stratus} is synced`);
  });
}

// A new agent's soul is published by linking its hidden name to the visible
// soul: the bytes have to be on disk before that link is, and both
// directories after, or a crash leaves a link to an empty soul.
for (const replace of [false, true]) {
  test(`a new soul in the agents folder is flushed before it is linked, then both directories (${replace ? 'replace' : 'new'})`, async (t) => {
    const home = await realpath(await newDir());
    const env = { homeDir: home, processEnv: {} };
    const agentsHome = claimAgentsHome(env);
    assert.ok(agentsHome !== undefined);
    const visibleDir = path.join(agentsHome, 'ava');
    const visible = path.join(visibleDir, 'soul.md');
    const hidden = path.join(agentsDirPath(env), 'ava.md');
    if (replace) {
      await mkdir(visibleDir, { recursive: true });
      await writeFile(visible, 'kept');
    }
    const events = await recordSyncs(t, [hidden]);
    await writeNewSoulFile(env, 'ava.md', 'ava', '---\nid: ava\n---\nYou are ava.\n', { replace });
    assert.equal(await readFile(hidden, 'utf8'), '---\nid: ava\n---\nYou are ava.\n');
    const ino = await inode(visible);
    const bytes = events.findIndex((event) => event.ino === ino);
    assert.ok(bytes !== -1, 'the soul\'s bytes are synced');
    assert.deepEqual(events[bytes]!.named, [], 'before the hidden name links to them');
    for (const dir of [visibleDir, agentsDirPath(env)]) {
      const dirIno = await inode(dir);
      assert.ok(events.some((event, index) => index > bytes && event.ino === dirIno), `then ${dir} is synced`);
    }
  });
}

// Every edit of a soul that already exists (a dashboard edit, a credential
// grant, `skill add --agent`) goes through replaceSoulFile: a soul cut short
// by a failed write is an agent that silently lost its instructions.
test('a soul edit is flushed as its temporary, then the directory it is renamed into; a link and the mode stay', async (t) => {
  const dir = await realpath(await newDir());
  const real = path.join(dir, 'dotfiles', 'ava.md');
  const link = path.join(dir, 'ava.md');
  await mkdir(path.dirname(real), { recursive: true });
  await writeFile(real, '---\nid: ava\n---\nYou are Ava.\n', { mode: 0o600 });
  await symlink(real, link);
  const events = await recordSyncs(t, [real]);
  await replaceSoulFile(link, '---\nid: ava\n---\nYou are Ava, edited.\n');
  assert.equal(await readFile(real, 'utf8'), '---\nid: ava\n---\nYou are Ava, edited.\n');
  assert.equal((await lstat(link)).isSymbolicLink(), true, 'the link is kept');
  assert.equal((await stat(real)).mode & 0o777, 0o600, 'and the mode');
  const ino = await inode(real);
  const bytes = events.findIndex((event) => event.ino === ino);
  assert.ok(bytes !== -1, 'the soul\'s bytes are synced');
  assert.deepEqual(events[bytes]!.named, [], 'as the temporary, before it is renamed into place');
  const dirIno = await inode(path.dirname(real));
  assert.ok(events.some((event, index) => index > bytes && event.ino === dirIno), 'then the soul\'s directory is synced');
  assert.deepEqual((await readdir(path.dirname(real))).filter((name) => name.endsWith('.tmp')), []);
});

test('a soul edit whose write fails leaves the soul as it was and no temporary behind', async (t) => {
  const dir = await realpath(await newDir());
  const soul = path.join(dir, 'ava.md');
  await writeFile(soul, '---\nid: ava\n---\nYou are Ava.\n');
  const proto = await handleProto();
  t.mock.method(proto, 'sync', async () => {
    throw Object.assign(new Error('disk on fire'), { code: 'EIO' });
  });
  await assert.rejects(replaceSoulFile(soul, '---\nid: ava\n---\nYou are Ava, edited.\n'), /disk on fire/);
  assert.equal(await readFile(soul, 'utf8'), '---\nid: ava\n---\nYou are Ava.\n');
  assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith('.tmp')), []);
});

test('a soul edit keeps permission bits the writer\'s umask would drop', async (t) => {
  // A soul shared with a group (0660) must stay editable by that group: the
  // temporary is created through the umask, so its mode is set back before
  // it replaces the soul.
  const dir = await realpath(await newDir());
  const soul = path.join(dir, 'ava.md');
  await writeFile(soul, '---\nid: ava\n---\nYou are Ava.\n');
  await chmod(soul, 0o660);
  const previous = process.umask(0o077);
  t.after(() => process.umask(previous));
  await replaceSoulFile(soul, '---\nid: ava\n---\nYou are Ava, edited.\n');
  process.umask(previous);
  assert.equal((await stat(soul)).mode & 0o777, 0o660);
  assert.equal(await readFile(soul, 'utf8'), '---\nid: ava\n---\nYou are Ava, edited.\n');
});

test('a soul edit keeps a group the soul is shared through', async (t) => {
  // A new file takes this user's group or its directory's: without handing
  // the soul's own group back, its other members would lose the soul.
  const dir = await realpath(await newDir());
  const soul = path.join(dir, 'ava.md');
  await writeFile(soul, '---\nid: ava\n---\nYou are Ava.\n', { mode: 0o660 });
  const { gid } = await stat(soul);
  const shared = (process.getgroups?.() ?? []).find((group) => group !== gid && group !== process.getegid?.());
  if (shared === undefined) {
    t.skip('this user belongs to no second group to share the soul through');
    return;
  }
  await chown(soul, process.getuid!(), shared);
  await replaceSoulFile(soul, '---\nid: ava\n---\nYou are Ava, edited.\n');
  assert.equal((await stat(soul)).gid, shared);
  assert.equal(await readFile(soul, 'utf8'), '---\nid: ava\n---\nYou are Ava, edited.\n');
});

// Every config.json edit (stratus people, channel set, setup, agent new,
// template add, the dashboard's config route) goes through saveConfigFile:
// a config cut short by a failed write refuses every Slack sender and every
// gated call until someone repairs it by hand.
test('a config.json edit replaces the file whole: a reader holding the old one still reads it, and a link stays', async () => {
  const dir = await realpath(await newDir());
  const real = path.join(dir, 'dotfiles', 'config.json');
  const link = path.join(dir, 'config.json');
  await mkdir(path.dirname(real), { recursive: true });
  await writeFile(real, '{\n  "provider": "demo"\n}\n', { mode: 0o600 });
  await symlink(real, link);
  const reader = await open(real, 'r');
  try {
    await saveConfigFile(link, { provider: 'anthropic' });
    assert.equal(await reader.readFile('utf8'), '{\n  "provider": "demo"\n}\n', 'the old file is never rewritten in place');
  } finally {
    await reader.close();
  }
  assert.equal(await readFile(link, 'utf8'), '{\n  "provider": "anthropic"\n}\n');
  assert.equal((await lstat(link)).isSymbolicLink(), true, 'a config linked from a dotfiles checkout stays a link');
  assert.equal((await stat(real)).mode & 0o777, 0o600);
  assert.deepEqual((await readdir(path.dirname(real))).filter((name) => name.endsWith('.tmp')), []);
});

test('a config.json edit whose write fails leaves the config as it was and no temporary behind', async (t) => {
  const dir = await realpath(await newDir());
  const config = path.join(dir, 'config.json');
  await writeFile(config, '{\n  "provider": "demo"\n}\n', { mode: 0o600 });
  const proto = await handleProto();
  t.mock.method(proto, 'sync', async () => {
    throw Object.assign(new Error('disk on fire'), { code: 'EIO' });
  });
  await assert.rejects(saveConfigFile(config, { provider: 'anthropic' }), /disk on fire/);
  assert.equal(await readFile(config, 'utf8'), '{\n  "provider": "demo"\n}\n');
  assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith('.tmp')), []);
});
