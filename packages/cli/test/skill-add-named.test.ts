import './home-guard.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { runCli } from '../src/index.ts';

const createStreams = () => {
  let stdout = '';
  let stderr = '';
  return {
    streams: {
      stdout: { write(chunk: string) { stdout += chunk; return true; } },
      stderr: { write(chunk: string) { stderr += chunk; return true; } },
    },
    output: {
      get stdout() { return stdout; },
      get stderr() { return stderr; },
    },
  };
};

const skill = async (source: string, dir: string, name = dir): Promise<void> => {
  await mkdir(path.join(source, dir), { recursive: true });
  await writeFile(path.join(source, dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Use when testing ${dir}.\n---\n\n# ${dir}\n`);
};

/**
 * A home with one agent, Ava, and a source offering `hn-search`, plus
 * `pdf`, whose name disagrees with its directory, so it is refused.
 */
const fixture = async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'stratus-skill-named-'));
  const source = await mkdtemp(path.join(os.tmpdir(), 'stratus-skill-named-src-'));
  await skill(source, 'hn-search');
  await skill(source, 'pdf', 'pdf-processing');
  await mkdir(path.join(home, '.stratus', 'agents'), { recursive: true });
  await writeFile(path.join(home, '.stratus', 'agents', 'ava.md'), '---\nname: Ava\nid: ava\n---\n\nYou are Ava.\n');
  return { home, source, env: { cwd: home, homeDir: home, processEnv: {} } };
};

test('skill add exits 1 when a skill named with --skill is not installed, after installing the rest', async () => {
  const { home, source, env } = await fixture();
  const { streams, output } = createStreams();
  const code = await runCli({ argv: ['skill', 'add', source, '--skill', 'hn-search', '--skill', 'hn-serach', '--no-reload'], streams, env });

  assert.equal(code, 1, output.stderr);
  // The rest still installed.
  assert.match(output.stdout, /installed hn-search/);
  await readFile(path.join(home, '.stratus', 'skills', 'hn-search', 'SKILL.md'), 'utf8');
  // The per-skill warning, then one closing line naming what was asked for.
  assert.match(output.stderr, /skipped hn-serach: the source does not offer a skill with this id/);
  assert.match(output.stderr, /Error: hn-serach, named with --skill, was not installed\./);
});

test('skill add --agent enables what installed and still exits 1 for a named skill that did not', async () => {
  const { home, source, env } = await fixture();
  const { streams, output } = createStreams();
  const code = await runCli({ argv: ['skill', 'add', source, '--skill', 'hn-search', '--skill', 'pdf', '--agent', 'ava', '--no-reload'], streams, env });

  assert.equal(code, 1, output.stderr);
  assert.match(output.stdout, /enabled for Ava .*: hn-search/);
  const soul = await readFile(path.join(home, '.stratus', 'agents', 'ava.md'), 'utf8');
  assert.match(soul, /skills:\n  - hn-search\n/);
  assert.doesNotMatch(soul, /- pdf/);
  assert.match(output.stderr, /skipped pdf: name "pdf-processing" does not match/);
  // Named once in the closing line, however many reasons it was skipped for.
  assert.equal(output.stderr.match(/Error: pdf, named with --skill, was not installed\./g)?.length, 1);

  // Run again: hn-search is already enabled, and pdf still is not installed.
  const again = createStreams();
  const againCode = await runCli({ argv: ['skill', 'add', source, '--skill', 'hn-search', '--skill', 'pdf', '--agent', 'ava', '--no-reload'], streams: again.streams, env });
  assert.equal(againCode, 1, again.output.stderr);
  assert.match(again.output.stdout, /already has all of these enabled/);
  assert.match(again.output.stderr, /Error: pdf, named with --skill, was not installed\./);
});

test('skill add names every --skill it did not install, once each', async () => {
  const { source, env } = await fixture();
  const { streams, output } = createStreams();
  const code = await runCli({ argv: ['skill', 'add', source, '--skill', 'hn-search', '--skill', 'nope', '--skill', 'pdf', '--skill', 'nope', '--no-reload'], streams, env });

  assert.equal(code, 1, output.stderr);
  assert.match(output.stderr, /Error: nope and pdf, named with --skill, were not installed\./);
});

test('skill add exits 0 when every --skill it named is installed or already there', async () => {
  const { source, env } = await fixture();
  const first = createStreams();
  assert.equal(await runCli({ argv: ['skill', 'add', source, '--skill', 'hn-search', '--no-reload'], streams: first.streams, env }), 0, first.output.stderr);
  const again = createStreams();
  assert.equal(await runCli({ argv: ['skill', 'add', source, '--skill', 'hn-search', '--agent', 'ava', '--no-reload'], streams: again.streams, env }), 0, again.output.stderr);
  assert.doesNotMatch(again.output.stderr, /Error:/);
});

test('skill add exits 0 for a named skill the source offers twice: the first copy installs, the second is skipped', async () => {
  const { home, source, env } = await fixture();
  await skill(path.join(source, 'skills'), 'hn-search');
  const { streams, output } = createStreams();
  const code = await runCli({ argv: ['skill', 'add', source, '--skill', 'hn-search', '--no-reload'], streams, env });

  assert.equal(code, 0, output.stderr);
  assert.match(output.stderr, /skipped hn-search: the source offers this id more than once/);
  await readFile(path.join(home, '.stratus', 'skills', 'hn-search', 'SKILL.md'), 'utf8');
  assert.doesNotMatch(output.stderr, /Error:/);
});

test('a whole-source skill add still exits 0 when one skill it found is refused', async () => {
  // The operator named none of them: the refused one is the source's
  // problem, said in its warning, and the rest installs as the docs say.
  const { source, env } = await fixture();
  const { streams, output } = createStreams();
  const code = await runCli({ argv: ['skill', 'add', source, '--no-reload'], streams, env });

  assert.equal(code, 0, output.stderr);
  assert.match(output.stdout, /installed hn-search/);
  assert.match(output.stderr, /skipped pdf:/);
  assert.doesNotMatch(output.stderr, /Error:/);
});
