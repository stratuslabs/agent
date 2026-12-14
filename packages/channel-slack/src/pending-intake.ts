/*
 * A message kept across a restart, as `pendingIntakePath` stores it, and the
 * write that replaces the list. In a module of its own so the adapter's
 * parts outside `index.ts` can name it. Nothing here is public: `index.ts`
 * imports it, and the package's one public entry is unchanged.
 */

import { open, rename, rm } from 'node:fs/promises';
import path from 'node:path';

/** A message kept across a restart (see `pendingIntakePath`). No text. */
export interface PendingIntake {
  agentId: string;
  team: string;
  channel: string;
  ts: string;
  threadTs?: string;
  user: string;
  channelType?: string;
  /** When it was kept, in epoch milliseconds. */
  keptAt: number;
}

/**
 * What a directory flush can answer where it isn't supported: some
 * filesystems refuse it (EINVAL, ENOTSUP), and Windows can't open a
 * directory to flush at all (EISDIR, EPERM). The rename before it has
 * already happened, so none of these is a failed write.
 */
const UNSUPPORTED = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'EISDIR', 'EPERM', 'EACCES']);

const syncDirectory = async (directory: string): Promise<void> => {
  let handle;
  try {
    handle = await open(directory, 'r');
  } catch (error) {
    if (UNSUPPORTED.has((error as NodeJS.ErrnoException).code ?? '')) {
      return;
    }
    throw error;
  }
  try {
    await handle.sync();
  } catch (error) {
    if (!UNSUPPORTED.has((error as NodeJS.ErrnoException).code ?? '')) {
      throw error;
    }
  } finally {
    await handle.close();
  }
};

/**
 * Replaces the kept list with `entries`, whole or not at all: written beside
 * it, flushed, renamed over it, then the directory flushed. Every message on
 * the list was told it will be answered after the restart, so a list a crash
 * empties is a promise silently broken. A rename alone is atomic for a reader
 * but not durable: the new name can reach the disk before its bytes, and a
 * crash, power cut or volume snapshot then finds the list at its real name
 * with nothing in it. A write that fails leaves the old list and no
 * temporary behind.
 *
 * The same steps as the state package's durable writes, which this package
 * can't import: it depends on core alone.
 */
export const replaceKeptList = async (file: string, entries: PendingIntake[]): Promise<void> => {
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    const handle = await open(temporary, 'w', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(entries, null, 2)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  await syncDirectory(path.dirname(file));
};
