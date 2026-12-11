/*
 * `fs.share`: hand a file inside the agent's roots to the conversation it is
 * replying in. The tool checks the file and copies it; delivering it is the
 * channel's, through the kernel's file convention (`filePathsOf`), which is
 * how a browser screenshot already reaches a Slack thread. Without it an
 * agent that made a chart or a PDF could only describe it.
 */
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { JsonObject, PluginStateDirectory, Tool } from '@stratusagent/core';
import type { ProtectedPathGuard } from '@stratusagent/plugins';

import { openContained, resolveWithinRoots } from './paths.ts';
import { type KeyedSerializer, refuseProtected, relativeTo, requireString, settingsFor } from './shared.ts';

/**
 * The most one shared file may be. A channel reads the whole file into
 * memory to upload it, and so does the copy here, so the cap is what keeps
 * one call from holding the daemon's memory; 50 MB is far past a chart, a
 * PDF report or a CSV export.
 */
export const SHARE_MAX_BYTES = 50 * 1024 * 1024;

/**
 * How long a copy is kept. The live upload reads it moments after the call;
 * what still needs it later is a finished turn whose reply is sent again
 * (after a restart, say), which reads the files from the session.
 */
export const SHARE_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * What the copies may hold together, in bytes and in number: the limits an
 * agent's saved Slack attachments have. Without them a looping agent, or
 * one a web page talked into it, could fill the disk 50 MB a call, with
 * none of it old enough to clear for a week.
 */
export const SHARE_KEEP_BYTES = 256 * 1024 * 1024;
export const SHARE_KEEP_COPIES = 1000;

/**
 * A copy this recent may still be waiting for its upload (behind earlier
 * files in the thread, or a turn handing over), so it is never dropped to
 * make room. Past the limits with only these left, a share is refused.
 */
export const SHARE_FRESH_MS = 10 * 60 * 1000;

const SHARED_DIRNAME = 'shared';

const megabytes = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/** Where the copies go: `shared/` in this plugin's state directory, never a link. */
const sharedDirectory = async (state: PluginStateDirectory): Promise<string> => {
  const dir = path.join(state.prepare(), SHARED_DIRNAME);
  try {
    await mkdir(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error;
    }
  }
  if (!(await lstat(dir)).isDirectory()) {
    throw new Error(`${dir} is not a directory, so fs.share has nowhere to keep the copy it sends. Remove it, and the next share makes the directory again.`);
  }
  return dir;
};

interface Copy {
  name: string;
  made: number;
  bytes: number;
}

/**
 * The copies in `dir`, oldest first, each dated by the time its directory
 * name starts with. A name that does not start with one is not a copy this
 * tool made: it is left alone and not counted.
 */
const copiesIn = async (dir: string): Promise<Copy[]> => {
  const copies: Copy[] = [];
  for (const name of await readdir(dir)) {
    const made = Number.parseInt(name, 10);
    if (!Number.isFinite(made)) {
      continue;
    }
    let bytes = 0;
    try {
      const holder = path.join(dir, name);
      for (const file of await readdir(holder)) {
        bytes += (await lstat(path.join(holder, file))).size;
      }
    } catch {
      // Not a directory, or gone since the listing: it holds nothing.
    }
    copies.push({ name, made, bytes });
  }
  return copies.sort((a, b) => a.made - b.made);
};

/**
 * Make room for one more copy of `incoming` bytes: drop every copy past
 * `SHARE_KEEP_MS`, then the oldest ones that are no longer fresh until the
 * new one fits both limits. Refuses when it still would not.
 */
const makeRoom = async (dir: string, now: number, incoming: number, requested: string): Promise<void> => {
  // `rm` removes a link rather than following it.
  const drop = (copy: Copy) => rm(path.join(dir, copy.name), { recursive: true, force: true });
  const kept: Copy[] = [];
  for (const copy of await copiesIn(dir)) {
    if (now - copy.made > SHARE_KEEP_MS) {
      await drop(copy);
    } else {
      kept.push(copy);
    }
  }
  let total = kept.reduce((sum, copy) => sum + copy.bytes, 0);
  const full = (): boolean => total + incoming > SHARE_KEEP_BYTES || kept.length + 1 > SHARE_KEEP_COPIES;
  for (let oldest = kept[0]; oldest !== undefined && full() && now - oldest.made > SHARE_FRESH_MS; oldest = kept[0]) {
    await drop(oldest);
    kept.shift();
    total -= oldest.bytes;
  }
  if (total + incoming > SHARE_KEEP_BYTES) {
    throw new Error(
      `Files shared in the last 10 minutes already take ${megabytes(total)} of the 256 MB kept for sending, so ${requested} (${megabytes(incoming)}) was not sent. `
      + 'Share fewer or smaller files, or try again in a few minutes.',
    );
  }
  if (kept.length + 1 > SHARE_KEEP_COPIES) {
    throw new Error(
      `${kept.length} files were shared in the last 10 minutes, the most kept for sending at once, so ${requested} was not sent. Try again in a few minutes.`,
    );
  }
};

export const createShareTool = (
  config: JsonObject,
  isProtected: () => Promise<ProtectedPathGuard>,
  stateDirectory: PluginStateDirectory | undefined,
  serialized: KeyedSerializer,
): Tool => ({
  name: 'fs.share',
  activity: 'sharing a file',
  description: 'Send a file inside one of this agent’s roots to the person you are replying to, such as an image, a PDF, or a CSV you made. What is sent is the file as it is now. In Slack it is posted in the thread as an attachment; where files cannot be shown, nothing is sent. Up to 50 MB.',
  // Safe for the reason `message.say` is: it reaches only the conversation
  // the reply goes to, and an agent that may read a file there may already
  // put its words in that reply. The roots and the host's protected paths
  // are the boundary, the same ones `fs.read` holds to. Not `readOnly`,
  // though it changes nothing the agent owns: two shares in one response
  // then run in turn, so their files land in the thread in the order asked.
  risk: 'safe',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'The file to send. Absolute, or relative to the agent’s first root.' },
    },
    required: ['path'],
  },
  async execute(input, session) {
    if (stateDirectory === undefined) {
      throw new Error(
        'fs.share keeps the copy it sends in the host\'s plugin state directory, and this host gives the plugin no plugin state directory. '
        + 'It runs under stratus serve and stratus run, which both give one.',
      );
    }
    const settings = settingsFor(config, session);
    const requested = requireString(input, 'path');
    const resolved = await resolveWithinRoots(settings.roots, requested, { home: settings.home });
    await refuseProtected(isProtected, resolved, requested);
    if (resolved.kind === 'directory') {
      throw new Error(`${requested} is a directory. Share its files one at a time, or pack them into one file and share that.`);
    }
    if (resolved.kind === 'other') {
      throw new Error(`${requested} is not a regular file, so there is nothing to send.`);
    }
    // Opened the way `fs.read` opens, so what is copied is the file the
    // containment check was about, and a FIFO swapped in under the name
    // fails instead of blocking the turn.
    const handle = await openContained(resolved, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    let data: Buffer;
    try {
      const size = (await handle.stat()).size;
      // Refused here rather than left to the upload: a failed upload is only
      // in the daemon log, and the agent would tell the person a file is in
      // the thread when it is not.
      if (size === 0) {
        throw new Error(`${requested} is empty, so there is nothing to send. Write the file, then share it.`);
      }
      if (size > SHARE_MAX_BYTES) {
        throw new Error(`${requested} is ${megabytes(size)}, over the 50 MB a shared file may be. Share a smaller copy, compressed or cut down.`);
      }
      // Exactly the size measured, so a file still growing cannot make
      // this read past the cap.
      data = Buffer.alloc(size);
      let read = 0;
      while (read < size) {
        const { bytesRead } = await handle.read(data, read, size - read, read);
        if (bytesRead === 0) {
          break;
        }
        read += bytesRead;
      }
      if (read !== size) {
        throw new Error(`${requested} got shorter while it was being copied. Share it again once it is written.`);
      }
    } finally {
      await handle.close();
    }
    // A copy, because the channel uploads by path after this call returns,
    // and the agent's own file could by then be another one: a link put in
    // its place (by a shell command, say) would be followed by the daemon,
    // which no sandbox holds, to the credential store. The copy sits in the
    // host's state for this plugin, which the fs tools refuse and the shell
    // sandbox keeps out of reach, under the file's own name, since that is
    // the name the thread shows.
    const shared = await sharedDirectory(stateDirectory);
    // One share at a time per directory, so two calls at once cannot both
    // find room for themselves and together pass the limits.
    const copy = await serialized(shared, async () => {
      const now = Date.now();
      await makeRoom(shared, now, data.length, requested);
      const holder = path.join(shared, `${now}-${randomUUID()}`);
      await mkdir(holder, { mode: 0o700 });
      const target = path.join(holder, path.basename(resolved.path));
      await writeFile(target, data, { flag: 'wx', mode: 0o600 });
      return target;
    });
    return {
      path: relativeTo(resolved.root, resolved.path),
      // The key a channel uploads from (`filePathsOf`).
      file: copy,
      bytes: data.length,
    };
  },
});
