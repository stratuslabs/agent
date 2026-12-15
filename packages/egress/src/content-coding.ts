import zlib from 'node:zlib';
import type { Transform } from 'node:stream';

/**
 * Undoing a response's `Content-Encoding`, so a body is read as the text it
 * holds rather than as compressed bytes.
 *
 * No request here names an encoding, and servers compress anyway: S3 and
 * other static hosts serve a file uploaded pre-compressed with its stored
 * `Content-Encoding: gzip`, whatever the client asked for. gzip, deflate
 * and br are the codings servers send unasked; anything else is refused by
 * name rather than handed on as bytes nobody can read.
 *
 * Lenient about a stream that stops early, as browsers are: what was
 * uncompressed before the end is kept (`Z_SYNC_FLUSH` at the finish, as
 * undici does).
 */
const unzip = (): Transform => zlib.createUnzip({
  flush: zlib.constants.Z_SYNC_FLUSH,
  finishFlush: zlib.constants.Z_SYNC_FLUSH,
});
const brotli = (): Transform => zlib.createBrotliDecompress({
  flush: zlib.constants.BROTLI_OPERATION_FLUSH,
  finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH,
});

// `createUnzip` reads either wrapper, so `deflate` with a zlib header (what
// the name means) and a gzip stream sent under the wrong name both read.
// A Map, not an object: the name comes from the server, and `constructor`
// or `__proto__` must not find something on an object's prototype.
const DECODERS = new Map<string, () => Transform>([
  ['gzip', unzip],
  ['x-gzip', unzip],
  ['deflate', unzip],
  ['br', brotli],
]);

/** More layers than any server sends; each one is a decoder held open. */
const MAX_CODINGS = 5;

export type ContentDecoding =
  | { decoders: Array<{ coding: string; stream: Transform }> }
  | { refused: string };

/**
 * The decoders a `Content-Encoding` header calls for, first to apply
 * first. The header lists codings in the order they were applied, so they
 * are undone last to first. `identity` is no coding at all.
 */
export const contentDecodingFor = (header: string | string[] | undefined): ContentDecoding => {
  const listed = (Array.isArray(header) ? header.join(',') : header ?? '')
    .split(',')
    .map((coding) => coding.trim().toLowerCase())
    .filter((coding) => coding.length > 0 && coding !== 'identity');
  if (listed.length > MAX_CODINGS) {
    return { refused: `it is encoded ${listed.length} times over, and at most ${MAX_CODINGS} layers are undone` };
  }
  const unknown = listed.find((coding) => !DECODERS.has(coding));
  if (unknown !== undefined) {
    // A coding is a token; anything else isn't repeated back.
    const named = /^[a-z0-9!#$%&'*+.^_`|~-]{1,32}$/.test(unknown) ? `"${unknown}"` : 'something unnamed';
    return { refused: `it is encoded as ${named}, and only gzip, deflate and br can be undone` };
  }
  return {
    decoders: listed.reverse().map((coding) => ({ coding, stream: DECODERS.get(coding)!() })),
  };
};
