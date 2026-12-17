/*
 * `fs.write`: one UTF-8 text file inside the agent's roots. The bytes and
 * the ledger record of who wrote them are queued as one step under the
 * file's path.
 */
import { constants } from 'node:fs';
import { type FileHandle, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';

import { isTaintedTrust, type JsonObject, type Session, sessionTrustOf, type Tool } from '@stratusagent/core';
import type { LedgerGuard, ProtectedPathGuard, TaintedWriteLedger } from '@stratusagent/plugins';

import { openContained, resolveWithinRoots } from './paths.ts';
import {
  type KeyedSerializer,
  pathRefusalOf,
  refuseGitConfig,
  refuseProtected,
  relativeTo,
  requireString,
  settingsFor,
} from './shared.ts';

const ledgerRefusal = (target: string): Error =>
  new Error(`${target} is the filesystem provenance ledger, which fs.write does not edit.`);

/**
 * The file a write lands on, refused when no approval could let it: a path
 * outside the roots, one the host protects, git's configuration, or the
 * provenance ledger. Execute's first step, and the whole of `refusalFor`.
 */
const writeTarget = async (
  config: JsonObject,
  input: JsonObject,
  session: Session,
  isLedger: () => Promise<LedgerGuard>,
  isProtected: () => Promise<ProtectedPathGuard>,
) => {
  const settings = settingsFor(config, session);
  const requested = requireString(input, 'path');
  const resolved = await resolveWithinRoots(settings.roots, requested, {
    home: settings.home,
    allowMissing: true,
  });
  await refuseProtected(isProtected, resolved, requested);
  refuseGitConfig(resolved, requested, settings.home);

  // The ledger is the daemon's record of what this agent wrote while
  // tainted. An agent whose roots cover its own workspace could otherwise
  // rewrite that record through this very tool — the attack writing its
  // own permission slip — so the one file the tool never writes is it.
  if (await (await isLedger())(resolved.path, resolved.identity)) {
    throw ledgerRefusal(resolved.path);
  }
  return { settings, requested, resolved };
};

export const createWriteTool = (
  config: JsonObject,
  ledger: TaintedWriteLedger,
  isLedger: () => Promise<LedgerGuard>,
  serialized: KeyedSerializer,
  isProtected: () => Promise<ProtectedPathGuard>,
): Tool => ({
  name: 'fs.write',
  activity: 'writing a file',
  description: 'Write a UTF-8 text file inside one of this agent’s roots.',
  // Gated, not safe: it acts on the world outside Stratus and outlives the
  // turn. Reading inside a root a human chose is the thing that does not.
  risk: 'gated',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      content: { type: 'string' },
      append: { type: 'boolean' },
    },
    required: ['path', 'content'],
  },
  refusalFor: (input, session) => pathRefusalOf(() => writeTarget(config, input, session, isLedger, isProtected)),
  async execute(input, session) {
    const { settings, requested, resolved } = await writeTarget(config, input, session, isLedger, isProtected);
    const content = typeof input.content === 'string' ? input.content : '';

    // The directories a write would create, deepest last. A directory's
    // name is text the writing session chose too, and a listing shows it,
    // so a tainted session's new directories are recorded like its file.
    const missingParents: string[] = [];
    if (!resolved.exists) {
      for (let parent = path.dirname(resolved.path); parent !== resolved.root && parent !== path.dirname(parent); parent = path.dirname(parent)) {
        try {
          await stat(parent);
          break;
        } catch {
          missingParents.unshift(parent);
        }
      }
    } else if (resolved.kind !== 'file') {
      // Same reason as the read path: writing into a directory is a mistake
      // worth naming, and writing into a fifo or a device blocks forever.
      throw new Error(
        resolved.kind === 'directory'
          ? `${resolved.path} is a directory.`
          : `${resolved.path} is not a regular file.`,
      );
    }

    // An overwrite opens read/write and empties the file itself (see
    // replaceContents), so the original can be put back if the write fails.
    const append = input.append === true;
    const flags = append
      ? constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND
      : constants.O_RDWR | constants.O_CREAT;
    // A file the agent may write but not read (a drop box, mode 0200) is
    // still overwritten, only without a copy to put back.
    const openForWrite = async (target: typeof resolved): Promise<{ handle: FileHandle; readable: boolean }> => {
      try {
        return { handle: await openContained(target, flags | (constants.O_NONBLOCK ?? 0), 0o644), readable: !append };
      } catch (error) {
        if (append || !target.exists || (error as NodeJS.ErrnoException).code !== 'EACCES') {
          throw error;
        }
        return { handle: await openContained(target, constants.O_WRONLY | (constants.O_NONBLOCK ?? 0), 0o644), readable: false };
      }
    };

    const trust = sessionTrustOf(session);
    // One step per path, ledger and bytes together — see the serializer.
    await serialized(resolved.path, async () => {
      // A write from a session at `external` or `unknown` records the path
      // at that label BEFORE anything lands — the directories it creates
      // included: a daemon that dies between the two, or a ledger that
      // cannot be written, must leave labelled paths with nothing behind
      // them rather than a durable file or directory with no label — the
      // second is exactly the laundering this ledger exists to close, and
      // the first over-marks, which is the safe direction. A clean
      // session's write records nothing, and clears nothing: the ledger
      // is monotonic per path, so no interleaving with another process
      // can pair tainted bytes with a cleared record.
      if (isTaintedTrust(trust)) {
        for (const parent of missingParents) {
          await ledger.recordWrite(session.agent.id, parent, trust);
        }
        await ledger.recordWrite(session.agent.id, resolved.path, trust);
      }

      if (!resolved.exists) {
        // The parent is created only after the resolution above put it
        // inside a root — `root/link/notes/x.md` through a symlinked `link`
        // never gets this far, so nothing is created outside the boundary
        // either.
        await mkdir(path.dirname(resolved.path), { recursive: true });
      }

      // O_NOFOLLOW is applied by openContained: a symlink sitting at the
      // destination must fail rather than write through to its target,
      // which is the write half of the escape a read-only check would miss.
      // A destination resolved as empty is opened exclusively there too.
      let opened;
      let existed = resolved.exists;
      try {
        opened = await openForWrite(resolved);
      } catch (error) {
        if (resolved.exists || (error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw error;
        }
        // Something appeared under a name that was empty when the
        // containment check ran: a peer writing the same new file, or a
        // hard link of the ledger put there to be truncated — which
        // O_NOFOLLOW cannot see and an exclusive create refuses. Decide
        // again about what is there now, ledger guard included, and open
        // it with its identity checked, so the honest case still lands.
        const present = await resolveWithinRoots(settings.roots, requested, { home: settings.home, allowMissing: true });
        if (!present.exists || present.kind !== 'file') {
          throw new Error(`${present.path} is not a regular file.`);
        }
        // The path the ledger recorded a moment ago is the only one this
        // write may land on: a symlink planted under the empty name would
        // resolve somewhere else, and tainted bytes would land unrecorded.
        if (present.path !== resolved.path) {
          throw new Error(`${resolved.path} changed between the containment check and the open; try again.`);
        }
        // A hard link to a protected file planted under the empty name is the
        // same trap as one to the ledger, so it gets the same second look.
        await refuseProtected(isProtected, present, requested);
        refuseGitConfig(present, requested, settings.home);
        if (await (await isLedger())(present.path, present.identity)) {
          throw ledgerRefusal(present.path);
        }
        opened = await openForWrite(present);
        existed = true;
      }
      const { handle, readable } = opened;
      try {
        if (append) {
          await handle.writeFile(content, 'utf8');
        } else {
          await replaceContents(handle, Buffer.from(content, 'utf8'), { path: resolved.path, existed, readable });
        }
      } finally {
        await handle.close();
      }
    });

    return {
      path: relativeTo(resolved.root, resolved.path),
      absolutePath: resolved.path,
      bytes: Buffer.byteLength(content, 'utf8'),
      appended: input.append === true,
    };
  },
});

/**
 * The most of a file's original content an overwrite keeps, in memory, to
 * put back if the write fails. Far above any text a model writes in one
 * call; an original past it is overwritten without a copy.
 */
const RESTORE_LIMIT_BYTES = 16 * 1024 * 1024;

const readWhole = async (handle: FileHandle, size: number): Promise<Buffer> => {
  const buffer = Buffer.alloc(size);
  let filled = 0;
  while (filled < size) {
    // Positional, so the descriptor's offset stays at 0 for the write.
    const { bytesRead } = await handle.read(buffer, filled, size - filled, filled);
    if (bytesRead === 0) {
      break;
    }
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
};

const writeWhole = async (handle: FileHandle, bytes: Buffer): Promise<void> => {
  let written = 0;
  while (written < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, written, bytes.length - written, written);
    if (bytesWritten === 0) {
      // Not a regular file's answer, but a loop must not spin on it.
      throw new Error('the system accepted no bytes');
    }
    written += bytesWritten;
  }
};

const sizeNow = async (handle: FileHandle): Promise<number | undefined> => {
  try {
    return (await handle.stat()).size;
  } catch {
    return undefined;
  }
};

/**
 * Replace a verified, open file's content. The file is emptied before the
 * write, and a write the system refuses partway (a full disk, a file-size
 * limit) would otherwise leave the person's file half replaced with nothing
 * to say so. So the original is kept first, put back through the same
 * descriptor when the write fails, and the error says which happened. The
 * file stays the same file throughout: same inode, mode, owner and links,
 * so every check made about it before the open still holds. A crash in the
 * middle of the write is not covered; only a copy on disk could cover that.
 */
const replaceContents = async (
  handle: FileHandle,
  bytes: Buffer,
  target: { path: string; existed: boolean; readable: boolean },
): Promise<void> => {
  let original: Buffer | undefined;
  let notKept = '';
  if (!target.existed) {
    original = Buffer.alloc(0);
  } else if (!target.readable) {
    notKept = 'it could not be read to keep a copy';
  } else {
    const { size } = await handle.stat();
    if (size > RESTORE_LIMIT_BYTES) {
      notKept = `it is larger than ${RESTORE_LIMIT_BYTES / (1024 * 1024)} MiB, too large to keep a copy`;
    } else {
      original = await readWhole(handle, size);
    }
  }
  await handle.truncate(0);
  try {
    await writeWhole(handle, bytes);
  } catch (error) {
    const cause = (error as Error).message;
    if (original === undefined) {
      const held = await sizeNow(handle);
      throw new Error(
        `Could not write ${target.path}: ${cause}. The file was emptied before the write and ${notKept}, `
        + `so its original content is lost${held === undefined ? '' : `; it now holds the first ${held} bytes of the new content`}.`,
        { cause: error },
      );
    }
    try {
      await handle.truncate(0);
      await writeWhole(handle, original);
    } catch (restoreError) {
      const held = await sizeNow(handle);
      throw new Error(
        `Could not write ${target.path}: ${cause}. Putting its original content back failed too `
        + `(${(restoreError as Error).message}), so the file may hold neither version in full`
        + `${held === undefined ? '' : `; it now holds ${held} bytes`}.`,
        { cause: error },
      );
    }
    throw new Error(
      target.existed
        ? `Could not write ${target.path}: ${cause}. Its original content (${original.length} bytes) was put back, so the file is as it was.`
        : `Could not write ${target.path}: ${cause}. It was a new file and is left empty.`,
      { cause: error },
    );
  }
};
