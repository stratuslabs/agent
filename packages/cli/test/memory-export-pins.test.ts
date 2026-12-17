import './home-guard.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { runCli } from '../src/index.ts';

// A pin is its own record beside the entries, and an export file carries
// entries only, so a moved agent arrives with nothing pinned. Export says
// so, and hands over the command that pins the same facts again.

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

const entry = (n: number, content: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ id: `ava:memory:${n}`, agentId: 'ava', content, createdAt: `2026-01-0${n}T00:00:00.000Z`, trust: 'user', ...extra });

const pin = (n: number) =>
  JSON.stringify({ pins: `ava:memory:${n}`, agentId: 'ava', pinned: true, createdAt: '2026-01-09T00:00:00.000Z' });

const homeWith = async (lines: string[]) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'stratus-cli-export-pins-'));
  await mkdir(path.join(home, '.stratus'), { recursive: true });
  await writeFile(path.join(home, '.stratus', 'memory.jsonl'), `${lines.join('\n')}\n`);
  const env = { cwd: home, homeDir: home, processEnv: {} };
  // One read first, so the state upgrade's own lines are behind us and
  // stderr below holds only what export says.
  assert.equal(await runCli({ argv: ['memory', 'list', 'ava'], streams: createStreams().streams, env }), 0);
  return { home, env };
};

const pinnedStore = () => homeWith([
  entry(1, 'Dylan reviews releases each night.'),
  entry(2, 'The office moved to Southwark.'),
  entry(3, 'Standup is at 9.'),
  entry(4, 'Standup is at 10.', { supersedes: 'ava:memory:3' }),
  entry(5, 'Lunch is at noon.'),
  pin(1),
  pin(2),
  // Pinned, then replaced: a superseded fact can't be pinned again, so the
  // command must not name it.
  pin(3),
]);

const PIN_COMMAND = 'stratus memory pin ava ava:memory:1 ava:memory:2';

test('memory export --file says which facts were pinned and how to pin them again', async () => {
  const { home, env } = await pinnedStore();
  const dump = path.join(home, 'ava.jsonl');
  const exported = createStreams();
  assert.equal(await runCli({ argv: ['memory', 'export', 'ava', '--file', dump], streams: exported.streams, env }), 0, exported.output.stderr);
  assert.match(exported.output.stdout, /Wrote 5 entries of ava/);
  assert.match(exported.output.stdout, /2 of them are pinned here, and a pin doesn't travel in the file\./);
  assert.ok(exported.output.stdout.includes(PIN_COMMAND), exported.output.stdout);

  // The command it prints is the one that puts the pins back.
  const target = await mkdtemp(path.join(os.tmpdir(), 'stratus-cli-export-pins-target-'));
  const targetEnv = { cwd: target, homeDir: target, processEnv: {} };
  assert.equal(await runCli({ argv: ['memory', 'import', 'ava', '--file', dump, '--preserve-trust'], streams: createStreams().streams, env: targetEnv }), 0);
  const before = createStreams();
  assert.equal(await runCli({ argv: ['memory', 'list', 'ava', '--format', 'json'], streams: before.streams, env: targetEnv }), 0);
  assert.deepEqual((JSON.parse(before.output.stdout) as { entries: Array<{ pinned: boolean }> }).entries.filter((e) => e.pinned), []);

  const repin = createStreams();
  assert.equal(await runCli({ argv: PIN_COMMAND.split(' ').slice(1), streams: repin.streams, env: targetEnv }), 0, repin.output.stderr);
  const after = createStreams();
  assert.equal(await runCli({ argv: ['memory', 'list', 'ava', '--format', 'json'], streams: after.streams, env: targetEnv }), 0);
  assert.deepEqual(
    (JSON.parse(after.output.stdout) as { entries: Array<{ id: string; pinned: boolean }> }).entries.filter((e) => e.pinned).map((e) => e.id),
    ['ava:memory:1', 'ava:memory:2'],
  );
});

test('memory export to stdout keeps the JSONL clean and puts the pin note on stderr', async () => {
  const { env } = await pinnedStore();
  const piped = createStreams();
  assert.equal(await runCli({ argv: ['memory', 'export', 'ava'], streams: piped.streams, env }), 0, piped.output.stderr);
  const lines = piped.output.stdout.trim().split('\n');
  assert.equal(lines.length, 5);
  for (const line of lines) {
    assert.doesNotThrow(() => JSON.parse(line), line);
  }
  assert.match(piped.output.stderr, /2 of them are pinned here, and a pin doesn't travel in the file\./);
  assert.ok(piped.output.stderr.includes(PIN_COMMAND), piped.output.stderr);
});

test('memory export names one pinned fact in the singular', async () => {
  const { home, env } = await homeWith([entry(1, 'Dylan reviews releases each night.'), entry(2, 'Lunch is at noon.'), pin(1)]);
  const exported = createStreams();
  assert.equal(await runCli({ argv: ['memory', 'export', 'ava', '--file', path.join(home, 'ava.jsonl')], streams: exported.streams, env }), 0);
  assert.match(exported.output.stdout, /1 of them is pinned here, and a pin doesn't travel in the file\. After the import, pin it again with: stratus memory pin ava ava:memory:1\n/);
});

test('memory export with nothing pinned adds no note', async () => {
  const { home, env } = await homeWith([entry(1, 'Dylan reviews releases each night.'), entry(2, 'Lunch is at noon.')]);
  const dump = path.join(home, 'ava.jsonl');
  const exported = createStreams();
  assert.equal(await runCli({ argv: ['memory', 'export', 'ava', '--file', dump], streams: exported.streams, env }), 0);
  assert.equal(exported.output.stdout, `Wrote 2 entries of ava to ${dump}.\n`);
  assert.equal(exported.output.stderr, '');
  const piped = createStreams();
  assert.equal(await runCli({ argv: ['memory', 'export', 'ava'], streams: piped.streams, env }), 0);
  assert.equal(piped.output.stderr, '');
  assert.equal((await readFile(dump, 'utf8')).trim().split('\n').length, 2);
});

test('memory export quotes an id a shell would split or run, so the printed command pins that id', async () => {
  // Import takes any string as an id, so a file from elsewhere can carry
  // one with a space or shell syntax in it. The command is meant to be
  // pasted into a shell, where it must name the id and run nothing else.
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'stratus-cli-export-pins-sh-'));
  const marker = path.join(scratch, 'ran');
  const id = `ava:memory:it's $(touch ${marker}) 1`;
  const { home, env } = await homeWith([
    JSON.stringify({ id, agentId: 'ava', content: 'Dylan reviews releases each night.', createdAt: '2026-01-01T00:00:00.000Z', trust: 'user' }),
    JSON.stringify({ pins: id, agentId: 'ava', pinned: true, createdAt: '2026-01-09T00:00:00.000Z' }),
  ]);
  const exported = createStreams();
  assert.equal(await runCli({ argv: ['memory', 'export', 'ava', '--file', path.join(home, 'ava.jsonl')], streams: exported.streams, env }), 0);
  const command = /pin it again with: (stratus memory pin .*)\n/.exec(exported.output.stdout)?.[1];
  assert.ok(command !== undefined, exported.output.stdout);
  // What a POSIX shell makes of the printed words: the same three
  // arguments after `stratus`, the id exactly as stored.
  const { stdout } = await promisify(execFile)('sh', ['-c', `printf '%s\\n' ${command.slice('stratus '.length)}`]);
  assert.deepEqual(stdout.split('\n').slice(0, -1), ['memory', 'pin', 'ava', id]);
  await assert.rejects(access(marker), 'the printed command ran the id as shell syntax');
});
