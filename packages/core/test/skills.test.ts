import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AgentRunner,
  DuplicateSkillIdError,
  InMemorySessionStore,
  SKILL_READ_PAGE_CHARS,
  SKILL_READ_TOOL_NAME,
  STRATUS_SKILL_ID,
  SkillRegistry,
  ToolRegistry,
  createSkillReadTool,
  matchesSkillAllowlist,
  renderSystemPrompt,
  toolAllowlistCovers,
  type ModelProvider,
  type ProviderRequest,
  type ProviderResponse,
  type Session,
  type Skill,
  type SkillDescriptor,
  type Tool,
  type ToolDescriptor,
} from '../src/index.ts';

const skill = (id: string, overrides: Partial<Skill> = {}): Skill => ({
  id,
  name: overrides.name ?? id,
  description: overrides.description ?? `Use when the task is ${id}.`,
  ...(overrides.requires ? { requires: overrides.requires } : {}),
  ...(overrides.builtin !== undefined ? { builtin: overrides.builtin } : {}),
  load: overrides.load ?? (async () => `# ${id}\n\nThe full procedure for ${id}.`),
});

const tool = (name: string): Tool => ({
  name,
  risk: 'safe',
  async execute() {
    return { ran: name };
  },
});

test('a skill glob selects its package and nothing that merely starts like it', () => {
  assert.equal(matchesSkillAllowlist('code-review', ['code-review']), true);
  assert.equal(matchesSkillAllowlist('web-research', ['code-review']), false);

  // The qualified form is what a package's skills are granted under.
  assert.equal(matchesSkillAllowlist('stratus-plugin-github:pr-review', ['stratus-plugin-github:*']), true);
  assert.equal(matchesSkillAllowlist('stratus-plugin-github:triage', ['stratus-plugin-github:*']), true);

  // The colon belongs to the prefix: a package cannot be widened into by
  // one that named itself to look like a prefix of it.
  assert.equal(matchesSkillAllowlist('stratus-plugin-github2:pr-review', ['stratus-plugin-github:*']), false);
  assert.equal(matchesSkillAllowlist('stratus-plugin-github', ['stratus-plugin-github:*']), false);

  assert.equal(matchesSkillAllowlist('anything', ['*']), true);
  assert.equal(matchesSkillAllowlist('anything', []), false);
});

test('a duplicate skill id is a load-time error, never a silent overwrite', () => {
  const registry = new SkillRegistry();
  registry.register(skill('code-review'));
  assert.throws(() => registry.register(skill('code-review')), DuplicateSkillIdError);
});

test('a bare alias yields to an operator skill and dies contested, staying reachable qualified', async () => {
  const registry = new SkillRegistry();
  // The operator's own skill owns the bare id.
  registry.register(skill('pr-review', { description: 'The operator copy.' }));
  registry.register(skill('stratus-plugin-github:pr-review', { description: 'The github copy.' }));
  registry.registerAlias('pr-review', 'stratus-plugin-github:pr-review');
  assert.equal(registry.resolve('pr-review')?.description, 'The operator copy.');
  assert.equal(registry.resolve('stratus-plugin-github:pr-review')?.description, 'The github copy.');

  // Two plugins both wanting a bare id leave it to neither — for good,
  // so which package loads first can never flip what the bare id selects.
  registry.register(skill('acme:triage'));
  registry.register(skill('other:triage'));
  registry.registerAlias('triage', 'acme:triage');
  registry.registerAlias('triage', 'other:triage');
  assert.equal(registry.resolve('triage'), undefined);
  registry.registerAlias('triage', 'acme:triage');
  assert.equal(registry.resolve('triage'), undefined);
  assert.equal(registry.resolve('acme:triage')?.id, 'acme:triage');
  assert.equal(registry.resolve('other:triage')?.id, 'other:triage');
});

test('a body read three times hits the loader once, by any of its ids', async () => {
  const registry = new SkillRegistry();
  let loads = 0;
  registry.register(skill('acme:review', {
    load: async () => {
      loads += 1;
      return 'the body';
    },
  }));
  registry.registerAlias('review', 'acme:review');

  assert.equal(await registry.read('acme:review'), 'the body');
  assert.equal(await registry.read('review'), 'the body');
  assert.equal(await registry.read('acme:review'), 'the body');
  assert.equal(loads, 1);
});

test('a failed read is not cached: the next attempt loads again', async () => {
  const registry = new SkillRegistry();
  let attempts = 0;
  registry.register(skill('flaky', {
    load: async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('disk hiccup');
      }
      return 'recovered';
    },
  }));
  await assert.rejects(() => registry.read('flaky'), /disk hiccup/);
  assert.equal(await registry.read('flaky'), 'recovered');
});

test('twenty enabled skills send twenty lines, never a body', () => {
  const descriptors: SkillDescriptor[] = [];
  const bodies: string[] = [];
  for (let index = 0; index < 20; index += 1) {
    descriptors.push({
      id: `skill-${index}`,
      name: `Skill ${index}`,
      description: `Use when the task is number ${index}.`,
    });
    bodies.push(`BODY-SENTINEL-${index} ${'procedure detail. '.repeat(200)}`);
  }

  const prompt = renderSystemPrompt({
    session: {
      agent: { id: 'ava', name: 'Ava', instructions: 'Be sharp.' },
    } as Session,
    skills: descriptors,
  });

  assert.ok(prompt);
  for (const descriptor of descriptors) {
    assert.ok(prompt.includes(descriptor.description), `missing the line for ${descriptor.id}`);
  }
  // The whole point of the step: the prompt's size tracks the sum of the
  // description lines, not the bodies. A single leaked body (~3KB each
  // here) blows through this bound and fails the assertion.
  const descriptionBudget = descriptors.reduce(
    (total, entry) => total + entry.id.length + entry.name.length + entry.description.length + 16,
    0,
  );
  // The persona line, the reply section, headers, and joins: what
  // the same agent is sent with no skills at all, plus the block's intro.
  const structuralOverhead = (renderSystemPrompt({ session: { agent: { id: 'ava', name: 'Ava', instructions: 'Be sharp.' } } as Session })?.length ?? 0) + 600;
  assert.ok(
    prompt.length <= descriptionBudget + structuralOverhead,
    `prompt is ${prompt.length} chars for a ${descriptionBudget}-char description budget — a body leaked in`,
  );
  assert.ok(!prompt.includes('BODY-SENTINEL'), 'a skill body leaked into the system prompt');
});

test('skill.read outside the soul allowlist is refused by the allowlist, not a second copy of it', async () => {
  const registry = new SkillRegistry();
  registry.register(skill('code-review'));
  registry.register(skill('deploy'));
  const reader = createSkillReadTool(registry);
  const session = {
    id: 's1',
    agent: { id: 'ava', name: 'Ava', skills: ['code-review'] },
  } as Session;

  const allowed = await reader.execute({ id: 'code-review' }, session) as { body: string };
  assert.match(allowed.body, /full procedure for code-review/);

  await assert.rejects(
    () => reader.execute({ id: 'deploy' }, session),
    /Skill not permitted for agent ava: deploy/,
  );
  // Permission answers before existence, so an agent with no grant learns
  // nothing about what is installed.
  await assert.rejects(
    () => reader.execute({ id: 'nonexistent' }, session),
    /Skill not permitted/,
  );
  await assert.rejects(
    () => reader.execute({ id: 'code-review' }, { ...session, agent: { id: 'kai', name: 'Kai' } } as Session),
    /Skill not permitted for agent kai/,
  );
});

test('a qualified grant covers a read by the bare alias — permission is about the skill', async () => {
  const registry = new SkillRegistry();
  registry.register(skill('stratus-plugin-github:pr-review'));
  registry.registerAlias('pr-review', 'stratus-plugin-github:pr-review');
  const reader = createSkillReadTool(registry);
  const session = {
    id: 's1',
    agent: { id: 'ava', name: 'Ava', skills: ['stratus-plugin-github:*'] },
  } as Session;

  const viaAlias = await reader.execute({ id: 'pr-review' }, session) as { id: string };
  assert.equal(viaAlias.id, 'stratus-plugin-github:pr-review');
});

type SkillPage = { id: string; name: string; body: string; offset?: number; nextOffset?: number; totalChars?: number };

/** What a page's body costs once it is sent: its characters as a JSON string escapes them, without the quotes. */
const sentChars = (page: SkillPage): number => JSON.stringify(page.body).length - 2;

const readAllPages = async (reader: Tool, id: string, session: Session): Promise<SkillPage[]> => {
  const pages: SkillPage[] = [];
  let offset: number | undefined;
  do {
    const page = await reader.execute(offset === undefined ? { id } : { id, offset }, session) as SkillPage;
    pages.push(page);
    offset = page.nextOffset;
    assert.ok(pages.length < 50, 'paging never ends');
  } while (offset !== undefined);
  return pages;
};

test('a long skill body comes in pages that join back into it, each under the page size as sent', async () => {
  // A hosted loop can refuse to show a long tool result (Claude Code saves
  // one over 50,000 characters to a file the agent cannot open), so a body
  // longer than one page is handed over in parts the agent reads in turn.
  const lines = Array.from({ length: 2_500 }, (_, index) => `Step ${index}: run "stratus doctor" and read C:\\logs\\${index}.txt\tthen go on.`);
  const body = `# Long\n\n${lines.join('\n')}\n`;
  assert.ok(JSON.stringify(body).length > SKILL_READ_PAGE_CHARS * 2, 'fixture is long enough for three pages');
  const registry = new SkillRegistry();
  registry.register(skill('long', { load: async () => body }));
  const reader = createSkillReadTool(registry);
  const session = { id: 's1', agent: { id: 'ava', name: 'Ava', skills: ['long'] } } as Session;

  const pages = await readAllPages(reader, 'long', session);
  assert.ok(pages.length >= 3, `${pages.length} pages`);
  assert.equal(pages.map((page) => page.body).join(''), body);
  for (const page of pages) {
    assert.ok(sentChars(page) <= SKILL_READ_PAGE_CHARS, `a page sends ${sentChars(page)} characters`);
    assert.equal(page.totalChars, body.length);
    assert.equal(page.id, 'long');
  }
  // Every page but the last ends at a line, so no instruction is split.
  for (const page of pages.slice(0, -1)) {
    assert.ok(page.body.endsWith('\n'), 'a page ends mid-line');
  }
  assert.equal(pages[0]!.offset, 0);
  assert.equal(pages.at(-1)!.nextOffset, undefined);
});

test('a skill that fits one page reads as before, with no paging fields', async () => {
  const registry = new SkillRegistry();
  registry.register(skill('short'));
  const reader = createSkillReadTool(registry);
  const session = { id: 's1', agent: { id: 'ava', name: 'Ava', skills: ['short'] } } as Session;
  assert.deepEqual(await reader.execute({ id: 'short' }, session), {
    id: 'short',
    name: 'short',
    body: '# short\n\nThe full procedure for short.',
  });
});

test('a page never splits a surrogate pair, and an offset inside one starts at the whole character', async () => {
  const body = '\u{1F600}'.repeat(SKILL_READ_PAGE_CHARS);
  const registry = new SkillRegistry();
  registry.register(skill('emoji', { load: async () => body }));
  const reader = createSkillReadTool(registry);
  const session = { id: 's1', agent: { id: 'ava', name: 'Ava', skills: ['emoji'] } } as Session;

  const pages = await readAllPages(reader, 'emoji', session);
  assert.equal(pages.map((page) => page.body).join(''), body);
  for (const page of pages) {
    assert.ok(!/^[\uDC00-\uDFFF]/.test(page.body) && !/[\uD800-\uDBFF]$/.test(page.body), 'a page holds half a pair');
    assert.ok(sentChars(page) <= SKILL_READ_PAGE_CHARS);
  }
  const odd = await reader.execute({ id: 'emoji', offset: 3 }, session) as SkillPage;
  assert.equal(odd.offset, 2);
  assert.ok(odd.body.startsWith('\u{1F600}'));
});

test('an offset past the end returns an empty last page, and a bad offset reads from the start', async () => {
  const body = 'x\n'.repeat(SKILL_READ_PAGE_CHARS);
  const registry = new SkillRegistry();
  registry.register(skill('wide', { load: async () => body }));
  const reader = createSkillReadTool(registry);
  const session = { id: 's1', agent: { id: 'ava', name: 'Ava', skills: ['wide'] } } as Session;

  const past = await reader.execute({ id: 'wide', offset: body.length + 10 }, session) as SkillPage;
  assert.deepEqual({ body: past.body, offset: past.offset, nextOffset: past.nextOffset }, { body: '', offset: body.length, nextOffset: undefined });
  for (const offset of [-5, Number.NaN, '100']) {
    const first = await reader.execute({ id: 'wide', offset } as never, session) as SkillPage;
    assert.equal(first.offset, 0);
    assert.ok(first.nextOffset !== undefined);
  }
});

// The two-gate acceptance tests. Two tests, not one, because there are two
// gates: the reader is *advertised* (descriptor filter) and the call
// *executes* (executeToolCall). Exempting only the first would pass a test
// that asserts the tool is offered while the agent is still refused when
// it uses it.

const capturingProvider = (
  script: (turn: number, request: ProviderRequest) => ProviderResponse,
): { provider: ModelProvider; requests: ProviderRequest[] } => {
  const requests: ProviderRequest[] = [];
  let turn = 0;
  return {
    requests,
    provider: {
      name: 'scripted',
      async generate(request: ProviderRequest): Promise<ProviderResponse> {
        requests.push(request);
        turn += 1;
        return script(turn, request);
      },
    },
  };
};

test('gate 1: skill.read is advertised to an agent whose tools list does not name it', async () => {
  const skills = new SkillRegistry();
  skills.register(skill('code-review'));
  const tools = new ToolRegistry();
  tools.register(tool('demo.echo'));

  const { provider, requests } = capturingProvider(() => ({ parts: [{ type: 'text', text: 'ok' }] }));
  const runner = new AgentRunner({ provider, tools, skills, store: new InMemorySessionStore() });
  await runner.initialize();

  await runner.run({
    sessionId: 'gate1',
    agent: { id: 'ava', name: 'Ava', tools: ['demo.echo'], skills: ['code-review'] },
    userMessage: 'go',
  });

  const advertised = (requests[0]?.tools ?? []).map((entry: ToolDescriptor) => entry.name);
  assert.ok(advertised.includes(SKILL_READ_TOOL_NAME), `skill.read missing from ${advertised.join(', ')}`);
  // And the enabled skills rode along as descriptors, one line each.
  assert.deepEqual(requests[0]?.skills?.map((entry) => entry.id), ['code-review']);
});

test('gate 2: skill.read executes for that same agent, and returns the body', async () => {
  const skills = new SkillRegistry();
  skills.register(skill('code-review'));
  const tools = new ToolRegistry();
  tools.register(tool('demo.echo'));

  const { provider } = capturingProvider((turn) => (turn === 1
    ? { parts: [{ type: 'tool-call', call: { id: 'c1', toolName: SKILL_READ_TOOL_NAME, input: { id: 'code-review' } } }] }
    : { parts: [{ type: 'text', text: 'done' }] }));
  const runner = new AgentRunner({ provider, tools, skills, store: new InMemorySessionStore() });
  await runner.initialize();

  const session = await runner.run({
    sessionId: 'gate2',
    agent: { id: 'ava', name: 'Ava', tools: ['demo.echo'], skills: ['code-review'] },
    userMessage: 'go',
  });

  const result = session.messages.find((message) => message.role === 'tool')?.toolResult;
  assert.equal(result?.ok, true);
  assert.match(JSON.stringify(result?.output), /full procedure for code-review/);
});

test('an agent with no skills key sees no reader, no skills, and gets refused if it calls anyway', async () => {
  const skills = new SkillRegistry();
  skills.register(skill('code-review'));
  const tools = new ToolRegistry();
  tools.register(tool('demo.echo'));

  const { provider, requests } = capturingProvider((turn) => (turn === 1
    // A model can call the reader by name without it being advertised —
    // from a remembered turn, or through a hosted provider's inner loop.
    ? { parts: [{ type: 'tool-call', call: { id: 'c1', toolName: SKILL_READ_TOOL_NAME, input: { id: 'code-review' } } }] }
    : { parts: [{ type: 'text', text: 'done' }] }));
  const runner = new AgentRunner({ provider, tools, skills, store: new InMemorySessionStore() });
  await runner.initialize();

  const session = await runner.run({
    sessionId: 'no-skills',
    // No skills: — and a tools list permissive enough to include the
    // reader if it were an ordinary tool.
    agent: { id: 'kai', name: 'Kai', tools: ['*'] },
    userMessage: 'go',
  });

  const advertised = (requests[0]?.tools ?? []).map((entry: ToolDescriptor) => entry.name);
  assert.ok(!advertised.includes(SKILL_READ_TOOL_NAME), 'an agent with no skills was shown the reader');
  assert.equal(requests[0]?.skills, undefined);

  const result = session.messages.find((message) => message.role === 'tool')?.toolResult;
  assert.equal(result?.ok, false);
  assert.match(result?.error ?? '', /Tool not permitted for agent kai: skill\.read/);
});

test('a built-in skill is listed and readable for an agent that names no skills, and nothing else is', async () => {
  const skills = new SkillRegistry();
  skills.register(skill(STRATUS_SKILL_ID, { builtin: true, load: async () => '# How Stratus works' }));
  skills.register(skill('code-review'));

  const { provider, requests } = capturingProvider((turn) => {
    if (turn === 1) return { parts: [{ type: 'tool-call', call: { id: 'c1', toolName: SKILL_READ_TOOL_NAME, input: { id: STRATUS_SKILL_ID } } }] };
    if (turn === 2) return { parts: [{ type: 'tool-call', call: { id: 'c2', toolName: SKILL_READ_TOOL_NAME, input: { id: 'code-review' } } }] };
    return { parts: [{ type: 'text', text: 'done' }] };
  });
  const runner = new AgentRunner({ provider, tools: new ToolRegistry(), skills, store: new InMemorySessionStore() });
  await runner.initialize();

  const session = await runner.run({
    sessionId: 'builtin',
    agent: { id: 'kai', name: 'Kai', tools: ['*'] },
    userMessage: 'how do I give you a GitHub token?',
  });

  assert.deepEqual(requests[0]?.skills?.map((entry) => entry.id), [STRATUS_SKILL_ID]);
  assert.ok((requests[0]?.tools ?? []).some((entry: ToolDescriptor) => entry.name === SKILL_READ_TOOL_NAME));

  const results = session.messages.filter((message) => message.role === 'tool').map((message) => message.toolResult);
  assert.equal(results[0]?.ok, true);
  assert.match(JSON.stringify(results[0]?.output), /How Stratus works/);
  // The built-in opens the reader; it does not open every other skill.
  assert.equal(results[1]?.ok, false);
});

test('only the stratus skill can be built in: the flag on any other id is refused at registration', () => {
  const skills = new SkillRegistry();
  assert.throws(
    () => skills.register(skill('code-review', { builtin: true })),
    /Skill code-review is marked builtin, which only the stratus skill may be/,
  );
  assert.equal(skills.resolve('code-review'), undefined);
  skills.register(skill(STRATUS_SKILL_ID, { builtin: true }));
  assert.equal(skills.resolve(STRATUS_SKILL_ID)?.builtin, true);
});

test('a swap never drops the built-in skill serving now, and its id outranks a bare alias the next set gave it', async () => {
  const registry = new SkillRegistry();
  const builtin = skill(STRATUS_SKILL_ID, { builtin: true, load: async () => 'How Stratus works.' });
  registry.register(builtin);
  assert.equal(await registry.read(STRATUS_SKILL_ID), 'How Stratus works.');

  // The next set could not read the built-in's file, and a plugin's bare
  // alias took the free id.
  const next = new SkillRegistry();
  next.register(skill('acme:stratus'));
  next.registerAlias(STRATUS_SKILL_ID, 'acme:stratus');
  next.register(skill('code-review'));
  registry.replaceWith(next);

  assert.equal(registry.resolve(STRATUS_SKILL_ID), builtin);
  assert.deepEqual(registry.idsFor('acme:stratus'), ['acme:stratus']);
  assert.ok(registry.has('code-review'));

  // A next set that did read it serves its own copy.
  const fresh = skill(STRATUS_SKILL_ID, { builtin: true, load: async () => 'Edited.' });
  const after = new SkillRegistry();
  after.register(fresh);
  registry.replaceWith(after);
  assert.equal(registry.resolve(STRATUS_SKILL_ID), fresh);
  assert.equal(await registry.read(STRATUS_SKILL_ID), 'Edited.');
});

test('an empty skills list is the same as none', async () => {
  const skills = new SkillRegistry();
  skills.register(skill('code-review'));
  const { provider, requests } = capturingProvider(() => ({ parts: [{ type: 'text', text: 'ok' }] }));
  const runner = new AgentRunner({ provider, tools: new ToolRegistry(), skills, store: new InMemorySessionStore() });
  await runner.initialize();

  await runner.run({
    sessionId: 'empty-skills',
    agent: { id: 'kai', name: 'Kai', skills: [] },
    userMessage: 'go',
  });

  assert.equal(requests[0]?.skills, undefined);
  assert.ok(!(requests[0]?.tools ?? []).some((entry: ToolDescriptor) => entry.name === SKILL_READ_TOOL_NAME));
});

test('the descriptor an agent is shown carries the id its allowlist granted', async () => {
  const skills = new SkillRegistry();
  skills.register(skill('stratus-plugin-github:pr-review'));
  skills.registerAlias('pr-review', 'stratus-plugin-github:pr-review');
  const { provider, requests } = capturingProvider(() => ({ parts: [{ type: 'text', text: 'ok' }] }));
  const runner = new AgentRunner({ provider, tools: new ToolRegistry(), skills, store: new InMemorySessionStore() });
  await runner.initialize();

  // Granted by the qualified glob: the prompt names the qualified id.
  await runner.run({
    sessionId: 'granted-qualified',
    agent: { id: 'ava', name: 'Ava', skills: ['stratus-plugin-github:*'] },
    userMessage: 'go',
  });
  assert.deepEqual(requests[0]?.skills?.map((entry) => entry.id), ['stratus-plugin-github:pr-review']);

  // Granted by the bare alias: the prompt names the alias.
  await runner.run({
    sessionId: 'granted-bare',
    agent: { id: 'kai', name: 'Kai', skills: ['pr-review'] },
    userMessage: 'go',
  });
  assert.deepEqual(requests[1]?.skills?.map((entry) => entry.id), ['pr-review']);
});

test('toolAllowlistCovers reads requires entries the way the warning needs', () => {
  // No allowlist is every tool.
  assert.equal(toolAllowlistCovers('browser.*', undefined), true);
  assert.equal(toolAllowlistCovers('fs.read', ['fs.*']), true);
  assert.equal(toolAllowlistCovers('fs.read', ['shell.run']), false);
  // A glob requirement is covered by the glob, by *, or by anything inside it.
  assert.equal(toolAllowlistCovers('browser.*', ['browser.*']), true);
  assert.equal(toolAllowlistCovers('browser.*', ['*']), true);
  assert.equal(toolAllowlistCovers('browser.*', ['browser.goto']), true);
  assert.equal(toolAllowlistCovers('browser.*', ['fs.*']), false);
});

test('replaceWith swaps the whole set at once, keeps the alias rules the build applied, and drops cached bodies', async () => {
  const registry = new SkillRegistry();
  let reads = 0;
  registry.register(skill('code-review', { load: async () => { reads += 1; return 'v1'; } }));
  assert.equal(await registry.read('code-review'), 'v1');
  assert.equal(await registry.read('code-review'), 'v1');
  assert.equal(reads, 1, 'the body is cached');

  // The next set is built in a fresh registry, so a reload never has to
  // re-register into a serving one (which would refuse every id already
  // loaded) — and the build applies the alias rules, not the swap.
  // The plugin's skill is the same object, re-registered: a host reloading
  // the operator directory does not reload plugins, and its cached body
  // must not be replaced by whatever the package's file says now.
  let pluginReads = 0;
  const pluginSkill = skill('acme:triage', { load: async () => { pluginReads += 1; return 'plugin v1'; } });
  registry.register(pluginSkill);
  registry.registerAlias('triage', 'acme:triage');
  assert.equal(await registry.read('acme:triage'), 'plugin v1');

  const next = new SkillRegistry();
  next.register(skill('code-review', { load: async () => { reads += 1; return 'v2'; } }));
  next.register(skill('triage', { description: 'The operator copy.' }));
  next.register(pluginSkill);
  next.registerAlias('triage', 'acme:triage');
  next.register(skill('a:shared'));
  next.register(skill('b:shared'));
  next.registerAlias('shared', 'a:shared');
  next.registerAlias('shared', 'b:shared');

  registry.replaceWith(next);

  // A replaced file is read again, never served from the old cache; the
  // plugin's unchanged object keeps its body without a second read.
  assert.equal(await registry.read('code-review'), 'v2');
  assert.equal(reads, 2);
  assert.equal(await registry.read('acme:triage'), 'plugin v1');
  assert.equal(pluginReads, 1, 'the plugin body was re-read');
  // An operator skill outranks the plugin's bare alias after the swap
  // exactly as it did at load, and the contested bare id stays dead.
  assert.equal(registry.resolve('triage')?.description, 'The operator copy.');
  assert.deepEqual(registry.idsFor('acme:triage'), ['acme:triage']);
  assert.equal(registry.resolve('shared'), undefined);
  assert.equal(registry.has('shared'), false);
  registry.registerAlias('shared', 'a:shared');
  assert.equal(registry.resolve('shared'), undefined, 'contested survives the swap');
  assert.deepEqual(registry.list().map((entry) => entry.id).sort(), ['a:shared', 'acme:triage', 'b:shared', 'code-review', 'triage']);

  // Consumed: the source no longer shares state with the live registry.
  assert.deepEqual(next.list(), []);
  next.register(skill('code-review'));
  assert.equal(registry.resolve('code-review')?.load !== undefined, true);
  assert.equal(registry.list().filter((entry) => entry.id === 'code-review').length, 1);
});
