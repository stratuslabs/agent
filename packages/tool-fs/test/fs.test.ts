import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  AgentRunner,
  InMemorySessionStore,
  ToolRegistry,
  type JsonObject,
  type ModelProvider,
  type Session,
  type Tool,
  renderToolResultContent,
} from '@stratusagent/core';

import { createFsPlugin } from '../src/index.ts';

const registryFor = async (config: JsonObject): Promise<ToolRegistry> => {
  const tools = new ToolRegistry();
  await createFsPlugin(config).setup({ bus: { emit: async () => undefined, subscribe: () => () => undefined } as never, tools });
  return tools;
};

const sessionFor = (agentId: string, tools?: string[]): Session => ({
  id: `session-${agentId}`,
  agent: { id: agentId, name: agentId, ...(tools ? { tools } : {}) },
  status: 'running',
  messages: [],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});

const run = async (tools: ToolRegistry, name: string, input: JsonObject, session: Session) => {
  const tool = tools.get(name) as Tool;
  return tool.execute(input, session);
};

test('only the tools that change nothing declare it, so only they run alongside other calls', async () => {
  const tools = await registryFor({ roots: [os.tmpdir()] });
  const readOnly = tools.list().filter((tool) => tool.readOnly === true).map((tool) => tool.name).sort();
  assert.deepEqual(readOnly, ['fs.list', 'fs.read', 'fs.search']);
  assert.ok(tools.list().some((tool) => tool.name === 'fs.write'), 'the writers are registered and undeclared');
});

test('an agent reads and searches inside its root', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-'));
  await writeFile(path.join(root, 'notes.md'), 'the kettle is in the cupboard\nand the tea is not\n');
  await mkdir(path.join(root, 'sub'), { recursive: true });
  await writeFile(path.join(root, 'sub', 'deep.md'), 'kettle again\n');

  const tools = await registryFor({ roots: [root] });
  const session = sessionFor('ava');

  const read = await run(tools, 'fs.read', { path: 'notes.md' }, session) as JsonObject;
  assert.match(String(read.content), /kettle is in the cupboard/);
  assert.equal(read.truncated, false);

  const listed = await run(tools, 'fs.list', {}, session) as JsonObject;
  assert.deepEqual(
    (listed.entries as Array<{ name: string }>).map((entry) => entry.name).sort(),
    ['notes.md', 'sub'],
  );

  const found = await run(tools, 'fs.search', { query: 'kettle' }, session) as JsonObject;
  assert.deepEqual(
    (found.matches as Array<{ path: string }>).map((match) => match.path).sort(),
    ['notes.md', path.join('sub', 'deep.md')],
  );
});

test('two agents with different roots cannot read each other’s files', async () => {
  const ava = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-ava-'));
  const juno = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-juno-'));
  await writeFile(path.join(ava, 'diary.md'), 'ava’s diary');
  await writeFile(path.join(juno, 'diary.md'), 'juno’s diary');

  // One plugin instance, one config, two agents — which is exactly the
  // arrangement a plugin that resolved its roots at setup would get wrong.
  const tools = await registryFor({
    roots: [],
    agents: { ava: { roots: [ava] }, juno: { roots: [juno] } },
  });

  const asAva = await run(tools, 'fs.read', { path: 'diary.md' }, sessionFor('ava')) as JsonObject;
  assert.equal(asAva.content, 'ava’s diary');
  const asJuno = await run(tools, 'fs.read', { path: 'diary.md' }, sessionFor('juno')) as JsonObject;
  assert.equal(asJuno.content, 'juno’s diary');

  // The same call, by absolute path, into the other agent's root.
  await assert.rejects(
    () => run(tools, 'fs.read', { path: path.join(juno, 'diary.md') }, sessionFor('ava')),
    /outside every root this agent may reach/,
  );

  // An agent with no entry and no defaults has no filesystem at all,
  // rather than inheriting whichever roots were configured for someone else.
  await assert.rejects(
    () => run(tools, 'fs.read', { path: 'diary.md' }, sessionFor('rex')),
    /No filesystem roots are configured/,
  );
});

test('a symlink out of the root is neither readable nor writable, parent case included', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-root-'));
  const outside = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-outside-'));
  await writeFile(path.join(outside, 'credentials.json'), '{"anthropic":{"value":"sk-ant-secret"}}');

  // The two shapes: a link to a file, and a link to a directory that a
  // write can then reach *through*.
  await symlink(path.join(outside, 'credentials.json'), path.join(root, 'creds.json'));
  await symlink(outside, path.join(root, 'elsewhere'));

  const tools = await registryFor({ roots: [root] });
  const session = sessionFor('ava');

  await assert.rejects(
    () => run(tools, 'fs.read', { path: 'creds.json' }, session),
    /outside every root this agent may reach/,
  );
  await assert.rejects(
    () => run(tools, 'fs.read', { path: 'elsewhere/credentials.json' }, session),
    /outside every root/,
  );
  // Writing *through* the link: the string never leaves the root, and the
  // parent it would land in is another directory entirely.
  await assert.rejects(
    () => run(tools, 'fs.write', { path: 'elsewhere/planted.txt', content: 'x' }, session),
    /outside every root/,
  );
  // And writing *to* the link, which would follow it to the target.
  await assert.rejects(
    () => run(tools, 'fs.write', { path: 'creds.json', content: 'overwritten' }, session),
    /outside every root/,
  );
  // A lexical escape is refused too, though it is the easy half.
  await assert.rejects(
    () => run(tools, 'fs.read', { path: '../outside/credentials.json' }, session),
    /outside every root|No such file/,
  );

  // The file is still what it was.
  const written = await run(
    tools,
    'fs.read',
    { path: path.join(root, 'creds.json') },
    session,
  ).catch((error: Error) => error.message);
  assert.match(String(written), /outside every root/);
});

test('a write lands inside the root, creating its parents there', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-write-'));
  const tools = await registryFor({ roots: [root] });
  const session = sessionFor('ava');

  const written = await run(tools, 'fs.write', { path: 'reports/june.md', content: 'done' }, session) as JsonObject;
  assert.equal(written.path, path.join('reports', 'june.md'));
  const read = await run(tools, 'fs.read', { path: 'reports/june.md' }, session) as JsonObject;
  assert.equal(read.content, 'done');

  const appended = await run(tools, 'fs.write', { path: 'reports/june.md', content: '!', append: true }, session) as JsonObject;
  assert.equal(appended.appended, true);
  assert.equal(((await run(tools, 'fs.read', { path: 'reports/june.md' }, session)) as JsonObject).content, 'done!');
});

test('a long file is truncated with the marker, and a binary one is not returned at all', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-big-'));
  await writeFile(path.join(root, 'long.txt'), 'a'.repeat(5_000));
  await writeFile(path.join(root, 'image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));

  const tools = await registryFor({ roots: [root], maxBytes: 100 });
  const session = sessionFor('ava');

  const long = await run(tools, 'fs.read', { path: 'long.txt' }, session) as JsonObject;
  assert.equal(long.truncated, true);
  assert.equal(String(long.content).length, 100);
  assert.equal(long.size, 5_000);

  const binary = await run(tools, 'fs.read', { path: 'image.png' }, session) as JsonObject;
  assert.equal(binary.binary, true);
  assert.equal(binary.content, undefined);
});

test('a call may narrow the read and match caps, never raise them', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-cap-'));
  await writeFile(path.join(root, 'long.txt'), 'needle\n'.repeat(1_000));
  // Nothing in it to escape, so a page's weight is its length.
  await writeFile(path.join(root, 'flat.txt'), 'n'.repeat(1_000));

  const tools = await registryFor({ roots: [root], maxBytes: 100, maxMatches: 5 });
  const session = sessionFor('ava');

  const lifted = await run(tools, 'fs.read', { path: 'flat.txt', maxBytes: 1_000_000 }, session) as JsonObject;
  assert.equal(String(lifted.content).length, 100, 'a bigger maxBytes does not lift the cap');
  assert.equal(lifted.truncated, true);
  const narrowed = await run(tools, 'fs.read', { path: 'flat.txt', maxBytes: 10 }, session) as JsonObject;
  assert.equal(String(narrowed.content).length, 10, 'a smaller one narrows it');

  const matches = await run(tools, 'fs.search', { query: 'needle', maxMatches: 500 }, session) as JsonObject;
  assert.equal((matches.matches as unknown[]).length, 5);
  assert.equal(matches.truncated, true);
});

test('a limit is a whole count, so a fraction under one counts as not set rather than asking for an empty page', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-fraction-'));
  await writeFile(path.join(root, 'flat.txt'), 'n'.repeat(1_000));
  await writeFile(path.join(root, 'needles.txt'), 'needle\n'.repeat(10));
  await mkdir(path.join(root, 'many'));
  for (const name of ['a', 'b', 'c', 'd', 'e']) {
    await writeFile(path.join(root, 'many', name), name);
  }
  const session = sessionFor('ava');

  // An agent that reads on from nextOffset has to get somewhere: a page
  // with nothing in it that points back at its own start never ends.
  const tools = await registryFor({ roots: [root], maxBytes: 100 });
  for (const maxBytes of [0.5, 0.999, 1e-9]) {
    const page = await run(tools, 'fs.read', { path: 'flat.txt', maxBytes }, session) as JsonObject;
    assert.equal(String(page.content).length, 100, `maxBytes ${maxBytes} reads like no maxBytes`);
    assert.equal(page.nextOffset, 100);
  }
  const later = await run(tools, 'fs.read', { path: 'flat.txt', maxBytes: 0.5, offset: 400 }, session) as JsonObject;
  assert.equal(later.nextOffset, 500, 'a page from past the start moves on too');
  const rounded = await run(tools, 'fs.read', { path: 'flat.txt', maxBytes: 10.9 }, session) as JsonObject;
  assert.equal(String(rounded.content).length, 10, 'a fraction above one is rounded down, never up');

  const searched = await run(tools, 'fs.search', { query: 'needle', path: 'needles.txt', maxMatches: 2.5 }, session) as JsonObject;
  assert.equal((searched.matches as unknown[]).length, 2, 'maxMatches 2.5 returns no more than 2');
  const unlimited = await run(tools, 'fs.search', { query: 'needle', path: 'needles.txt', maxMatches: 0.5 }, session) as JsonObject;
  assert.equal((unlimited.matches as unknown[]).length, 10, 'maxMatches 0.5 searches like no maxMatches');

  // The operator's own settings go through the same reading: a fraction
  // under one there would empty every listing and every page.
  const fractional = await registryFor({ roots: [root], maxBytes: 0.5, maxEntries: 0.5, maxMatches: 0.5 });
  const listed = await run(fractional, 'fs.list', { path: 'many' }, session) as JsonObject;
  assert.equal((listed.entries as unknown[]).length, 5);
  assert.equal(listed.truncated, false);
  const whole = await run(fractional, 'fs.read', { path: 'flat.txt' }, session) as JsonObject;
  assert.equal(String(whole.content).length, 1_000);
  assert.equal(whole.nextOffset, undefined);
  const found = await run(fractional, 'fs.search', { query: 'needle', path: 'needles.txt' }, session) as JsonObject;
  assert.equal((found.matches as unknown[]).length, 10);

  const fewer = await registryFor({ roots: [root], maxEntries: 2.5 });
  const two = await run(fewer, 'fs.list', { path: 'many' }, session) as JsonObject;
  assert.equal((two.entries as unknown[]).length, 2);
  assert.equal(two.truncated, true);
});

test('a directory past the entry cap pages on from nextOffset, each entry once', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-list-pages-'));
  await mkdir(path.join(root, 'big'));
  // Named the way saved attachments are, stamp first: the newest sort last,
  // so they are the ones a capped listing used to leave out for good.
  const names = Array.from({ length: 7 }, (_, index) => `2026-12-1${index}-file.txt`);
  for (const name of names) await writeFile(path.join(root, 'big', name), 'x');
  const tools = await registryFor({ roots: [root], maxEntries: 3 });
  const session = sessionFor('ava');

  const seen: string[] = [];
  const starts: number[] = [];
  let offset: number | undefined = 0;
  while (offset !== undefined) {
    starts.push(offset);
    const page = await run(tools, 'fs.list', { path: 'big', ...(offset > 0 ? { offset } : {}) }, session) as JsonObject;
    seen.push(...(page.entries as Array<{ name: string }>).map((entry) => entry.name));
    assert.equal(page.offset, offset > 0 ? offset : undefined, 'a page past the start says where it started');
    assert.equal(page.truncated, page.nextOffset !== undefined, 'truncated means more follow');
    offset = page.nextOffset as number | undefined;
    assert.ok(starts.length <= 3, 'three pages of three reach all seven');
  }
  assert.deepEqual(starts, [0, 3, 6]);
  assert.deepEqual(seen.sort(), [...names].sort(), 'every entry once, the newest included');

  const past = await run(tools, 'fs.list', { path: 'big', offset: 50 }, session) as JsonObject;
  assert.deepEqual(past.entries, [], 'an offset past the end lists nothing');
  assert.equal(past.truncated, false);
  assert.equal(past.nextOffset, undefined);

  const fractional = await run(tools, 'fs.list', { path: 'big', offset: 3.9 }, session) as JsonObject;
  assert.equal(fractional.offset, 3, 'a fraction is rounded down');
  const negative = await run(tools, 'fs.list', { path: 'big', offset: -2 }, session) as JsonObject;
  assert.equal(negative.offset, undefined, 'a negative offset reads from the start');
  assert.equal(negative.nextOffset, 3);
});

test('an agent allowed only reads cannot write, whatever the tool would have done', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-allow-'));
  await writeFile(path.join(root, 'notes.md'), 'read me');
  const tools = await registryFor({ roots: [root] });

  let turn = 0;
  const provider: ModelProvider = {
    name: 'scripted',
    async generate() {
      turn += 1;
      if (turn === 1) {
        return { parts: [{ type: 'tool-call', call: { id: 'c1', toolName: 'fs.read', input: { path: 'notes.md' } } }] };
      }
      if (turn === 2) {
        return {
          parts: [{
            type: 'tool-call',
            call: { id: 'c2', toolName: 'fs.write', input: { path: 'notes.md', content: 'no' } },
          }],
        };
      }
      return { parts: [{ type: 'text', text: 'done' }] };
    },
  };

  const runner = new AgentRunner({ provider, tools, store: new InMemorySessionStore() });
  await runner.initialize();
  const session = await runner.run({
    sessionId: 'fs-allowlist',
    agent: { id: 'reader', name: 'Reader', tools: ['fs.read', 'fs.search'] },
    userMessage: 'what is in notes.md?',
  });

  const results = session.messages.filter((message) => message.role === 'tool');
  assert.equal(results[0]?.toolResult?.ok, true);
  assert.equal(results[1]?.toolResult?.ok, false);
  assert.match(results[1]?.toolResult?.error ?? '', /not permitted for agent reader: fs\.write/);
  // The file is unchanged, because the gate is before execution.
  const still = await run(tools, 'fs.read', { path: 'notes.md' }, sessionFor('reader')) as JsonObject;
  assert.equal(still.content, 'read me');
});

test('every tool this plugin registers is one its manifest declares', async () => {
  const manifest = (await import('../package.json', { with: { type: 'json' } })).default as {
    stratus: { contributes: { tools: Array<{ name: string; risk: string }> } };
  };
  const tools = await registryFor({ roots: [] });
  const declared = new Map(manifest.stratus.contributes.tools.map((entry) => [entry.name, entry.risk]));

  for (const tool of tools.list()) {
    assert.equal(declared.has(tool.name), true, `${tool.name} is registered but undeclared`);
    assert.equal(declared.get(tool.name), tool.risk, `${tool.name} risk disagrees with the manifest`);
  }
  assert.equal(tools.list().length, declared.size);
});

test('a fifo inside a root is refused rather than opened', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-fifo-'));
  const fifo = path.join(root, 'pipe');
  // A named pipe with no writer: `open` on one blocks rather than failing,
  // so a tool that did not check would hang the turn forever.
  await new Promise<void>((resolve, reject) => {
    execFile('mkfifo', [fifo], (error) => (error ? reject(error) : resolve()));
  });

  const tools = await registryFor({ roots: [root] });
  // Given a way to lose: without the check this call never settles, and a
  // suite with no timeout would hang rather than report the regression.
  const outcome = await Promise.race([
    run(tools, 'fs.read', { path: 'pipe' }, sessionFor('ava')).then(
      () => 'read the pipe',
      (error: Error) => error.message,
    ),
    new Promise<string>((resolve) => {
      const timer = setTimeout(() => resolve('blocked'), 5_000);
      timer.unref?.();
    }),
  ]);

  assert.notEqual(outcome, 'blocked', 'fs.read blocked on a fifo instead of refusing it');
  assert.match(outcome, /is not a regular file/);
});

test('searching one file searches that file, not its neighbours', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-scope-'));
  await mkdir(path.join(root, 'notes'), { recursive: true });
  await writeFile(path.join(root, 'notes', 'today.md'), 'kettle in the cupboard\n');
  await writeFile(path.join(root, 'notes', 'private.md'), 'kettle, and a password\n');

  const tools = await registryFor({ roots: [root] });
  const session = sessionFor('ava');

  const scoped = await run(tools, 'fs.search', { query: 'kettle', path: 'notes/today.md' }, session) as JsonObject;
  assert.deepEqual(
    (scoped.matches as Array<{ path: string }>).map((match) => match.path),
    [path.join('notes', 'today.md')],
  );

  // The directory form still walks, so scoping a file is a narrowing rather
  // than a lost capability.
  const wide = await run(tools, 'fs.search', { query: 'kettle', path: 'notes' }, session) as JsonObject;
  assert.equal((wide.matches as unknown[]).length, 2);
});

test('a large file named outright is searched, and one a walk skips is named in the result', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-large-'));
  await mkdir(path.join(root, 'logs'), { recursive: true });
  // Over the walk limit, in lines the line limit leaves whole, with the
  // only needle on the last one.
  await writeFile(path.join(root, 'logs', 'big.log'), `${'x'.repeat(600_000)}\n${'y'.repeat(600_000)}\nneedle at the end\n`);
  await writeFile(path.join(root, 'logs', 'small.log'), 'nothing here\n');

  const tools = await registryFor({ roots: [root] });
  const session = sessionFor('ava');

  const named = await run(tools, 'fs.search', { query: 'needle', path: 'logs/big.log' }, session) as JsonObject;
  assert.deepEqual(
    (named.matches as Array<{ path: string; line: number }>).map((match) => [match.path, match.line]),
    [[path.join('logs', 'big.log'), 3]],
  );
  assert.equal(named.skipped, undefined);

  const walked = await run(tools, 'fs.search', { query: 'needle', path: 'logs' }, session) as JsonObject;
  assert.deepEqual(walked.matches, []);
  const skipped = walked.skipped as Array<{ path: string; bytes: number; reason: string }>;
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0]!.path, path.join('logs', 'big.log'));
  assert.match(skipped[0]!.reason, /over the 1 MB walk limit/);
});

test('a named file that is one enormous line is searched in bounded memory, and the result says where it stopped', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-line-'));
  // 3 million characters, no newline: a needle inside the first million and
  // another beyond it.
  await writeFile(path.join(root, 'minified.js'), `${'a'.repeat(500_000)}early${'b'.repeat(1_500_000)}late${'c'.repeat(1_000_000)}`);
  const tools = await registryFor({ roots: [root] });
  const session = sessionFor('ava');

  const early = await run(tools, 'fs.search', { query: 'early', path: 'minified.js' }, session) as JsonObject;
  assert.equal((early.matches as unknown[]).length, 1);
  assert.match(String((early.skipped as Array<{ reason: string }>)[0]?.reason), /longer than 1 million characters/);
  const late = await run(tools, 'fs.search', { query: 'late', path: 'minified.js' }, session) as JsonObject;
  assert.deepEqual(late.matches, [], 'past the first million characters of a line, nothing is searched');
  assert.equal(late.skippedTotal, 1);
});

test('a line of exactly the limit was searched whole, and the result does not say otherwise', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-exact-'));
  const needle = 'needle';
  await writeFile(path.join(root, 'exact.txt'), `${'a'.repeat(1_000_000 - needle.length)}${needle}\nsecond line\n`);
  await writeFile(path.join(root, 'over.txt'), `${'a'.repeat(1_000_001)}\n`);
  const tools = await registryFor({ roots: [root] });
  const session = sessionFor('ava');

  const exact = await run(tools, 'fs.search', { query: needle, path: 'exact.txt' }, session) as JsonObject;
  assert.equal((exact.matches as unknown[]).length, 1);
  assert.equal(exact.skipped, undefined, 'nothing of this line went unsearched');

  const over = await run(tools, 'fs.search', { query: needle, path: 'over.txt' }, session) as JsonObject;
  assert.equal(over.skippedTotal, 1);

  // Characters, not UTF-16 code units: 600,000 emoji are 1.2 million
  // units and 600,000 characters, and the needle after them is found.
  await writeFile(path.join(root, 'emoji.txt'), `${'😀'.repeat(600_000)}${needle}\n`);
  const astral = await run(tools, 'fs.search', { query: needle, path: 'emoji.txt' }, session) as JsonObject;
  assert.equal((astral.matches as unknown[]).length, 1, 'a line of 600,000 characters is within the limit');
  assert.equal(astral.skipped, undefined);
});

test('a named file that turns binary after its first pages is reported as binary, with nothing matched', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-latebinary-'));
  // Text for well past the first 8 KB — a needle in it — and then a NUL.
  await writeFile(
    path.join(root, 'mixed.bin'),
    Buffer.concat([Buffer.from(`needle here\n${'plain text\n'.repeat(4_000)}`), Buffer.from([0, 1, 2, 3])]),
  );
  const tools = await registryFor({ roots: [root] });
  const result = await run(tools, 'fs.search', { query: 'needle', path: 'mixed.bin' }, sessionFor('ava')) as JsonObject;
  assert.deepEqual(result.matches, [], 'a match in the text before the NUL is not a result of a text file');
  const skipped = result.skipped as Array<{ path: string; bytes: number; reason: string }>;
  assert.equal(skipped[0]?.reason, 'binary');
  assert.equal(skipped[0]?.bytes, 11 + 11 * 4_000 + 1 + 4);

  // The match cap does not end the reading either: a NUL after more
  // matches than the cap allows still makes the file binary.
  await writeFile(
    path.join(root, 'capped.bin'),
    Buffer.concat([Buffer.from('needle\n'.repeat(5)), Buffer.from('plain text\n'.repeat(10_000)), Buffer.from([0])]),
  );
  const capped = await run(tools, 'fs.search', { query: 'needle', path: 'capped.bin', maxMatches: 2 }, sessionFor('ava')) as JsonObject;
  assert.deepEqual(capped.matches, []);
  assert.equal(capped.truncated, false);
  assert.equal((capped.skipped as Array<{ reason: string }>)[0]?.reason, 'binary');
});

test('a virtual file that reports no size is still read when named', { skip: !existsSync('/proc/version') }, async () => {
  // procfs says `size: 0` for files that have content; the size that bounds
  // the stream must not be taken as proof there is nothing to read.
  const tools = await registryFor({ roots: ['/proc'] });
  const result = await run(tools, 'fs.search', { query: 'Linux', path: 'version' }, sessionFor('ava')) as JsonObject;
  assert.equal((result.matches as unknown[]).length, 1, '/proc/version names the kernel');
});

test('a virtual file that reports no size is read up to the walk limit, and the result says so', { skip: !existsSync('/proc/kallsyms') }, async (t) => {
  // procfs again, this time a file whose content runs to megabytes while
  // its size stays zero: the cap that stands in for a size stops the read.
  let bytes = 0;
  try {
    bytes = (await readFile('/proc/kallsyms')).length;
  } catch {
    bytes = 0;
  }
  if (bytes <= 1_000_000) {
    t.skip('/proc/kallsyms is not over the cap here');
    return;
  }
  const tools = await registryFor({ roots: ['/proc'] });
  const result = await run(tools, 'fs.search', { query: 'no such symbol name', path: 'kallsyms' }, sessionFor('ava')) as JsonObject;
  assert.deepEqual(result.matches, []);
  const skipped = result.skipped as Array<{ bytes: number; reason: string }>;
  assert.match(skipped[0]?.reason ?? '', /reports no size, and was searched in its first 1 MB only/);
  assert.equal(skipped[0]?.bytes, 0);
});

test('a file whose size the cap exactly matches is not reported as clipped', async () => {
  // The unsized path reads one byte past the cap to know there was more.
  // A regular file of exactly the cap is bounded by its own size, so this
  // covers the arithmetic the unsized path shares with it: read to the end
  // and report nothing skipped.
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-exactcap-'));
  const needle = 'needle';
  await writeFile(path.join(root, 'atcap.txt'), `${'a'.repeat(1_000_000 - needle.length - 1)}${needle}\n`);
  const tools = await registryFor({ roots: [root] });
  const result = await run(tools, 'fs.search', { query: needle, path: 'atcap.txt' }, sessionFor('ava')) as JsonObject;
  assert.equal((result.matches as unknown[]).length, 1);
  assert.equal(result.skipped, undefined, 'a file read to its end reports nothing skipped');
});

test('a whole-word match at a clipped line\'s edge is judged by the file, not by where the search stopped', async () => {
  // The line is cut at a million characters. A query ending exactly there
  // looks like a whole word if you only read what was kept — the file says
  // otherwise, and the code point that came next is what settles it.
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-wordedge-'));
  const needle = 'needle';
  const lead = 'a '.repeat((1_000_000 - needle.length) / 2);
  await writeFile(path.join(root, 'cut.txt'), `${lead}${needle}xtra and more past the cut\n`);
  await writeFile(path.join(root, 'whole.txt'), `${lead}${needle} and more past the cut\n`);
  const tools = await registryFor({ roots: [root] });
  const session = sessionFor('ava');

  const cut = await run(tools, 'fs.search', { query: needle, path: 'cut.txt', wholeWord: true }, session) as JsonObject;
  assert.deepEqual(cut.matches, [], 'the word runs on past the cut, so it is not a whole word');

  const whole = await run(tools, 'fs.search', { query: needle, path: 'whole.txt', wholeWord: true }, session) as JsonObject;
  assert.equal((whole.matches as unknown[]).length, 1, 'a word that really ends at the cut still matches');
});

test('the skipped list is capped, and the count says how many there were', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-skipmany-'));
  const big = 'x'.repeat(1_000_001);
  for (let i = 0; i < 60; i += 1) {
    await writeFile(path.join(root, `big-${i}.log`), big);
  }
  const tools = await registryFor({ roots: [root] });
  const walked = await run(tools, 'fs.search', { query: 'needle' }, sessionFor('ava')) as JsonObject;
  assert.equal((walked.skipped as unknown[]).length, 50);
  assert.equal(walked.skippedTotal, 60);
});

test('a search pattern is literal text, so no query can stall the process', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-redos-'));
  await writeFile(path.join(root, 'notes.md'), `a(b)c ${'a'.repeat(4_000)}\n`);
  const tools = await registryFor({ roots: [root] });
  const session = sessionFor('ava');

  // Regex metacharacters are matched as themselves rather than compiled.
  const literal = await run(tools, 'fs.search', { query: 'a(b)c' }, session) as JsonObject;
  assert.equal((literal.matches as unknown[]).length, 1);

  // The pattern that would have hung the daemon: catastrophic backtracking
  // on the long line above, on the only thread there is, with no way to
  // interrupt it. As literal text it simply matches nothing.
  const hostile = await run(tools, 'fs.search', { query: '(a+)+$' }, session) as JsonObject;
  assert.deepEqual(hostile.matches, []);

  // And the case the expressive form was mostly wanted for is still here.
  await writeFile(path.join(root, 'words.md'), 'cupboard\ncup\n');
  const words = await run(tools, 'fs.search', { query: 'cup', wholeWord: true, path: 'words.md' }, session) as JsonObject;
  assert.deepEqual((words.matches as Array<{ text: string }>).map((match) => match.text), ['cup']);
});

test('a whole-word search finds non-English words and queries that start or end in punctuation, and nothing inside a longer word', async () => {
  // Whole word means what `grep -w` means: nothing that belongs to a word
  // right before or after the match. A word is letters, marks, numbers and
  // `_` in any script, not only ASCII; and a query that starts or ends in
  // punctuation (a flag, an operator, a call) is whole when a space or the
  // line's edge sits next to it.
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-wholeword-'));
  const tools = await registryFor({ roots: [root] });
  const session = sessionFor('ava');
  const cases: Array<[line: string, query: string, whole: boolean]> = [
    ['le café noir', 'café', true],
    ['über alles', 'über', true],
    ['東京 に 行く', '東京', true],
    ['run with --verbose now', '--verbose', true],
    ['I like C++ a lot', 'C++', true],
    ['call foo() here', 'foo()', true],
    ['--verbose', '--verbose', true],
    ['Ünïcode', 'ünïcode', true],
    ['xüber', 'über', false],
    ['naïve', 'na', false],
    ['cafe\u0301', 'cafe', false],
    ['C++11', 'C++', false],
    ['x--verbose', '--verbose', false],
    ['foo_bar', 'foo', false],
  ];
  for (const [index, [line, query, whole]] of cases.entries()) {
    await writeFile(path.join(root, `case-${index}.txt`), `${line}\n`);
    const found = await run(tools, 'fs.search', { query, wholeWord: true, path: `case-${index}.txt` }, session) as JsonObject;
    assert.equal((found.matches as unknown[]).length, whole ? 1 : 0, `${JSON.stringify(query)} in ${JSON.stringify(line)}`);
  }

  // A directory search judges words the same way.
  const walked = await run(tools, 'fs.search', { query: '--verbose', wholeWord: true }, session) as JsonObject;
  assert.deepEqual((walked.matches as Array<{ text: string }>).map((match) => match.text).sort(), ['--verbose', 'run with --verbose now']);
});

test('searching a fifo is refused rather than waited on', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-search-fifo-'));
  const fifo = path.join(root, 'pipe');
  await new Promise<void>((resolve, reject) => {
    execFile('mkfifo', [fifo], (error) => (error ? reject(error) : resolve()));
  });
  await writeFile(path.join(root, 'notes.md'), 'kettle\n');

  const tools = await registryFor({ roots: [root] });
  const session = sessionFor('ava');

  // The same trap `fs.read` has, one tool over: `readFile` on a fifo with
  // no writer waits, and `fs.search` is `safe` — so it waits unattended.
  const outcome = await Promise.race([
    run(tools, 'fs.search', { query: 'kettle', path: 'pipe' }, session).then(
      () => 'searched the pipe',
      (error: Error) => error.message,
    ),
    new Promise<string>((resolve) => {
      const timer = setTimeout(() => resolve('blocked'), 5_000);
      timer.unref?.();
    }),
  ]);
  assert.notEqual(outcome, 'blocked', 'fs.search blocked on a fifo instead of refusing it');
  assert.match(outcome, /is not a regular file/);

  // Walking a directory that contains one is unaffected: a fifo is never a
  // directory entry the walk yields.
  const walked = await run(tools, 'fs.search', { query: 'kettle' }, session) as JsonObject;
  assert.equal((walked.matches as unknown[]).length, 1);
});

test('fs.read shows an image file to the model, and says so', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-'));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  // Named .txt on purpose: the format is read from the bytes, not the name.
  await writeFile(path.join(root, 'shot.txt'), png);
  const tools = await registryFor({ roots: [root], maxBytes: 1 });
  const tool = tools.get('fs.read') as Tool;
  const attached: Array<{ mediaType: string; data: string; name?: string }> = [];

  const shown = await tool.execute({ path: 'shot.txt' }, sessionFor('ava'), { attachImage: (image) => attached.push(image) }) as JsonObject;
  assert.deepEqual(shown.image, { mediaType: 'image/png', shown: true });
  // Whole, past the text cap.
  assert.deepEqual(attached, [{ mediaType: 'image/png', data: png.toString('base64'), name: 'shot.txt' }]);

  const refused = await tool.execute({ path: 'shot.txt' }, sessionFor('ava'), {
    attachImage: () => {
      throw new Error('too wide');
    },
  }) as JsonObject;
  assert.deepEqual(refused.image, { mediaType: 'image/png', shown: false, reason: 'too wide' });

  const noSink = await tool.execute({ path: 'shot.txt' }, sessionFor('ava')) as JsonObject;
  assert.equal((noSink.image as JsonObject).shown, false);
  assert.equal(noSink.binary, true);
});

test('fs.read reads a text file that happens to start with GIF8 as text', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-'));
  await writeFile(path.join(root, 'notes.md'), 'GIF8 notes: compare with webp');
  const tools = await registryFor({ roots: [root] });
  const read = await (tools.get('fs.read') as Tool).execute({ path: 'notes.md' }, sessionFor('ava'), { attachImage: () => assert.fail('not an image') }) as JsonObject;
  assert.equal(read.content, 'GIF8 notes: compare with webp');
  assert.equal(read.image, undefined);
});

test('fs.read says a video is a video, and that it cannot show one', async () => {
  // A screen recording saved to the workspace read back as a generic binary
  // file, and an agent asked about it could not tell what it was holding.
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-video-'));
  const iso = (brand: string): Buffer => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from(`ftyp${brand}`, 'latin1'), Buffer.from([0, 0, 2, 0]), Buffer.from(`${brand}isom`, 'latin1'), Buffer.alloc(64, 7)]);
  const ebml = (docType: string): Buffer => Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84]), Buffer.from(docType, 'latin1'), Buffer.alloc(64, 7)]);
  // Named so the name says nothing: the format is read from the bytes.
  await writeFile(path.join(root, 'a.bin'), iso('isom'));
  await writeFile(path.join(root, 'b.bin'), iso('qt  '));
  await writeFile(path.join(root, 'c.bin'), ebml('webm'));
  await writeFile(path.join(root, 'd.bin'), ebml('matroska'));
  // ISO media that is a photo or sound, not a video.
  await writeFile(path.join(root, 'photo.bin'), iso('heic'));
  await writeFile(path.join(root, 'song.bin'), iso('M4A '));
  // Text that names the box is still text.
  await writeFile(path.join(root, 'notes.md'), 'see ftypisom in the spec');
  const tools = await registryFor({ roots: [root] });
  const tool = tools.get('fs.read') as Tool;
  const read = (name: string) => tool.execute({ path: name }, sessionFor('ava'), { attachImage: () => assert.fail('not an image') }) as Promise<JsonObject>;
  const reason = 'fs.read shows only text and images, so it cannot show a video. Use a tool that reads video if you have one.';

  for (const [name, format] of [['a.bin', 'mp4'], ['b.bin', 'quicktime'], ['c.bin', 'webm'], ['d.bin', 'matroska']] as const) {
    const result = await read(name);
    assert.equal(result.binary, true, name);
    assert.equal(result.content, undefined, name);
    assert.deepEqual(result.video, { format, shown: false, reason }, name);
  }
  for (const name of ['photo.bin', 'song.bin']) {
    const result = await read(name);
    assert.equal(result.binary, true, name);
    assert.equal(result.video, undefined, name);
  }
  const notes = await read('notes.md');
  assert.equal(notes.content, 'see ftypisom in the spec');
  assert.equal(notes.video, undefined);
});

test('fs.read pages through a file longer than the cap with offset and nextOffset', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-page-'));
  const body = Array.from({ length: 300 }, (_, i) => `line ${String(i).padStart(3, '0')}\n`).join('');
  await writeFile(path.join(root, 'long.txt'), body);

  const tools = await registryFor({ roots: [root], maxBytes: 1_000 });
  const session = sessionFor('ava');

  let offset = 0;
  let pages = 0;
  let seen = '';
  for (;;) {
    const page = await run(tools, 'fs.read', { path: 'long.txt', ...(offset > 0 ? { offset } : {}) }, session) as JsonObject;
    seen += String(page.content);
    pages += 1;
    assert.equal(page.size, body.length);
    if (page.nextOffset === undefined) {
      assert.equal(page.truncated, false, 'the last page is not clipped');
      break;
    }
    assert.equal(page.truncated, true);
    assert.equal(page.offset ?? 0, offset);
    offset = page.nextOffset as number;
  }
  assert.equal(seen, body, 'the pages joined are the whole file, nothing lost or repeated');
  assert.equal(pages, Math.ceil(body.length / 1_000));

  const past = await run(tools, 'fs.read', { path: 'long.txt', offset: body.length + 10 }, session) as JsonObject;
  assert.equal(past.content, '');
  assert.equal(past.nextOffset, undefined);
});

test('fs.read pages never split a multi-byte character', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-utf8-'));
  const body = 'é'.repeat(500) + '漢'.repeat(300);
  await writeFile(path.join(root, 'utf8.txt'), body);

  const tools = await registryFor({ roots: [root], maxBytes: 101 });
  const session = sessionFor('ava');

  let offset = 0;
  let seen = '';
  for (;;) {
    const page = await run(tools, 'fs.read', { path: 'utf8.txt', ...(offset > 0 ? { offset } : {}) }, session) as JsonObject;
    assert.doesNotMatch(String(page.content), /�/);
    seen += String(page.content);
    if (page.nextOffset === undefined) break;
    offset = page.nextOffset as number;
  }
  assert.equal(seen, body);

  // An offset a model made up in the middle of a character starts at the next whole one.
  const mid = await run(tools, 'fs.read', { path: 'utf8.txt', offset: 1 }, session) as JsonObject;
  assert.doesNotMatch(String(mid.content), /�/);
  assert.match(String(mid.content), /^é/);
});

test('a read cap narrower than one character still pages through it whole', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-narrow-'));
  const body = 'é漢a😀';
  await writeFile(path.join(root, 'narrow.txt'), body);

  const tools = await registryFor({ roots: [root] });
  const session = sessionFor('ava');

  let offset = 0;
  let seen = '';
  for (let calls = 0; calls < 20; calls += 1) {
    const page = await run(tools, 'fs.read', { path: 'narrow.txt', maxBytes: 1, ...(offset > 0 ? { offset } : {}) }, session) as JsonObject;
    assert.doesNotMatch(String(page.content), /�/);
    seen += String(page.content);
    if (page.nextOffset === undefined) break;
    assert.ok((page.nextOffset as number) > offset, 'every page moves forward');
    offset = page.nextOffset as number;
  }
  assert.equal(seen, body);
});

/**
 * The most one tool result may be, in UTF-16 units, for the Claude Code
 * provider to hand it to the model whole: its bridge cuts anything longer,
 * because the CLI it drives saves a longer result to a file the agent
 * cannot open. The bound is provider-claude-code's, which this package
 * does not depend on, so the number is repeated here.
 */
const BRIDGE_BOUND = 48_000;

/** A page's content as the model receives it: inside a JSON string. */
const sentLength = (content: unknown): number => JSON.stringify(String(content)).length - 2;

/** A result as a provider hands it to the model, the untrusted envelope included. */
const rendered = (output: JsonObject): number => renderToolResultContent({ ok: true, output, trust: 'external' }).length;

test('a default fs.read of a long file is one page that reaches the model whole, with nextOffset', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-default-page-'));
  // Source code: tabs, quotes, backslashes and line breaks, each sent as a
  // two-character escape.
  const line = '\tconst label = "fs.read" + \'\\n\'; // a "quoted" path: C:\\\\tmp\n';
  const body = line.repeat(Math.ceil(200_000 / line.length));
  await writeFile(path.join(root, 'source.ts'), body);

  const tools = await registryFor({ roots: [root] });
  const page = await run(tools, 'fs.read', { path: 'source.ts' }, sessionFor('ava')) as JsonObject;

  assert.equal(page.truncated, true);
  assert.equal(typeof page.nextOffset, 'number');
  assert.ok(rendered(page) <= BRIDGE_BOUND, `a default page renders to ${rendered(page)} characters`);
});

test('a default fs.read pages through escape-heavy text, every page under the bound, and the pages join back', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-escapes-'));
  // A colored log of JSON lines: an ESC is sent as the six characters
  // \u001b, a quote or a backslash as two.
  const line = '\u001b[31m{"level":"error","msg":"\\"quoted\\" \\\\ path"}\u001b[0m\r\n';
  const body = line.repeat(Math.ceil(150_000 / line.length));
  await writeFile(path.join(root, 'colored.log'), body);

  const tools = await registryFor({ roots: [root] });
  const session = sessionFor('ava');

  let offset = 0;
  let pages = 0;
  let seen = '';
  for (;;) {
    const page = await run(tools, 'fs.read', { path: 'colored.log', ...(offset > 0 ? { offset } : {}) }, session) as JsonObject;
    assert.ok(rendered(page) <= BRIDGE_BOUND, `page ${pages + 1} renders to ${rendered(page)} characters`);
    seen += String(page.content);
    pages += 1;
    if (page.nextOffset === undefined) break;
    assert.ok((page.nextOffset as number) > offset, 'every page moves forward');
    offset = page.nextOffset as number;
  }
  assert.equal(seen, body, 'the pages joined are the whole file, nothing lost or repeated');
  assert.ok(pages > 1);
});

test('fs.read weighs a character as it is sent, and a cap below one escape still moves forward', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-weight-'));
  await writeFile(path.join(root, 'quotes.txt'), '"'.repeat(1_000));
  await writeFile(path.join(root, 'plain.txt'), 'a'.repeat(1_000));

  const tools = await registryFor({ roots: [root], maxBytes: 100 });
  const session = sessionFor('ava');

  const quotes = await run(tools, 'fs.read', { path: 'quotes.txt' }, session) as JsonObject;
  assert.equal(String(quotes.content).length, 50, 'a quote is sent as two characters, so it weighs two');
  assert.equal(sentLength(quotes.content), 100);
  assert.equal(quotes.bytes, 50);
  assert.equal(quotes.nextOffset, 50);

  const plain = await run(tools, 'fs.read', { path: 'plain.txt' }, session) as JsonObject;
  assert.equal(String(plain.content).length, 100, 'text with nothing to escape pages as it did');

  await writeFile(path.join(root, 'escape.txt'), '\u001b'.repeat(1_000));
  const control = await run(tools, 'fs.read', { path: 'escape.txt' }, session) as JsonObject;
  assert.equal(String(control.content).length, 16, 'an ESC is sent as the six characters \\u001b, so it weighs six');
  assert.equal(sentLength(control.content), 96);

  const one = await run(tools, 'fs.read', { path: 'quotes.txt', maxBytes: 1 }, session) as JsonObject;
  assert.equal(one.content, '"', 'a cap below one escaped character still returns that character');
  assert.equal(one.nextOffset, 1);

  // A cut that lands inside a character outside ASCII ends before it, so
  // no page splits it and the pages still join back into the file.
  const mixed = '"é'.repeat(300);
  await writeFile(path.join(root, 'mixed.txt'), mixed);
  let offset = 0;
  let seen = '';
  for (let calls = 0; calls < 1_000; calls += 1) {
    const page = await run(tools, 'fs.read', { path: 'mixed.txt', maxBytes: 3, ...(offset > 0 ? { offset } : {}) }, session) as JsonObject;
    assert.doesNotMatch(String(page.content), /�/);
    seen += String(page.content);
    if (page.nextOffset === undefined) break;
    assert.ok((page.nextOffset as number) > offset, 'every page moves forward');
    offset = page.nextOffset as number;
  }
  assert.equal(seen, mixed);
});

test("an operator's maxBytes above the default still sets the page", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-fs-operator-cap-'));
  await writeFile(path.join(root, 'long.txt'), 'a'.repeat(200_000));

  const tools = await registryFor({ roots: [root], maxBytes: 100_000 });
  const page = await run(tools, 'fs.read', { path: 'long.txt' }, sessionFor('ava')) as JsonObject;

  assert.equal(String(page.content).length, 100_000);
  assert.equal(page.nextOffset, 100_000);
});
