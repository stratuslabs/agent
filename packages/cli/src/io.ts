import { stat } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { escapeControlCharacters, type JsonValue } from '@stratusagent/core';

export const writeLine = (stream: Pick<typeof process.stdout, 'write'>, line = ''): void => {
  stream.write(`${line}\n`);
};

/**
 * `text` ending in a full stop, so a sentence that follows it does not run
 * into it, and a warning that adds its own stop to a message that already
 * has one does not end in two.
 */
export const asSentence = (text: string): string => {
  const trimmed = text.trimEnd();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
};

/**
 * A `Warning:` line for a message another part of Stratus wrote: a loader,
 * a config reader, a daemon's reply. Some of those end in a full stop and
 * some do not, so every command that passes one on goes through here, and
 * the same warning reads the same whichever command printed it.
 *
 * Such a message can quote text nobody here wrote: a file's contents in a
 * parser's complaint, a skill's directory name, a provider's or plugin's
 * error. Its control characters are spelled out (`\u001b`, `\n`), so an
 * escape sequence in it cannot clear the screen, retitle the terminal or
 * hide the rest of the line, and a newline cannot start a line that reads
 * as another warning. Spelling out is idempotent: a caller that already
 * escaped its message prints the same.
 */
export const writeWarning = (stream: Pick<typeof process.stdout, 'write'>, message: string): void => {
  writeLine(stream, `Warning: ${escapeControlCharacters(asSentence(message))}`);
};

/**
 * The `Error:` line for the same kind of message: a daemon's answer, an
 * exception's text, a config reader's complaint. Ends in one full stop
 * whichever of them it came from, and spells out control characters, like
 * a warning.
 */
export const writeError = (stream: Pick<typeof process.stdout, 'write'>, message: string): void => {
  writeLine(stream, `Error: ${escapeControlCharacters(asSentence(message))}`);
};

/** The part of a stdio stream `watchOutputReader` needs: its error events. */
export interface OutputErrorSource {
  on(event: 'error', listener: (error: NodeJS.ErrnoException) => void): unknown;
}

/**
 * Lets the reader of a piped stream stop early. `stratus events | grep -q
 * github` closes the pipe once grep matches, and the next write fails with
 * EPIPE: unhandled, that was a stack trace and exit 1, which fails a script
 * under `set -o pipefail` that got exactly the answer it asked for (#909).
 *
 * The output nobody reads is dropped and the command carries on to its own
 * exit code. Exiting 0 at the first failed write, the usual EPIPE idiom,
 * would report success for a command it cut short: `stratus update | head
 * -1` would stop partway through the update it was reporting on. A
 * foreground `stratus serve` keeps serving the same way; everything it
 * prints is in its log file too. The returned signal aborts when the reader
 * is gone, for a command that never finishes on its own (`logs --follow`)
 * to stop on.
 *
 * Every other write error still throws, as an uncaught exception the way it
 * did before: a full disk is not a reader that stopped reading, and the
 * output that was asked for did not arrive.
 */
export const watchOutputReader = (stream: OutputErrorSource): AbortSignal => {
  const readerGone = new AbortController();
  stream.on('error', (error) => {
    if (error.code !== 'EPIPE') {
      throw error;
    }
    readerGone.abort();
  });
  return readerGone.signal;
};

/**
 * Text Stratus did not write, shown over several lines: an agent's reply, or
 * what a tool handed back. Line breaks and tabs stay, since they give a
 * reply its paragraphs and a code block its indentation. Every other
 * control character is spelled out as {@link escapeControlCharacters} does,
 * so an escape sequence a model was steered into writing can't hide words,
 * forge a link or reach the clipboard. A CRLF reads as one break. A CR on
 * its own is spelled out: it sends the cursor back to the start of the line,
 * and what follows overwrites what the line said.
 */
export const escapeControlCharactersKeepingLines = (text: string): string =>
  text
    .split(/\r?\n/)
    .map((line) => line.split('\t').map(escapeControlCharacters).join('\t'))
    .join('\n');

export const stringifyValue = (value: JsonValue): string => {
  if (typeof value === 'string') {
    return value;
  }

  return JSON.stringify(value, null, 2);
};

export const readPromptFromStdin = async (stdin: NodeJS.ReadableStream): Promise<string> => {
  stdin.setEncoding('utf8');

  let data = '';
  for await (const chunk of stdin) {
    data += chunk;
  }

  return data.trim();
};

/**
 * Stdin exactly as it arrived, for a value where whitespace may be part of
 * it.
 *
 * `readPromptFromStdin` trims, which is right for a prompt and wrong for a
 * secret: a key whose real value has a leading space would be stored as a
 * *different* key, reported as stored, and then fail authentication with
 * nothing to look at — this command never prints a value back.
 */
export const readSecretFromStdin = async (stdin: NodeJS.ReadableStream): Promise<string> => {
  stdin.setEncoding('utf8');

  let data = '';
  for await (const chunk of stdin) {
    data += chunk;
  }

  return data;
};

/** Stdin as a terminal: the TTY parts `readSecretAtTerminal` uses. */
export interface TerminalInput extends NodeJS.ReadableStream {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?(mode: boolean): unknown;
}

/**
 * A secret typed or pasted at a terminal, read with nothing shown.
 *
 * A terminal echoes every byte it is sent until the program reading it says
 * otherwise, so a key read from one the way a pipe is read is printed on the
 * screen, into the scrollback and into any screen share. Raw mode turns that
 * echo off, and the terminal's line editing with it, so the little editing
 * a pasted value needs is done here: Enter starts a new line (a PEM key or
 * a JSON file can be pasted whole), Backspace removes the last character,
 * Ctrl-D ends the value, and Ctrl-C cancels, which resolves `undefined`.
 * Cursor keys and other control keys are dropped rather than edited with:
 * nothing on the screen would show where the cursor went. A tab is kept,
 * since indentation in a pasted file is part of it.
 *
 * The terminal leaves raw mode on every way out, the input ending included,
 * and the stream is paused so it no longer holds the process open.
 */
export const readSecretAtTerminal = (input: TerminalInput): Promise<string | undefined> => new Promise((resolve, reject) => {
  const wasRaw = input.isRaw === true;
  const decoder = new StringDecoder('utf8');
  let value = '';
  // Inside an escape sequence: '' just after ESC, then '[' or 'O' and what
  // followed. A CSI sequence ends at a byte from @ to ~, an SS3 one after
  // one more character; anything else after ESC is an Alt-key pair.
  let escape: string | undefined;
  let afterReturn = false;

  const finish = (result: string | undefined, error?: unknown): void => {
    input.off('data', onData);
    input.off('end', onEnd);
    input.off('error', onError);
    input.setRawMode?.(wasRaw);
    input.pause();
    if (error === undefined) {
      resolve(result);
    } else {
      reject(error);
    }
  };

  /** True once the value is finished: Ctrl-D or Ctrl-C was in `text`. */
  const take = (text: string): boolean => {
    for (const character of text) {
      const returned = afterReturn;
      afterReturn = false;
      if (escape !== undefined) {
        if (escape === '') {
          escape = character === '[' || character === 'O' ? character : undefined;
        } else if (escape === 'O') {
          escape = undefined;
        } else {
          // Parameter and intermediate bytes, then one final byte.
          escape = /[@-~]/.test(character) ? undefined : `${escape}${character}`;
        }
        continue;
      }
      switch (character) {
        case '\u0003':
          finish(undefined);
          return true;
        case '\u0004':
          finish(value);
          return true;
        case '\r':
          value += '\n';
          afterReturn = true;
          break;
        case '\n':
          // A pasted CRLF is one line break, not two.
          if (!returned) {
            value += '\n';
          }
          break;
        case '\u007f':
        case '\b':
          value = Array.from(value).slice(0, -1).join('');
          break;
        case '\u001b':
          escape = '';
          break;
        default:
          if (character === '\t' || character >= ' ') {
            value += character;
          }
      }
    }
    return false;
  };

  const onData = (chunk: Buffer | string): void => {
    take(typeof chunk === 'string' ? chunk : decoder.write(chunk));
  };
  const onEnd = (): void => {
    if (!take(decoder.end())) {
      finish(value);
    }
  };
  const onError = (error: unknown): void => {
    finish(undefined, error);
  };

  input.setRawMode?.(true);
  input.on('data', onData);
  input.on('end', onEnd);
  input.on('error', onError);
  input.resume();
});

export const pathExists = async (candidate: string): Promise<boolean> => {
  try {
    await stat(candidate);
    return true;
  } catch {
    return false;
  }
};
