import './home-guard.ts';
import test from 'node:test';
import assert from 'node:assert/strict';

import { parseCommand } from '../src/index.ts';

/**
 * Every number option the CLI takes, with where its value lands. Each one
 * read its value with `Number()` and a rule of its own, so a lone space was
 * 0 (`update --drain-timeout " "` stopped running turns at once), `0x10`
 * and `1e2` passed most of them but not `sessions --limit`, and `2.7` was
 * floored by some and refused by others.
 */
const WHOLE: Array<{ argv: string[]; read: (parsed: Record<string, unknown>) => unknown; min: number; max?: number }> = [
  { argv: ['logs', '--lines'], read: (parsed) => parsed.limit, min: 0 },
  { argv: ['logs', '-n'], read: (parsed) => parsed.limit, min: 0 },
  { argv: ['memory', 'search', 'ava', 'deploy', '--limit'], read: (parsed) => parsed.limit, min: 1 },
  { argv: ['memory', 'passes', 'ava', '--limit'], read: (parsed) => parsed.limit, min: 1 },
  { argv: ['run', '--prompt', 'hi', '--max-turns'], read: (parsed) => parsed.maxTurns, min: 1 },
  { argv: ['chat', '--max-turns'], read: (parsed) => parsed.maxTurns, min: 1 },
  { argv: ['dashboard', '--port'], read: (parsed) => parsed.port, min: 0, max: 65_535 },
  { argv: ['serve', '--api-port'], read: (parsed) => parsed.apiPort, min: 0, max: 65_535 },
  { argv: ['sessions', '--limit'], read: (parsed) => parsed.limit, min: 1 },
];

/** Options in seconds, which take a fraction, stored in milliseconds. */
const SECONDS: Array<{ argv: string[]; read: (parsed: Record<string, unknown>) => unknown }> = [
  { argv: ['restart', '--drain-timeout'], read: (parsed) => parsed.drainTimeoutMs },
  { argv: ['update', '--drain-timeout'], read: (parsed) => parsed.drainTimeoutMs },
  { argv: ['serve', '--idle-timeout'], read: (parsed) => parsed.idleTimeoutMs },
];

const parse = (argv: string[]): Record<string, unknown> => parseCommand(argv) as unknown as Record<string, unknown>;

const flagOf = (argv: string[]): string => argv.at(-1)!;

test('every number option refuses what only Number() reads as a number, naming the option and the value', () => {
  for (const { argv } of [...WHOLE, ...SECONDS]) {
    // Enough digits to overflow a double read as Infinity, which would lift
    // `--max-turns`' ceiling instead of setting one.
    for (const value of [' ', ' 5', '5 ', '0x10', '0b11', '1e2', '+3', '-1', '-0', 'Infinity', '1_000', 'ten', '9'.repeat(309), `${'9'.repeat(309)}.5`]) {
      assert.throws(
        () => parse([...argv, value]),
        (error: Error) => error.message.startsWith(`Invalid value for ${flagOf(argv)}: ${value}. Use `),
        `${argv.join(' ')} ${JSON.stringify(value)}`,
      );
    }
  }
});

test('a whole-number option refuses a fraction instead of rounding it down, and keeps its range', () => {
  for (const { argv, read, min, max } of WHOLE) {
    for (const value of ['2.7', '.5', '1.']) {
      assert.throws(() => parse([...argv, value]), /Invalid value for .*: .*\. Use a whole number/, `${argv.join(' ')} ${value}`);
    }
    assert.equal(read(parse([...argv, String(min)])), min, argv.join(' '));
    assert.equal(read(parse([...argv, '7'])), 7, argv.join(' '));
    assert.equal(read(parse([...argv, '007'])), 7, argv.join(' '));
    if (min > 0) {
      assert.throws(() => parse([...argv, String(min - 1)]), new RegExp(`Use a whole number of ${min} or more\\.$`), argv.join(' '));
    }
    if (max !== undefined) {
      assert.equal(read(parse([...argv, String(max)])), max, argv.join(' '));
      assert.throws(() => parse([...argv, String(max + 1)]), new RegExp(`Use a whole number from ${min} to ${max}\\.$`), argv.join(' '));
    }
  }
});

test('an option in seconds takes a whole number or a fraction, 0 included', () => {
  for (const { argv, read } of SECONDS) {
    assert.equal(read(parse([...argv, '0'])), 0, argv.join(' '));
    assert.equal(read(parse([...argv, '30'])), 30_000, argv.join(' '));
    assert.equal(read(parse([...argv, '2.5'])), 2_500, argv.join(' '));
    assert.equal(read(parse([...argv, '.5'])), 500, argv.join(' '));
    assert.throws(() => parse([...argv, '-1']), /Use a number of seconds, 0 or more\.$/, argv.join(' '));
  }
});
