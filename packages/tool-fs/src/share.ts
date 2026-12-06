/*
 * `fs.share`: hand a file inside the agent's roots to the conversation it is
 * replying in. The tool checks the file and names it; delivering it is the
 * channel's, through the kernel's file convention (`filePathsOf`), which is
 * how a browser screenshot already reaches a Slack thread. Without it an
 * agent that made a chart or a PDF could only describe it.
 */
import { constants } from 'node:fs';

import type { JsonObject, Tool } from '@stratusagent/core';
import type { ProtectedPathGuard } from '@stratusagent/plugins';

import { openContained, resolveWithinRoots } from './paths.ts';
import { refuseProtected, relativeTo, requireString, settingsFor } from './shared.ts';

/**
 * The most one shared file may be. A channel reads the whole file into
 * memory to upload it, so the cap is what keeps one call from holding the
 * daemon's memory; 50 MB is far past a chart, a PDF report or a CSV export.
 */
export const SHARE_MAX_BYTES = 50 * 1024 * 1024;

const megabytes = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

export const createShareTool = (
  config: JsonObject,
  isProtected: () => Promise<ProtectedPathGuard>,
): Tool => ({
  name: 'fs.share',
  description: 'Send a file inside one of this agent’s roots to the person you are replying to, such as an image, a PDF, or a CSV you made. In Slack it is posted in the thread as an attachment; where files cannot be shown, only its path is. Up to 50 MB.',
  // Safe for the reason `message.say` is: it reaches only the conversation
  // the reply goes to, and an agent that may read a file there may already
  // put its words in that reply. The roots and the host's protected paths
  // are the boundary, the same ones `fs.read` holds to. Not `readOnly`,
  // though it changes nothing on disk: two shares in one response then run
  // in turn, so their files land in the thread in the order they were asked.
  risk: 'safe',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'The file to send. Absolute, or relative to the agent’s first root.' },
    },
    required: ['path'],
  },
  async execute(input, session) {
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
    // Opened rather than only looked at, the way `fs.read` opens: what is
    // measured is then the file the containment check was about, and a
    // FIFO swapped in under the name fails instead of blocking the turn.
    const handle = await openContained(resolved, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    let size: number;
    try {
      size = (await handle.stat()).size;
    } finally {
      await handle.close();
    }
    // Refused here rather than left to the upload: a failed upload is only
    // in the daemon log, and the agent would tell the person a file is in
    // the thread when it is not.
    if (size === 0) {
      throw new Error(`${requested} is empty, so there is nothing to send. Write the file, then share it.`);
    }
    if (size > SHARE_MAX_BYTES) {
      throw new Error(`${requested} is ${megabytes(size)}, over the 50 MB a shared file may be. Share a smaller copy, compressed or cut down.`);
    }
    return {
      path: relativeTo(resolved.root, resolved.path),
      // The key a channel uploads from (`filePathsOf`): the canonical path
      // the checks were made on, never the spelling the agent asked for.
      file: resolved.path,
      bytes: size,
    };
  },
});
