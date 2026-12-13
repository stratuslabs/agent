import { randomUUID } from 'node:crypto';
import { chmod, chown, mkdir, open, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Writes `data` to `filePath` and flushes it to disk before returning.
 *
 * For the temporary file of a write-then-rename. A rename makes the switch
 * atomic for a reader, but not durable: without a flush the name can reach
 * the disk before the bytes do, and a crash, a power cut or a volume
 * snapshot then finds the file at its final name with nothing in it. That
 * is what a Fly volume snapshot taken 65 s after a fresh start held:
 * `gateway-token`, `state.json` and `gateway.json` all zero bytes, and a
 * daemon that refused to start on the restored volume.
 *
 * `flag` and `mode` mean what they mean to `writeFile` (`'wx'` refuses a
 * file that exists; `mode` applies when the file is created).
 */
export const writeFileSynced = async (
  filePath: string,
  data: string | Uint8Array,
  options: { flag?: 'w' | 'wx'; mode?: number } = {},
): Promise<void> => {
  const handle = await open(filePath, options.flag ?? 'w', options.mode ?? 0o666);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
};

/**
 * What a directory fsync can answer where it isn't supported: some
 * filesystems refuse it (EINVAL, ENOTSUP), and Windows can't open a
 * directory to sync at all (EISDIR, EPERM). The rename or link before it
 * has already happened, so none of these is a failed write.
 */
const UNSUPPORTED = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'EISDIR', 'EPERM', 'EACCES']);

/**
 * Flushes a directory's entries to disk: after a rename or link into it,
 * this is what makes the new name survive a crash. A real I/O error is
 * thrown; a filesystem that can't sync a directory is not one.
 */
export const syncDirectory = async (directory: string): Promise<void> => {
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
 * Replaces `filePath` with `data`, readable only by the owner: written
 * beside it, flushed, and renamed over it, never truncated and rewritten in
 * place. A reader sees the old file or the new one and never half of
 * either, and a crash mid-write leaves the old one rather than none.
 *
 * Atomic for a reader only: two processes each doing a read-modify-write
 * can still lose one another's update unless they share a lock.
 */
export const replaceOwnerOnlyFile = async (filePath: string, data: string): Promise<void> => {
  await mkdir(path.dirname(filePath), { recursive: true });
  // Unique per write, so two writers never share a temporary file.
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFileSynced(temporary, data, { mode: 0o600 });
    // Before the rename rather than after: the destination must never exist
    // at a looser mode, even briefly. The mode above applies only when the
    // file is created, so the explicit chmod stays.
    await chmod(temporary, 0o600);
    await rename(temporary, filePath);
    await syncDirectory(path.dirname(filePath));
  } catch (error) {
    // A failed write must not leave a file holding secrets behind.
    await rm(temporary, { force: true });
    throw error;
  }
};

/**
 * Replaces an existing file's contents with `contents`: written to a
 * flushed sibling, renamed over the file, then the directory flushed. Never
 * truncated and refilled in place, so a reader sees the old file or the new
 * one and never part of either, and a write that fails partway (a full
 * disk) or a crash leaves the old file whole.
 *
 * The file keeps what a rename would otherwise reset: its link (the rename
 * lands on the file a symlink points at), its permission bits (or `mode`
 * when given), umask or not, and its owner and group. A file this user
 * can't hand back to its owner or group (another user's, or one in a group
 * this user isn't in) is written in place, as it always was, rather than
 * taken over.
 *
 * It does not lock: two read-modify-writes at once can still lose one
 * another's update unless the caller serializes them.
 */
export const replaceFileWhole = async (
  filePath: string,
  contents: string,
  options: { mode?: number } = {},
): Promise<void> => {
  const target = await realpath(filePath);
  const { mode, uid, gid } = await stat(target);
  const finalMode = options.mode ?? mode & 0o777;
  const self = process.getuid?.();
  if (self !== undefined && self !== 0 && self !== uid) {
    await writeFile(target, contents);
    return;
  }
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFileSynced(temporary, contents, { mode: finalMode });
    // A new file takes this user's group or its directory's, which can
    // differ from the file's (one shared through a group): hand it back.
    const created = await stat(temporary);
    if (created.uid !== uid || created.gid !== gid) {
      try {
        await chown(temporary, uid, gid);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EPERM') {
          throw error;
        }
        await rm(temporary, { force: true });
        await writeFile(target, contents);
        return;
      }
    }
    // The mode above passes through the umask, which would take a shared
    // file's group bits away: set it back too.
    await chmod(temporary, finalMode);
    await rename(temporary, target);
    await syncDirectory(path.dirname(target));
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
};
