import { randomUUID } from 'node:crypto';
import { chmod, chown, open, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';

/**
 * What a directory fsync can answer where it isn't supported: some
 * filesystems refuse it (EINVAL, ENOTSUP), and Windows can't open a
 * directory to sync at all (EISDIR, EPERM). The rename before it has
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
 * The new grant file is in place, and only the flush that makes its name
 * survive a crash failed. Its own type, because the caller's view of the
 * grants must then follow the file, which already holds the change.
 */
export class GrantFileUnflushedError extends Error {
  constructor(file: string, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(`${file} was saved, but its directory could not be flushed (${reason}), so the change may not survive a crash.`, { cause });
    this.name = 'GrantFileUnflushedError';
  }
}

/**
 * Replaces a grant file with `body`, owner-only: written beside it,
 * flushed, and renamed over it, never truncated and rewritten in place.
 *
 * Rewritten in place, a write that failed partway (a full disk, a
 * file-size limit) left the file cut short, and the next read could not
 * parse it: every standing grant the agent held was ignored, and its
 * "always" answers were refused until someone repaired the JSON by hand.
 * Now a reader sees the old list or the new one, and a failed write leaves
 * the old one. The flush before the rename is what makes that hold across
 * a crash or a volume snapshot too: without it the new name can reach the
 * disk before the bytes do.
 *
 * The state package has the same steps for its own files. Permissions
 * can't use them, because state depends on permissions.
 *
 * The caller has already refused a linked file (`assertDerivedStatePath`),
 * so the rename replaces the grant file itself. Its owner and group are
 * kept: a `stratus grants revoke` run as root must not leave the daemon a
 * file it can no longer read.
 */
export const replaceGrantFile = async (file: string, body: string): Promise<void> => {
  const owner = await stat(file).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  });
  // Unique per write, so two writers never share a temporary file.
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(body);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (owner) {
      const created = await stat(temporary);
      if (created.uid !== owner.uid || created.gid !== owner.gid) {
        try {
          await chown(temporary, owner.uid, owner.gid);
        } catch (error) {
          // A group this user isn't in can't be handed back, and on an
          // owner-only file it grants nothing. Another owner can.
          if ((error as NodeJS.ErrnoException).code !== 'EPERM' || created.uid !== owner.uid) {
            throw error;
          }
        }
      }
    }
    // The open's mode passes through the umask: set it exactly.
    await chmod(temporary, 0o600);
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  try {
    await syncDirectory(path.dirname(file));
  } catch (error) {
    throw new GrantFileUnflushedError(file, error);
  }
};
