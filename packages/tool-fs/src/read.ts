/*
 * `fs.read`: one UTF-8 text file inside the agent's roots, a page at a time
 * from a byte offset, cut on a whole character. A file whose own first bytes
 * say PNG, JPEG, GIF or WebP is shown to the model as an image instead.
 */
import { constants } from 'node:fs';
import path from 'node:path';

import {
  type ExecutionContext,
  IMAGE_ATTACHMENT_MAX_BYTES,
  type ImageAttachmentMediaType,
  type JsonObject,
  type Tool,
} from '@stratusagent/core';
import type { LedgerGuard, ProtectedPathGuard, TaintedWriteLedger } from '@stratusagent/plugins';

import { openContained, type ResolvedPath, resolveWithinRoots } from './paths.ts';
import {
  type KeyedSerializer,
  looksBinary,
  narrowed,
  refuseProtected,
  relativeTo,
  requireString,
  settingsFor,
} from './shared.ts';
import { ledgerContentTrustAmong, lowest, recordedTrustAmong } from './trust.ts';

/**
 * The image format a file's own first bytes declare, for the four the
 * model APIs take — never its extension, which anyone can choose.
 */
const imageMediaTypeOf = (bytes: Uint8Array): ImageAttachmentMediaType | undefined => {
  const ascii = (at: number, length: number): string => String.fromCharCode(...bytes.subarray(at, at + length));
  if (bytes.length >= 8 && bytes[0] === 0x89 && ascii(1, 3) === 'PNG') return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) return 'image/gif';
  if (bytes.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') return 'image/webp';
  return undefined;
};

/** What the model is told when a file it asked to read is a video. */
const VIDEO_NOT_SHOWN = 'fs.read shows only text and images, so it cannot show a video. Use a tool that reads video if you have one.';

/**
 * ISO media brands that are a still image or sound rather than a video:
 * HEIF and AVIF photos and M4A audio share the MP4 container.
 */
const NOT_VIDEO_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevm', 'hevs', 'hevx', 'mif1', 'msf1', 'avif', 'avis', 'M4A ', 'M4B ', 'M4P ', 'F4A ', 'F4B ']);

/**
 * The container a video file's own first bytes declare (the same check
 * `channel-slack` makes of a video it saves): an ISO media `ftyp` box
 * whose size fits in two bytes, which text never starts with, with
 * QuickTime's brand or any other video one; or an EBML header, WebM when
 * its doctype says so. Only named, never shown.
 */
const videoFormatOf = (bytes: Uint8Array): 'mp4' | 'quicktime' | 'webm' | 'matroska' | undefined => {
  const ascii = (at: number, length: number): string => String.fromCharCode(...bytes.subarray(at, at + length));
  if (bytes.length >= 12 && bytes[0] === 0 && bytes[1] === 0 && ascii(4, 4) === 'ftyp') {
    const brand = ascii(8, 4);
    return NOT_VIDEO_BRANDS.has(brand) ? undefined : brand === 'qt  ' ? 'quicktime' : 'mp4';
  }
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return ascii(0, 64).includes('webm') ? 'webm' : 'matroska';
  }
  return undefined;
};

/** Whether a byte continues a UTF-8 sequence rather than starting one. */
const isContinuation = (byte: number | undefined): boolean => byte !== undefined && (byte & 0xc0) === 0x80;

/**
 * How many of `bytes` end on a whole character: a page cut inside a
 * multi-byte sequence would show half of it as U+FFFD, and the next page
 * would open with the other half as another. Dropping the partial tail
 * here is what lets the pages join back into the file exactly.
 */
const wholeCharacterLength = (bytes: Buffer): number => {
  let start = bytes.length - 1;
  while (start >= 0 && isContinuation(bytes[start])) {
    start -= 1;
  }
  if (start < 0) {
    return bytes.length;
  }
  // A lead byte with all its continuations present ends whole; one cut
  // short is dropped, even when that leaves nothing. The caller widens an
  // empty page to one whole character rather than returning half of one.
  return start + utf8Width(bytes[start]) <= bytes.length ? bytes.length : start;
};

/** The bytes in the UTF-8 sequence this lead byte opens. */
const utf8Width = (lead: number | undefined): number => {
  const byte = lead ?? 0;
  return byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
};

/**
 * What one byte of a page weighs as sent. The content reaches the model
 * inside a JSON string, where a quote, a backslash or a line break is
 * escaped to two characters and any other control character to six.
 * Every other byte weighs one, never less than what it decodes to: a
 * character outside ASCII takes as many bytes as it is wide and at most
 * two UTF-16 units, and a byte that is not valid UTF-8 decodes to one.
 */
const sentWeight = (byte: number): number => {
  if (byte === 0x22 || byte === 0x5c || byte === 0x0a || byte === 0x0d || byte === 0x09 || byte === 0x08 || byte === 0x0c) {
    return 2;
  }
  return byte < 0x20 ? 6 : 1;
};

/**
 * How many of `bytes` fit in `budget` as sent, ending on a whole
 * character. Counted in raw bytes, a page dense with quotes, line breaks or
 * other control characters reached the model at up to six times the cap.
 * A first character that alone weighs more than the budget is still
 * returned, so paging moves forward.
 */
const sentLength = (bytes: Buffer, budget: number): number => {
  let sent = 0;
  for (let at = 0; at < bytes.length; at += 1) {
    sent += sentWeight(bytes[at]!);
    if (sent > budget) {
      let end = at;
      while (end > 0 && isContinuation(bytes[end])) {
        end -= 1;
      }
      return end > 0 ? end : Math.min(bytes.length, utf8Width(bytes[0]));
    }
  }
  return bytes.length;
};

const readContained = async (
  resolved: ResolvedPath,
  maxBytes: number,
  offset = 0,
): Promise<{ content: string; truncated: boolean; bytes: number; size: number; offset: number; nextOffset?: number; binary: boolean; image?: { mediaType: ImageAttachmentMediaType; data: Buffer }; video?: string }> => {
  if (resolved.kind === 'directory') {
    throw new Error(`${resolved.path} is a directory; use fs.list.`);
  }
  if (resolved.kind === 'other') {
    // A FIFO, a socket, a device. Opening one does not fail — it *blocks*,
    // and a tool call that never returns is worse than one that refuses.
    throw new Error(`${resolved.path} is not a regular file.`);
  }
  // `O_NONBLOCK` alongside the check above, and not instead of it: the check
  // gives a refusal an agent can read, and this makes the failure mode of
  // *missing* one a returned error rather than a turn that never ends. It
  // has no effect on a regular file.
  const handle = await openContained(resolved, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat();
    if (info.isDirectory()) {
      throw new Error(`${resolved.path} is a directory; use fs.list.`);
    }
    // An image is recognized from its own header, read apart from the text
    // cap (a cap shorter than a PNG signature would hide it), and read
    // whole up to the per-image cap: a third of a PNG is no picture at
    // all. Over that cap it stays a binary file, and the result says so.
    // 64 bytes: a WebM names its doctype a few dozen bytes in.
    const header = Buffer.alloc(Math.min(info.size, 64));
    const { bytesRead: headerRead } = await handle.read(header, 0, header.length, 0);
    const mediaType = imageMediaTypeOf(header.subarray(0, headerRead));
    if (mediaType !== undefined) {
      if (info.size <= IMAGE_ATTACHMENT_MAX_BYTES) {
        const whole = Buffer.alloc(info.size);
        const { bytesRead: wholeRead } = await handle.read(whole, 0, info.size, 0);
        return { content: '', truncated: false, bytes: wholeRead, size: info.size, offset: 0, binary: true, image: { mediaType, data: whole.subarray(0, wholeRead) } };
      }
      return { content: '', truncated: false, bytes: 0, size: info.size, offset: 0, binary: true, image: { mediaType, data: Buffer.alloc(0) } };
    }
    // A video is binary like any other, but said to be one: an agent told
    // only "binary" about a screen recording cannot say what it holds.
    const video = videoFormatOf(header.subarray(0, headerRead));
    if (video !== undefined) {
      return { content: '', truncated: false, bytes: 0, size: info.size, offset: 0, binary: true, video };
    }
    // An offset that lands inside a character (one a model computed rather
    // than took from `nextOffset`) moves forward to the next whole one,
    // three bytes at most, rather than opening the page with mojibake.
    let start = Math.min(offset, info.size);
    if (start > 0 && start < info.size) {
      const peek = Buffer.alloc(3);
      const { bytesRead: peeked } = await handle.read(peek, 0, Math.min(3, info.size - start), start);
      let skip = 0;
      while (skip < peeked && isContinuation(peek[skip])) {
        skip += 1;
      }
      start += skip;
    }
    let length = Math.max(0, Math.min(info.size - start, maxBytes));
    let buffer = Buffer.alloc(length);
    let { bytesRead } = await handle.read(buffer, 0, length, start);
    // A cap narrower than the character at `start` would otherwise return
    // half of it and point `nextOffset` into its middle, where the next
    // read skips the rest: the character lost. The page grows to that one
    // character instead, four bytes at most.
    if (bytesRead > 0 && start + bytesRead < info.size && wholeCharacterLength(buffer.subarray(0, bytesRead)) === 0) {
      length = Math.min(info.size - start, utf8Width(buffer[0]));
      buffer = Buffer.alloc(length);
      ({ bytesRead } = await handle.read(buffer, 0, length, start));
    }
    const read = buffer.subarray(0, bytesRead);
    if (looksBinary(read)) {
      return { content: '', truncated: false, bytes: bytesRead, size: info.size, offset: start, binary: true };
    }
    const end = start + bytesRead;
    // Only a page that stops short of the end is trimmed to a character
    // boundary; the file's own last byte is where it ends, whole or not.
    // Then the page is held to the cap as sent, which leaves text with
    // nothing to escape exactly as long as it was.
    const kept = sentLength(read.subarray(0, end < info.size ? wholeCharacterLength(read) : bytesRead), maxBytes);
    const nextOffset = start + kept < info.size ? start + kept : undefined;
    return {
      content: read.subarray(0, kept).toString('utf8'),
      truncated: nextOffset !== undefined,
      bytes: kept,
      size: info.size,
      offset: start,
      ...(nextOffset === undefined ? {} : { nextOffset }),
      binary: false,
    };
  } finally {
    await handle.close();
  }
};

export const createReadTool = (
  config: JsonObject,
  ledger: TaintedWriteLedger,
  isLedger: () => Promise<LedgerGuard>,
  serialized: KeyedSerializer,
  isProtected: () => Promise<ProtectedPathGuard>,
): Tool => ({
  name: 'fs.read',
  activity: 'reading a file',
  description: 'Read a UTF-8 text file inside one of this agent’s roots. A PNG, JPEG, GIF, or WebP image (a screenshot, say) is shown to you as an image, up to 5 MB.',
  risk: 'safe',
  // Changes nothing, so a response's reads run together (`Tool.readOnly`).
  readOnly: true,
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute, or relative to the agent’s first root.' },
      maxBytes: { type: 'number', description: 'Stop after this many bytes.' },
      offset: { type: 'number', description: 'Start this many bytes in. A clipped read returns nextOffset; pass it here to read on.' },
    },
    required: ['path'],
  },
  async execute(input, session, context) {
    const settings = settingsFor(config, session);
    const requested = requireString(input, 'path');
    const resolved = await resolveWithinRoots(settings.roots, requested, { home: settings.home });
    await refuseProtected(isProtected, resolved, requested);
    const maxBytes = narrowed(input.maxBytes, settings.maxBytes);
    const offset = typeof input.offset === 'number' && Number.isFinite(input.offset) && input.offset > 0
      ? Math.floor(input.offset)
      : 0;
    // Per call, not per tool: most files an agent reads are its operator's,
    // and only the ones a tainted session wrote carry a label — see the
    // ledger. Bytes and label are read as one step under the path's own
    // lock, so a write from this process landing between them cannot pair
    // old bytes with a new record; a write from another process is not
    // under this lock, so the ledger is read on both sides of the bytes
    // (`recordedTrustAmong` takes the second snapshot) and the lower label
    // stands — a peer records before its bytes land, so a record missing
    // from the first read is in the second. Marked after the read
    // succeeded, since a refused read put nothing in front of the model.
    const { result, recorded } = await serialized(resolved.path, async () => {
      const snapshot = await ledger.snapshot(session.agent.id);
      const contents = await readContained(resolved, maxBytes, offset);
      return {
        result: contents,
        // The result names the file's path, directories included — see
        // `withAncestors`.
        recorded: lowest(
          await recordedTrustAmong(ledger, session.agent.id, [resolved.path], resolved.root, snapshot),
          await ledgerContentTrustAmong(isLedger, [[resolved.path, {
            identity: resolved.identity,
            // A page from past the start is as partial as a clipped one: the
            // records before it are not in front of the label either.
            ...(contents.binary ? {} : { raw: contents.content, truncated: contents.truncated || contents.offset > 0 }),
          }]]),
        ),
      };
    });
    if (recorded !== undefined) {
      context?.markTrust?.(recorded);
    }
    return {
      path: relativeTo(resolved.root, resolved.path),
      absolutePath: resolved.path,
      ...(result.binary
        ? {
            binary: true,
            bytes: result.size,
            ...showImage(result.image, path.basename(resolved.path), context),
            ...(result.video === undefined ? {} : { video: { format: result.video, shown: false, reason: VIDEO_NOT_SHOWN } }),
          }
        : {
            content: result.content,
            bytes: result.bytes,
            size: result.size,
            // Said outright rather than left for the model to notice: a
            // silently clipped file reads as a complete one, and a summary
            // written from half a document is confidently wrong.
            truncated: result.truncated,
            // Named only when they say something: an ordinary whole-file
            // read looks exactly as it did before paging existed.
            ...(result.offset > 0 ? { offset: result.offset } : {}),
            ...(result.nextOffset === undefined ? {} : { nextOffset: result.nextOffset }),
          }),
    };
  },
});

/**
 * Hands an image file to the model through the call's `attachImage`
 * sink, and says in the result whether it did — and why not, so an agent
 * told a file is a PNG never answers as if it had looked at it.
 */
const showImage = (
  image: { mediaType: ImageAttachmentMediaType; data: Buffer } | undefined,
  name: string,
  context: ExecutionContext | undefined,
): JsonObject => {
  if (image === undefined) {
    return {};
  }
  if (image.data.length === 0) {
    return { image: { mediaType: image.mediaType, shown: false, reason: `The image is over the ${IMAGE_ATTACHMENT_MAX_BYTES}-byte limit for one image.` } };
  }
  if (!context?.attachImage) {
    return { image: { mediaType: image.mediaType, shown: false, reason: 'This runtime cannot show images to the model.' } };
  }
  try {
    context.attachImage({ mediaType: image.mediaType, data: image.data.toString('base64'), name });
    return { image: { mediaType: image.mediaType, shown: true } };
  } catch (error) {
    return { image: { mediaType: image.mediaType, shown: false, reason: error instanceof Error ? error.message : String(error) } };
  }
};
