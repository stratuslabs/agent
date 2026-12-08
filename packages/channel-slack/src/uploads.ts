/*
 * Reading a file a tool's result named, to upload it. The daemon reads it,
 * and no sandbox holds the daemon, while the path is usually in the
 * agent's workspace, where the agent's shell can put a link in the file's
 * place between the tool returning and the upload. So the file is read as
 * itself or not at all: never through a symbolic link at its name, never
 * when it has another name too (a hard link to a file the agent may not
 * read), and only a regular file. It is read from the handle the checks
 * were made on, so the file checked is the file sent.
 */
import { constants, type Stats } from 'node:fs';
import { lstat, open, type FileHandle } from 'node:fs/promises';

const NOT_UPLOADED = 'it was not uploaded.';

/** The named file, opened, with what its name and its handle said. */
export interface NamedFile {
  handle: FileHandle;
  /** `lstat` of the name, before it was opened. */
  named: Stats;
  /** `stat` of the open handle: the same file as `named`. */
  opened: Stats;
}

/**
 * Open the file at `filePath` for an upload, or throw saying why it is not
 * one. The caller closes the handle.
 */
export const openNamedFile = async (filePath: string): Promise<NamedFile> => {
  const named = await lstat(filePath);
  if (named.isSymbolicLink()) {
    throw new Error(`it is a link, so it may lead to a file the agent may not read; ${NOT_UPLOADED}`);
  }
  if (!named.isFile()) {
    throw new Error(`it is not a regular file; ${NOT_UPLOADED}`);
  }
  // Counted on the name, before it is opened: a hard link opened and then
  // unlinked from the workspace leaves one name, the one the agent may not
  // read, and the handle would count only that.
  if (named.nlink !== 1) {
    throw new Error(`it has another name too (a hard link), so it may be a file the agent may not read; ${NOT_UPLOADED}`);
  }
  let handle: FileHandle;
  try {
    // No following a link put there since the check, and no waiting on a
    // FIFO: either fails here instead.
    handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      throw new Error(`it became a link as it was opened; ${NOT_UPLOADED}`);
    }
    throw error;
  }
  try {
    const opened = await handle.stat();
    if (opened.ino !== named.ino || opened.dev !== named.dev || !opened.isFile()) {
      throw new Error(`it was replaced as it was opened; ${NOT_UPLOADED}`);
    }
    return { handle, named, opened };
  } catch (error) {
    await handle.close();
    throw error;
  }
};

/** The contents of the file at `filePath`, read under `openNamedFile`'s rules. */
export const readNamedFile = async (filePath: string): Promise<Buffer> => {
  const { handle } = await openNamedFile(filePath);
  try {
    return await handle.readFile();
  } finally {
    await handle.close();
  }
};
