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
import { refuseProtected, relativeTo, requireString, settingsFor } from './shared.ts';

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
 * (after a restart, say), which reads the files from the session. A week
 * covers that and keeps the directory from growing without end.
 */
export const SHARE_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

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

/**
 * Drop copies older than `SHARE_KEEP_MS`, judged by the time their own
 * directory name starts with. A name that does not start with one is not a
 * copy this tool made, and is left alone.
 */
const pruneCopies = async (dir: string, now: number): Promise<void> => {
  for (const entry of await readdir(dir)) {
    const made = Number.parseInt(entry, 10);
    if (Number.isFinite(made) && now - made > SHARE_KEEP_MS) {
      // `rm` removes a link rather than following it.
      await rm(path.join(dir, entry), { recursive: true, force: true });
    }
  }
};

export const createShareTool = (
  config: JsonObject,
  isProtected: () => Promise<ProtectedPathGuard>,
  stateDirectory: PluginStateDirectory | undefined,
): Tool => ({
  name: 'fs.share',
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
    // sandbox keeps out of reach, under the file's own name, since that is the name the
    // thread shows.
    const now = Date.now();
    const shared = await sharedDirectory(stateDirectory);
    // Best effort: an old copy that cannot be removed is no reason to
    // refuse sending a new one.
    await pruneCopies(shared, now).catch(() => undefined);
    const holder = path.join(shared, `${now}-${randomUUID()}`);
    await mkdir(holder, { mode: 0o700 });
    const copy = path.join(holder, path.basename(resolved.path));
    await writeFile(copy, data, { flag: 'wx', mode: 0o600 });
    return {
      path: relativeTo(resolved.root, resolved.path),
      // The key a channel uploads from (`filePathsOf`).
      file: copy,
      bytes: data.length,
    };
  },
});
