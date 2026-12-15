/**
 * A response body as text, in the character set it was written in.
 *
 * Decided the way a browser decides, without the guessing: a byte order
 * mark, then the `charset` of the Content-Type header, then, for an HTML
 * page, a `<meta>` charset near its start, and otherwise UTF-8. UTF-8 is
 * what every body was read as before, so an undeclared page, or one naming
 * a charset this Node can't decode, reads exactly as it did. Before this, a
 * page in windows-1252 or Shift_JIS came back as a row of U+FFFD.
 */

import { TextDecoder } from 'node:util';

/** How far into an HTML page a `<meta>` charset counts, as in a browser. */
const META_PRESCAN_BYTES = 1024;

const decoderFor = (label: string): TextDecoder | undefined => {
  try {
    return new TextDecoder(label);
  } catch {
    // Not a label TextDecoder knows (or this Node was built without the
    // ICU data for it).
    return undefined;
  }
};

const charsetOfContentType = (contentType: string): string | undefined => {
  const match = /;\s*charset\s*=\s*(?:"([^"]*)"|([^;\s]*))/i.exec(contentType);
  const label = (match?.[1] ?? match?.[2] ?? '').trim();
  return label.length > 0 ? label : undefined;
};

/**
 * `<meta charset="…">` or `<meta http-equiv="Content-Type" content="…;
 * charset=…">` in the page's first kilobyte. Read as latin1 so each byte
 * is one character: every charset a page can name this way writes ASCII
 * as ASCII.
 */
const charsetOfMeta = (head: Buffer): string | undefined => {
  const text = head.subarray(0, META_PRESCAN_BYTES).toString('latin1');
  const match = /<meta\s[^>]*?charset\s*=\s*["']?\s*([^\s"'>;/]+)/i.exec(text);
  return match?.[1];
};

const isHtml = (contentType: string | undefined): boolean =>
  contentType === undefined || /^\s*(?:text\/html|application\/xhtml\+xml)\s*(?:;|$)/i.test(contentType);

/**
 * `complete` is false when the cap cut the body short: then a character the
 * cut split is left off, not turned into U+FFFD, so the text still ends
 * between characters in any charset.
 */
export const decodeBody = (bytes: Buffer, contentType: string | undefined, complete: boolean): string => {
  let decoder: TextDecoder | undefined;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    decoder = decoderFor('utf-8');
  } else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    decoder = decoderFor('utf-16be');
  } else if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    decoder = decoderFor('utf-16le');
  }
  if (!decoder && contentType !== undefined) {
    const label = charsetOfContentType(contentType);
    decoder = label === undefined ? undefined : decoderFor(label);
  }
  if (!decoder && isHtml(contentType)) {
    const label = charsetOfMeta(bytes);
    // A page whose <meta> could be read as ASCII is not UTF-16, whatever
    // it says; a browser reads it as UTF-8.
    decoder = label === undefined ? undefined : decoderFor(/^utf-?16/i.test(label) ? 'utf-8' : label);
  }
  return (decoder ?? new TextDecoder('utf-8')).decode(bytes, { stream: !complete });
};
