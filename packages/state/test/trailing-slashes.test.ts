import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePublicUrl, withoutTrailingSlashes } from '../src/index.ts';

// The regex every base URL comparison and join used before. Kept here as the
// reference the loop must agree with, on inputs short enough to be quick.
const byRegex = (value: string): string => value.replace(/\/+$/, '');

test('withoutTrailingSlashes removes exactly what the old trailing-slash regex removed', () => {
  const cases = [
    '', '/', '///', 'a', 'a/', 'a//', '/a', '//a//', 'a/b', 'a/b/', 'a//b//',
    'https://api.openai.com/v1', 'https://api.openai.com/v1/', 'https://api.anthropic.com///',
    'http://127.0.0.1:4317/', ' / ', 'a/ ', 'a\\', 'a\\/',
  ];
  for (const value of cases) {
    assert.equal(withoutTrailingSlashes(value), byRegex(value), JSON.stringify(value));
  }
});

// CPU time this process has used, in ms. The timing guards below measure
// with it, not the clock: wall time also counts the time other processes hold
// the CPU, so a loaded machine failed them with no regression.
const cpuNow = (): number => {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1_000;
};

// The regex restarted at every slash of a run that was not at the end:
// 40,000 slashes and then an `x` took 2.4 s on a Mac (CodeQL flagged it as
// js/polynomial-redos). The ceiling is 1 s of CPU time; a tighter one, in
// wall time, flaked on a loaded CI runner before.
test('withoutTrailingSlashes stays fast on a long run of slashes that is not at the end', () => {
  const value = `${'/'.repeat(40_000)}x`;
  const started = cpuNow();
  assert.equal(withoutTrailingSlashes(value), value);
  assert.equal(withoutTrailingSlashes(`${value}${'/'.repeat(40_000)}`), value);
  const elapsed = cpuNow() - started;
  assert.ok(elapsed < 1_000, `took ${Math.round(elapsed)} ms`);
});

test('normalizePublicUrl stays fast on a path with a long run of slashes inside it', () => {
  const value = `https://mac-mini.example.test/${'/'.repeat(40_000)}x`;
  const started = cpuNow();
  assert.equal(normalizePublicUrl(`${value}/`), value);
  const elapsed = cpuNow() - started;
  assert.ok(elapsed < 1_000, `took ${Math.round(elapsed)} ms`);
});
