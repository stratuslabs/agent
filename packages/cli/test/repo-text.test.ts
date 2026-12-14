import './home-guard.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

// A file in this repository can hold a character that changes how it
// reads without showing itself: a right-to-left override makes a line read
// differently in an editor, a GitHub diff or a Release page than what it
// holds, and a raw ESC prints as a terminal command when someone cats or
// diffs the file. These reached the repository more than once, written
// through tools that turn a typed escape into the character itself, and
// review missed them, so every tracked text file is checked here. Write the
// character as an escape instead.
//
// The ranges are numbers rather than escapes so this file can't hold one of
// them by mistake.

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

const HIDDEN: ReadonlyArray<readonly [number, number]> = [
  [0x00, 0x08], // C0 controls before tab
  [0x0b, 0x0c], // vertical tab, form feed
  [0x0e, 0x1f], // the rest of C0, ESC included
  [0x7f, 0x9f], // DEL and C1
  [0x061c, 0x061c], // Arabic letter mark
  [0x200e, 0x200f], // left-to-right and right-to-left marks
  [0x2028, 0x2029], // line and paragraph separators
  [0x202a, 0x202e], // bidi embeddings and overrides
  [0x2066, 0x2069], // bidi isolates
  [0xfeff, 0xfeff], // byte order mark, zero-width no-break space
];

const hidden = (code: number): boolean => HIDDEN.some(([low, high]) => code >= low && code <= high);

const codePoint = (code: number): string => `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;

/** Where `text` holds a hidden character, as `line:column U+XXXX`, both from 1. */
const hiddenCharacters = (text: string): string[] => {
  const found: string[] = [];
  let line = 1;
  let column = 0;
  for (const character of text) {
    const code = character.codePointAt(0)!;
    column += 1;
    if (hidden(code)) {
      found.push(`${line}:${column} ${codePoint(code)}`);
    }
    if (code === 0x0a) {
      line += 1;
      column = 0;
    }
  }
  return found;
};

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * What is wrong with a file's bytes: `undefined` for a binary file, which
 * isn't checked (git's own rule: a NUL in its first 8,000 bytes), else
 * `not UTF-8` or where it holds a hidden character.
 */
const fileProblems = (bytes: Uint8Array): string[] | undefined => {
  if (bytes.subarray(0, 8000).includes(0)) {
    return undefined;
  }
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    return ['not UTF-8'];
  }
  return hiddenCharacters(text);
};

test('hiddenCharacters finds controls and bidi characters, and leaves ordinary text alone', () => {
  const of = (...codes: number[]): string => String.fromCodePoint(...codes);
  assert.deepEqual(hiddenCharacters(`a${of(0x202e)}b`), ['1:2 U+202E']);
  assert.deepEqual(hiddenCharacters(`one\ntwo ${of(0x1b)}[2J`), ['2:5 U+001B']);
  assert.deepEqual(hiddenCharacters(`x\r\n${of(0x2066)}y${of(0x2069)}`), ['2:1 U+2066', '2:3 U+2069']);
  // Each range's ends.
  for (const code of [0x00, 0x08, 0x0b, 0x0c, 0x0e, 0x1f, 0x7f, 0x9f, 0x061c, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a, 0x2066, 0xfeff]) {
    assert.deepEqual(hiddenCharacters(of(code)), [`1:1 ${codePoint(code)}`]);
  }
  // Tab, line feed and carriage return; the neighbours of each range; text
  // this repository uses on purpose (a no-break space, an emoji joined with
  // ZWJ and a variation selector); and a character outside the BMP, which
  // counts as one column.
  for (const code of [0x09, 0x0a, 0x0d, 0x20, 0x7e, 0xa0, 0x061b, 0x061d, 0x200d, 0x2010, 0x2027, 0x202f, 0x2065, 0x206a, 0xfe0f, 0xfefe, 0xff00]) {
    assert.deepEqual(hiddenCharacters(of(code)), [], codePoint(code));
  }
  assert.deepEqual(hiddenCharacters(`${of(0x1f469, 0x200d, 0x1f4bb)}${of(0x7f)}`), ['1:4 U+007F']);
  assert.deepEqual(hiddenCharacters('caf\u00e9 \u2192 na\u00efve'), []);
});

test('fileProblems reads the bytes as they are: a byte order mark, other encodings, binary files', () => {
  // A decoder drops a leading byte order mark unless told not to.
  assert.deepEqual(fileProblems(Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x0a])), ['1:1 U+FEFF']);
  assert.deepEqual(fileProblems(Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x1b])), ['1:1 U+FEFF', '1:3 U+001B']);
  // "cafe" with a Latin-1 e acute.
  assert.deepEqual(fileProblems(Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a])), ['not UTF-8']);
  assert.deepEqual(fileProblems(Buffer.from('plain text', 'utf8')), []);
  assert.equal(fileProblems(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x1b])), undefined);
  // A NUL past the first 8,000 bytes is text with a NUL in it.
  assert.deepEqual(fileProblems(Buffer.concat([Buffer.alloc(8000, 0x61), Buffer.from([0x00])])), ['1:8001 U+0000']);
  assert.deepEqual(fileProblems(new Uint8Array()), []);
});

test('no tracked text file holds a raw control or bidi character', async (t) => {
  try {
    await access(path.join(REPO_ROOT, '.git'));
  } catch {
    t.skip('not a git checkout, so there is no list of tracked files');
    return;
  }
  const { stdout } = await promisify(execFile)('git', ['ls-files', '-z'], { cwd: REPO_ROOT, maxBuffer: 16 * 1024 * 1024 });
  const files = stdout.split('\0').filter((file) => file.length > 0);
  assert.ok(files.length > 0, 'git ls-files listed nothing');
  const problems: string[] = [];
  let checked = 0;
  for (const file of files) {
    const absolute = path.join(REPO_ROOT, file);
    let stats;
    try {
      stats = await lstat(absolute);
    } catch (error) {
      // Deleted in the working tree but not yet from the index.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        continue;
      }
      throw error;
    }
    if (!stats.isFile()) {
      continue;
    }
    const found = fileProblems(await readFile(absolute));
    if (found === undefined) {
      continue;
    }
    checked += 1;
    for (const place of found) {
      problems.push(place === 'not UTF-8' ? `${file}: ${place}` : `${file}:${place}`);
    }
  }
  assert.ok(checked > 0, 'no tracked text file was checked');
  assert.deepEqual(
    problems,
    [],
    `Tracked files hold characters that change how they read without showing (write each as an escape, like \\u202e):\n${problems.join('\n')}`,
  );
});
