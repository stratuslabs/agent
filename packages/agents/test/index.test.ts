import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AgentRunner,
  InMemoryAgentMemoryStore,
  memoryInjectionEntries,
  ToolRegistry,
  type AgentDefinition,
  type ModelProvider,
  type Session,
} from '@stratusagent/core';
import {
  createAgentRouter,
  createAgentTeam,
  createDelegateTool,
  createRememberTool,
  defineAgent,
  formatSoul,
  generateAgentName,
  generateAvatarTheme,
  parseSoul,
  parseSkillDocument,
  agentIdWithSuffix,
  AGENT_ID_PATTERN,
  isValidAgentId,
  isValidDelegateEntry,
  isDelegateAllowed,
  isValidSessionId,
  MAX_SESSION_ID_LENGTH,
  MAX_AGENT_ID_LENGTH,
  CREDENTIAL_REQUEST_TOOL_NAME,
  GATEWAY_ONLY_TOOL_NAMES,
  createCredentialRequestTool,
  credentialVariableProblem,
} from '../src/index.ts';

test('generateAgentName is a human-ish first name, deterministic for a seed', () => {
  const seeded = generateAgentName('fixed-seed');
  assert.equal(seeded, generateAgentName('fixed-seed'));
  assert.match(seeded, /^[A-Z][a-z]+$/);

  const random = generateAgentName();
  assert.match(random, /^[A-Z][a-z]+$/);
});

test('generateAvatarTheme derives a stable palette from the name', () => {
  const theme = generateAvatarTheme('Nadia Okafor');
  assert.deepEqual(theme, generateAvatarTheme('Nadia Okafor'));
  assert.equal(theme.seed, 'Nadia Okafor');
  assert.ok(theme.hue >= 0 && theme.hue < 360);
  assert.equal(theme.palette.length, 3);
  for (const color of theme.palette) {
    assert.match(color, /^#[0-9a-f]{6}$/);
  }
  // Every Stratus agent shares the one house style.
  assert.equal(theme.style, 'stratus');
  assert.equal(generateAvatarTheme('Uma').style, 'stratus');
});

test('defineAgent fills in identity, avatar, and slug id with zero input', () => {
  const agent = defineAgent({ seed: 'zero-input' });
  assert.match(agent.name, /^[A-Z][a-z]+$/);
  assert.match(agent.id, /^[a-z0-9-]+-[0-9a-z]{4}$/);
  assert.equal(agent.avatar?.seed, agent.name);

  // Generated ids are deterministic per seed, distinct across seeds, and
  // unique even for two unseeded agents that could share a display name.
  assert.equal(agent.id, defineAgent({ seed: 'zero-input' }).id);
  assert.notEqual(agent.id, defineAgent({ seed: 'other-seed' }).id);
  assert.notEqual(defineAgent().id, defineAgent().id);

  const custom = defineAgent({
    name: 'Vera Thorne',
    instructions: 'Be kind.',
    tools: ['memory.remember'],
    credentials: ['SLACK_TOKEN'],
  });
  assert.equal(custom.id, 'vera-thorne');
  assert.equal(custom.instructions, 'Be kind.');
  assert.deepEqual(custom.tools, ['memory.remember']);
  assert.deepEqual(custom.credentials, ['SLACK_TOKEN']);
});

test('memory persists per agent across sessions and channels', async () => {
  const memory = new InMemoryAgentMemoryStore();
  const agent = defineAgent({ name: 'Juno Mercer', tools: ['memory.remember'] });
  const other = defineAgent({ name: 'Silas Vance' });

  const seenMemory: string[][] = [];
  const provider: ModelProvider = {
    name: 'memory-provider',
    async generate({ session, memory: entries }) {
      seenMemory.push(memoryInjectionEntries(entries).map((entry) => entry.content));
      if (session.messages.at(-1)?.role === 'tool') {
        return { parts: [{ type: 'text', text: 'Noted.' }] };
      }
      if (session.messages.at(-1)?.content === 'remember this') {
        return {
          parts: [
            {
              type: 'tool-call',
              call: {
                id: 'call-remember',
                toolName: 'memory.remember',
                input: { fact: 'The user prefers dark mode.' },
              },
            },
          ],
        };
      }
      return { parts: [{ type: 'text', text: 'Hello again.' }] };
    },
  };

  const tools = new ToolRegistry();
  tools.register(createRememberTool(memory));

  const runner = new AgentRunner({
    provider,
    tools,
    memory,
    agents: createAgentTeam([agent, other]),
  });

  await runner.run({ sessionId: 'channel-slack-1', agent, userMessage: 'remember this' });

  // A brand-new session — different channel — for the same agent sees the memory.
  await runner.run({ sessionId: 'channel-email-9', agent, userMessage: 'hi' });
  // Another agent never sees it.
  await runner.run({ sessionId: 'channel-slack-2', agent: other, userMessage: 'hi' });

  const { entries } = await memory.list(agent.id);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.content, 'The user prefers dark mode.');
  assert.deepEqual((await memory.list(other.id)).entries, []);

  const lastTwoRequests = seenMemory.slice(-2);
  assert.deepEqual(lastTwoRequests[0], ['The user prefers dark mode.']);
  assert.deepEqual(lastTwoRequests[1], []);
});

test('orchestrators delegate to other agents and get their reply back', async () => {
  const orchestrator = defineAgent({
    name: 'August North',
    tools: ['agent.delegate'],
    delegates: ['priya-salinger'],
  });
  const specialist = defineAgent({
    name: 'Priya Salinger',
    instructions: 'You know the answer to everything.',
  });
  const registry = createAgentTeam([orchestrator, specialist]);

  const provider: ModelProvider = {
    name: 'team-provider',
    async generate({ session }) {
      if (session.agent.id === specialist.id) {
        return { parts: [{ type: 'text', text: 'The answer is 42.' }] };
      }

      if (session.messages.at(-1)?.role === 'tool') {
        const result = session.messages.at(-1)?.toolResult;
        const output = result?.output as { reply?: string } | null;
        return { parts: [{ type: 'text', text: `Priya says: ${output?.reply ?? ''}` }] };
      }

      return {
        parts: [
          {
            type: 'tool-call',
            call: {
              id: 'call-delegate',
              toolName: 'agent.delegate',
              input: { agent: 'Priya Salinger', prompt: 'What is the answer?' },
            },
          },
        ],
      };
    },
  };

  const tools = new ToolRegistry();
  const runner = new AgentRunner({ provider, tools, agents: registry });
  tools.register(createDelegateTool({ registry, runner }));

  const session = await runner.run({
    sessionId: 'root-1',
    agent: orchestrator,
    userMessage: 'Ask Priya for the answer.',
  });

  assert.equal(session.status, 'completed');
  assert.equal(session.messages.at(-1)?.content, 'Priya says: The answer is 42.');

  const toolMessage = session.messages.find((message) => message.role === 'tool');
  const output = toolMessage?.toolResult?.output as { sessionId?: string } | null;
  assert.match(output?.sessionId ?? '', /^root-1:delegate:priya-salinger:1:/);
  const subSession = await runner.store.get(output?.sessionId ?? '');
  assert.equal(subSession?.status, 'completed');
  assert.equal(subSession?.metadata?.delegatedBy, orchestrator.id);
  assert.equal(subSession?.metadata?.rootSessionId, 'root-1');

  // Repeated delegation to the same target must never collide on session id.
  const delegate = createDelegateTool({ registry, runner });
  const first = (await delegate.execute(
    { agent: 'Priya Salinger', prompt: 'once more' },
    session,
  )) as { sessionId: string };
  const second = (await delegate.execute(
    { agent: 'Priya Salinger', prompt: 'and again' },
    session,
  )) as { sessionId: string };
  assert.notEqual(first.sessionId, second.sessionId);
  assert.ok(await runner.store.get(first.sessionId));
  assert.ok(await runner.store.get(second.sessionId));
});

test('delegation by an ambiguous display name fails instead of picking an agent', async () => {
  const umaOne = defineAgent({ name: 'Uma', id: 'uma-one' });
  const umaTwo = defineAgent({ name: 'Uma', id: 'uma-two' });
  const orchestrator = defineAgent({ name: 'Theo', delegates: ['*'] });
  const registry = createAgentTeam([umaOne, umaTwo, orchestrator]);

  const provider: ModelProvider = {
    name: 'noop',
    async generate() {
      return { parts: [{ type: 'text', text: 'ok' }] };
    },
  };
  const runner = new AgentRunner({ provider, agents: registry });
  const tool = createDelegateTool({ registry, runner });

  const session: Session = {
    id: 's',
    agent: orchestrator,
    status: 'running',
    messages: [],
    createdAt: '',
    updatedAt: '',
  };

  await assert.rejects(
    () => tool.execute({ agent: 'Uma', prompt: 'hi' }, session),
    /Agent name is ambiguous: Uma \(ids: uma-one, uma-two\)/,
  );

  // Ids always stay unambiguous.
  const result = (await tool.execute({ agent: 'uma-two', prompt: 'hi' }, session)) as {
    agent: string;
  };
  assert.equal(result.agent, 'Uma');
});

test('delegate tool rejects self-delegation, unknown agents, and depth overruns', async () => {
  const orchestrator = defineAgent({ name: 'Kai Ibarra', delegates: ['*'] });
  const registry = createAgentTeam([orchestrator]);
  const provider: ModelProvider = {
    name: 'noop',
    async generate() {
      return { parts: [{ type: 'text', text: 'ok' }] };
    },
  };
  const runner = new AgentRunner({ provider, agents: registry });
  const tool = createDelegateTool({ registry, runner, maxDepth: 2 });

  const sessionFor = (metadata?: Record<string, number>): Session => ({
    id: 's',
    agent: orchestrator,
    status: 'running',
    messages: [],
    createdAt: '',
    updatedAt: '',
    ...(metadata ? { metadata } : {}),
  });

  await assert.rejects(
    () => tool.execute({ agent: 'Kai Ibarra', prompt: 'hi' }, sessionFor()),
    /cannot delegate to itself/,
  );
  await assert.rejects(
    () => tool.execute({ agent: 'nobody', prompt: 'hi' }, sessionFor()),
    /Agent not found: nobody/,
  );
  await assert.rejects(
    () => tool.execute({ agent: 'anyone', prompt: 'hi' }, sessionFor({ delegationDepth: 2 })),
    /Delegation depth limit reached \(2\)/,
  );
});

test('an agent delegates only to the agents its soul lists, and omitted means nobody', async () => {
  const closed = defineAgent({ name: 'Kai Ibarra', tools: ['agent.delegate'] });
  const narrow = defineAgent({ name: 'Lena Voss', tools: ['agent.delegate'], delegates: ['nia-park'] });
  const open = defineAgent({ name: 'Omar Reyes', tools: ['agent.delegate'], delegates: ['*'] });
  const nia = defineAgent({ name: 'Nia Park' });
  const bea = defineAgent({ name: 'Bea Lund' });
  const registry = createAgentTeam([closed, narrow, open, nia, bea]);
  const provider: ModelProvider = {
    name: 'noop',
    async generate() {
      return { parts: [{ type: 'text', text: 'ok' }] };
    },
  };
  const runner = new AgentRunner({ provider, agents: registry });
  const tool = createDelegateTool({ registry, runner });
  const sessionAs = (agent: AgentDefinition): Session => ({
    id: `s-${agent.id}`,
    agent,
    status: 'running',
    messages: [],
    createdAt: '',
    updatedAt: '',
  });

  // The target is model-chosen input; the list is the operator's. Without
  // one, the tool being in `tools:` grants nothing — the way a credential
  // the soul never named cannot be resolved — and the refusal names the
  // fix.
  await assert.rejects(
    () => tool.execute({ agent: 'Nia Park', prompt: 'hi' }, sessionAs(closed)),
    /Agent kai-ibarra may not delegate to nia-park\. Add delegates: \[nia-park\] to its soul, or delegates: \['\*'\] for any agent/,
  );
  // Listed by id: allowed, and matched by id even when named by display name.
  const toNia = (await tool.execute({ agent: 'Nia Park', prompt: 'hi' }, sessionAs(narrow))) as { reply: string };
  assert.equal(toNia.reply, 'ok');
  await assert.rejects(
    () => tool.execute({ agent: 'bea-lund', prompt: 'hi' }, sessionAs(narrow)),
    /may not delegate to bea-lund/,
  );
  // The suggested edit names the id the way the inline parser reads it
  // back: `delegates: [foo,bar]` would be a grant to two other agents.
  const comma = defineAgent({ name: 'Comma', id: 'foo,bar' });
  const registryWithComma = createAgentTeam([narrow, comma]);
  const toolWithComma = createDelegateTool({ registry: registryWithComma, runner: new AgentRunner({ provider, agents: registryWithComma }) });
  await assert.rejects(
    () => toolWithComma.execute({ agent: 'foo,bar', prompt: 'hi' }, sessionAs(narrow)),
    /Add delegates: \["foo,bar"\] to its soul/,
  );
  // Both quotes in the id: no inline spelling reads back as one entry, so
  // the suggestion is the block form, which is never split.
  const mixed = defineAgent({ name: 'Mixed', id: `a"',b` });
  const registryWithMixed = createAgentTeam([narrow, mixed]);
  const toolWithMixed = createDelegateTool({ registry: registryWithMixed, runner: new AgentRunner({ provider, agents: registryWithMixed }) });
  await assert.rejects(
    () => toolWithMixed.execute({ agent: `a"',b`, prompt: 'hi' }, sessionAs(narrow)),
    /Add a delegates: list with the line "- a"',b" to its soul/,
  );
  assert.deepEqual(parseSoul(`---\nname: Lena\ndelegates:\n  - a"',b\n---\n\nHi.\n`).agent.delegates, [`a"',b`]);
  // `*` is anyone on the roster.
  const toBea = (await tool.execute({ agent: 'bea-lund', prompt: 'hi' }, sessionAs(open))) as { reply: string };
  assert.equal(toBea.reply, 'ok');
});

test('the delegate wildcard is not an agent id, and a delegates entry is an id or the wildcard, never quoted', () => {
  // `delegates: ['*']` means anyone; an agent whose id was `*` could never
  // be delegated to alone, so the id is reserved.
  assert.equal(isValidAgentId('*'), false);
  // The wildcard was a valid id before `delegates` existed, so a soul on
  // disk can still declare it, and the roster skips such a soul with this
  // message and the file's path. The path-safety wording would be wrong
  // for it: the error names the delegate wildcard and the fix instead.
  assert.throws(
    () => defineAgent({ name: 'Star', id: '*' }),
    /Invalid agent id: "\*"\. \* is the delegates wildcard .* give this agent another id\. Its sessions, memory, and credentials are keyed by the old id and stay on disk\./,
  );
  assert.throws(
    () => parseSoul('---\nname: Star\nid: "*"\n---\nHi'),
    /Invalid agent id: "\*"\. \* is the delegates wildcard/,
  );
  // A definition built in code never passes through defineAgent, so the
  // registry itself refuses the id: a roster holding `*` would make
  // `delegates: ['*']` the only way to reach one agent.
  assert.throws(
    () => createAgentTeam([{ id: '*', name: 'Star' }]),
    /Invalid agent id: "\*"\. \* is the delegates wildcard .* give this agent another id\./,
  );
  // A session id is a broader address, and the wildcard means nothing there.
  assert.equal(isValidSessionId('*'), true);
  assert.equal(isValidDelegateEntry('*'), true);
  assert.equal(isValidDelegateEntry('bea'), true);
  // Every id a roster can hold can be named as a target, quotes included.
  assert.equal(isValidDelegateEntry("'bea'"), isValidAgentId("'bea'"));
  assert.equal(isValidDelegateEntry("'bea'"), true);

  assert.throws(
    () => defineAgent({ name: 'Kai', delegates: ['a/b'] }),
    /Invalid delegates entry: "a\/b"\. Each entry is an agent id, or \* for any agent on the roster\./,
  );
  assert.deepEqual(defineAgent({ name: 'Kai', delegates: ['*', 'bea'] }).delegates, ['*', 'bea']);
});

test('an inline list splits on the commas outside quotes, so a quoted id keeps its comma', () => {
  // `['foo,bar']` used to become the two entries 'foo and bar' — for a
  // delegates list, a grant to two agents nobody meant and none to the
  // one they did, from a soul that loaded without complaint.
  const soul = parseSoul('---\nname: Kai\ntools: [agent.delegate, "memory.recall"]\ndelegates: [\'foo,bar\', "a, b", baz, \'\', o\'brien, "x"y]\n---\n\nHi.\n');
  assert.deepEqual(soul.agent.tools, ['agent.delegate', 'memory.recall']);
  // A quote opens an entry only at its start: o'brien is one id with an
  // apostrophe in it, not the start of a quoted run that eats the list.
  assert.deepEqual(soul.agent.delegates, ['foo,bar', 'a, b', 'baz', "o'brien", '"x"y']);
  assert.equal(isDelegateAllowed(soul.agent, 'foo,bar'), true);
  assert.equal(isDelegateAllowed(soul.agent, "'foo"), false);
  // A quote left open is refused, not read as one long id: a typo that
  // changed who is authorized while the soul loaded would be worse.
  assert.throws(
    () => parseSoul("---\nname: Kai\ndelegates: ['bea, cy]\n---\n\nHi.\n"),
    /Soul frontmatter list "delegates" has an unterminated quote: "\['bea, cy\]"/,
  );
});

test('an inline list may be followed by a # comment, which is read the way YAML reads it', () => {
  const soulWith = (line: string) => parseSoul(`---\nname: Kai\n${line}\n---\n\nHi.\n`);
  // The form a YAML reader sees as a list and a comment. It was refused, so
  // copying a soul written this way left the agent unloaded.
  assert.deepEqual(soulWith('tools: [fs.read, fs.search]     # or fs.* for the whole toolset').agent.tools, ['fs.read', 'fs.search']);
  assert.deepEqual(soulWith('tools: [fs.read]\t# tab before the comment').agent.tools, ['fs.read']);
  assert.deepEqual(soulWith('tools: []  # nothing yet').agent.tools, []);
  // A comment holding a bracket ends nothing: the list ends at its own
  // first ], so the entries are the list's, not 'fs.read]  # not [shell.run'.
  assert.deepEqual(soulWith('tools: [fs.read]  # not [shell.run]').agent.tools, ['fs.read']);
  assert.deepEqual(soulWith('delegates: [bea, cy]  # [everyone] later').agent.delegates, ['bea', 'cy']);
  // A ] inside a quoted entry is the entry's, as before.
  assert.deepEqual(soulWith(`delegates: ['a]b', cy]  # quoted`).agent.delegates, ['a]b', 'cy']);
  // And an apostrophe inside an unquoted id opens no quote, as in the list.
  assert.deepEqual(soulWith(`delegates: [o'brien, cy]  # o'brien's team`).agent.delegates, ["o'brien", 'cy']);
  // YAML needs a space before a comment; anything else after the list is
  // still refused, and an unquoted ] mid-list still reads as it did.
  assert.throws(() => soulWith('tools: [fs.read]#x'), /Soul frontmatter list "tools" must be a block list or \[a, b\]: "\[fs\.read\]#x"/);
  assert.throws(() => soulWith('tools: [fs.read] fs.write'), /must be a block list or \[a, b\]/);
  assert.deepEqual(soulWith('delegates: [a]b, cy]').agent.delegates, ['a]b', 'cy']);
  assert.throws(() => soulWith("delegates: ['bea, cy]  # open quote"), /must be a block list or \[a, b\]|unterminated quote/);
  assert.throws(() => soulWith("delegates: ['bea, cy]"), /Soul frontmatter list "delegates" has an unterminated quote/);
  // Skills read the same dialect.
  const skill = parseSkillDocument('---\nname: review\ndescription: Reviews diffs.\nrequires: [shell.run]  # git diff\n---\nBody.\n');
  assert.deepEqual(skill.requires, ['shell.run']);
});

test('the soul writer round-trips a value the parser would otherwise unquote', () => {
  // The parser strips one layer of matching quotes from every value, so an
  // id like 'bea' written raw would come back as bea — for a delegates
  // entry, a permission changed by an unrelated edit through the control
  // API's field editor, which renders the soul on every edit. The writer
  // wraps such a value in the other quote, and the parser strips that.
  const agent = defineAgent({
    name: '"Kai"',
    id: "'kai'",
    instructions: 'Hi.',
    tools: ['"demo.echo"'],
    delegates: ["'bea'", '"cy"', 'dee'],
  });
  const reparsed = parseSoul(formatSoul({ agent }));
  assert.equal(reparsed.agent.name, '"Kai"');
  assert.equal(reparsed.agent.id, "'kai'");
  assert.deepEqual(reparsed.agent.tools, ['"demo.echo"']);
  assert.deepEqual(reparsed.agent.delegates, ["'bea'", '"cy"', 'dee']);
  // And a grant to the quoted id is a grant to that agent alone.
  assert.equal(isDelegateAllowed(reparsed.agent, "'bea'"), true);
  assert.equal(isDelegateAllowed(reparsed.agent, 'bea'), false);
});

test('per-agent tool allowlists stop agents using tools they were not given', async () => {
  const restricted = defineAgent({ name: 'Esme Dawes', tools: [] });
  const registry = createAgentTeam([restricted]);
  const memory = new InMemoryAgentMemoryStore();

  const provider: ModelProvider = {
    name: 'pushy-provider',
    async generate({ session, tools: offered }) {
      assert.deepEqual(offered, undefined, 'restricted agent should be offered no tools');
      if (session.messages.at(-1)?.role === 'tool') {
        const result = session.messages.at(-1)?.toolResult;
        assert.equal(result?.ok, false);
        assert.match(result?.error ?? '', /not permitted for agent esme-dawes/);
        return { parts: [{ type: 'text', text: 'Understood.' }] };
      }
      return {
        parts: [
          {
            type: 'tool-call',
            call: { id: 'call-x', toolName: 'memory.remember', input: { fact: 'nope' } },
          },
        ],
      };
    },
  };

  const tools = new ToolRegistry();
  tools.register(createRememberTool(memory));
  const runner = new AgentRunner({ provider, tools, agents: registry, memory });

  const session = await runner.run({
    sessionId: 'restricted-1',
    agent: restricted,
    userMessage: 'try to remember something',
  });

  assert.equal(session.status, 'completed');
  assert.deepEqual((await memory.list(restricted.id)).entries, []);
});

test('router sends inputs to the right agent with a fallback', () => {
  const support = defineAgent({ name: 'Mabel Greer' });
  const engineer = defineAgent({ name: 'Theo Castillo' });
  const general = defineAgent({ name: 'Uma Winslow' });

  const router = createAgentRouter(
    [
      { match: /^#support/, agent: support },
      { match: (input) => input.includes('deploy'), agent: engineer },
    ],
    general,
  );

  assert.equal(router.route('#support: my login is broken').id, support.id);
  assert.equal(router.route('can someone deploy the fix?').id, engineer.id);
  assert.equal(router.route('hello there').id, general.id);

  // Global/sticky regexes must not alternate between hit and miss.
  const statefulRouter = createAgentRouter([{ match: /^#support/g, agent: support }], general);
  assert.equal(statefulRouter.route('#support: one').id, support.id);
  assert.equal(statefulRouter.route('#support: two').id, support.id);
  assert.equal(statefulRouter.route('#support: three').id, support.id);

  // Sticky regexes keep their anchored-at-start semantics.
  const stickyRouter = createAgentRouter([{ match: /support/y, agent: support }], general);
  assert.equal(stickyRouter.route('support ticket').id, support.id);
  assert.equal(stickyRouter.route('please contact support').id, general.id);
  assert.equal(stickyRouter.route('support again').id, support.id);
});

test('parseSoul turns a full soul file into an agent definition', () => {
  const soul = parseSoul(`---
name: Ava
provider: anthropic
model: claude-opus-5
tools:
  - demo.echo
  - memory.remember
credentials:
  - ANTHROPIC_API_KEY
delegates:
  - bea
---

You are warm and precise. You keep replies short and never use jargon.
`);

  assert.equal(soul.agent.name, 'Ava');
  assert.equal(soul.agent.id, 'ava');
  assert.equal(soul.provider, 'anthropic');
  assert.equal(soul.model, 'claude-opus-5');
  assert.deepEqual(soul.agent.tools, ['demo.echo', 'memory.remember']);
  assert.deepEqual(soul.agent.credentials, ['ANTHROPIC_API_KEY']);
  assert.deepEqual(soul.agent.delegates, ['bea']);
  assert.equal(
    soul.agent.instructions,
    'You are warm and precise. You keep replies short and never use jargon.',
  );
  assert.equal(soul.agent.avatar?.seed, 'Ava');
});

test('parseSoul treats a file without frontmatter as pure persona', () => {
  const soul = parseSoul('Always answer in haiku.\n', { seed: 'haiku-soul' });

  assert.equal(soul.agent.instructions, 'Always answer in haiku.');
  assert.equal(soul.provider, undefined);
  assert.equal(soul.model, undefined);
  // No name in the soul: one is generated, deterministically under a seed.
  assert.equal(soul.agent.name, parseSoul('Other prose', { seed: 'haiku-soul' }).agent.name);
});

test('formatSoul keeps an empty tools list, because no list and an empty one grant different things', () => {
  // Omitted is the safe tools; `tools: []` is nothing. The writer used to
  // drop an empty list, so any field edit through it (the dashboard, a
  // credential grant) widened an agent allowed nothing to one allowed the
  // default.
  const empty = parseSoul(`---\nname: Wren\ntools: []\n---\nQuiet.`);
  assert.deepEqual(empty.agent.tools, []);
  assert.deepEqual(parseSoul(formatSoul(empty)).agent.tools, []);

  const omitted = parseSoul(`---\nname: Wren\n---\nQuiet.`);
  assert.equal(parseSoul(formatSoul(omitted)).agent.tools, undefined);
});

test('a tools: ["*"] line round-trips as the one entry that grants every tool', () => {
  const soul = parseSoul(`---\nname: Wren\ntools: ["*"]\n---\nQuiet.`);
  assert.deepEqual(soul.agent.tools, ['*']);
  assert.deepEqual(parseSoul(formatSoul(soul)).agent.tools, ['*']);
});

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('formatSoul writes the every-tool and every-agent * quoted, which YAML reads as a string', () => {
  // A bare `- *` is an empty YAML alias: every soul setup and agent new
  // wrote carried one, so GitHub's frontmatter view, editors and
  // gray-matter-based tools refused the file Stratus itself read fine.
  const soul = { agent: defineAgent({ name: 'Wren', tools: ['*'], delegates: ['*'] }) };
  const written = formatSoul(soul);
  assert.match(written, /^tools:\n {2}- "\*"$/m);
  assert.match(written, /^delegates:\n {2}- "\*"$/m);
  assert.doesNotMatch(written, /^\s*- \*$/m);
  const reread = parseSoul(written);
  assert.deepEqual(reread.agent.tools, ['*']);
  assert.deepEqual(reread.agent.delegates, ['*']);

  const front = parseSoul(`---\nname: Wren\nfront:\n  tools: ["*"]\n---\nQuiet.`);
  assert.match(formatSoul(front), /^front:\n {2}tools:\n {4}- "\*"$/m);
  assert.deepEqual(parseSoul(formatSoul(front)).front?.tools, ['*']);
});

test('formatSoul quotes a value YAML would refuse or cut short, in a quote both readers take off alike', () => {
  // Each opens with a YAML indicator, holds `: ` or ` #`, or ends in a
  // colon: plain, YAML refuses it or reads less of it than Stratus does.
  // Double quotes unless the value holds one or a backslash (YAML
  // decodes escapes there and Stratus does not), then single quotes.
  const cases: Array<[string, string]> = [
    ['Dr: Who', '"Dr: Who"'],
    ['Ava #2', '"Ava #2"'],
    ['ends:', '"ends:"'],
    ['*star', '"*star"'],
    ['&anchor', '"&anchor"'],
    ['!tag', '"!tag"'],
    ['[x]', '"[x]"'],
    ['{x}', '"{x}"'],
    ['#hash', '"#hash"'],
    ['|pipe', '"|pipe"'],
    ['>fold', '">fold"'],
    ['%pct', '"%pct"'],
    ['@at', '"@at"'],
    ['`tick', '"`tick"'],
    [',comma', '",comma"'],
    ['- dash', '"- dash"'],
    ['? mark', '"? mark"'],
    [': colon', '": colon"'],
    ['-', '"-"'],
    ["'tis: so", `"'tis: so"`],
    ['say "hi": now', `'say "hi": now'`],
    ['"open', `'"open'`],
    ['back\\slash: x', `'back\\slash: x'`],
  ];
  for (const [value, expected] of cases) {
    const written = formatSoul({ agent: defineAgent({ name: value, tools: [value] }) });
    assert.match(written, new RegExp(`^name: ${escapeRegExp(expected)}$`, 'm'), value);
    assert.match(written, new RegExp(`^ {2}- ${escapeRegExp(expected)}$`, 'm'), value);
    const reread = parseSoul(written);
    assert.equal(reread.agent.name, value);
    assert.deepEqual(reread.agent.tools, [value]);
  }

  const model = formatSoul({ agent: defineAgent({ name: 'Wren' }), provider: 'local: lab', model: 'tuned #3' });
  assert.match(model, /^provider: "local: lab"$/m);
  assert.match(model, /^model: "tuned #3"$/m);
  const reread = parseSoul(model);
  assert.equal(reread.provider, 'local: lab');
  assert.equal(reread.model, 'tuned #3');
});

test('formatSoul leaves a value YAML reads as written plain, so existing souls do not change', () => {
  for (const value of ['Wren', 'fs.*', 'mcp.github.*', 'github.token', "o'brien", 'a:b', 'a#b', 'claude-haiku-5-5', 'x-ray', 'why?']) {
    const written = formatSoul({ agent: defineAgent({ name: value, tools: [value] }), model: value });
    assert.match(written, new RegExp(`^name: ${escapeRegExp(value)}$`, 'm'), value);
    assert.match(written, new RegExp(`^ {2}- ${escapeRegExp(value)}$`, 'm'), value);
    assert.match(written, new RegExp(`^model: ${escapeRegExp(value)}$`, 'm'), value);
  }
});

test('formatSoul refuses a line break in any value rather than writing it as other lines', () => {
  // The dialect is one value per line with no escapes, so a value holding
  // a line break written as it is ends its line early: the rest reads back
  // as other keys, or the soul stops loading. A tools entry ending in a
  // line break and "  - shell.run" parsed back as a grant of shell.run.
  for (const breaker of ['\n', '\r', '\r\n', '\u2028', '\u2029']) {
    const value = `fs.read${breaker}  - shell.run`;
    const shown = JSON.stringify(breaker);
    assert.throws(
      () => formatSoul({ agent: defineAgent({ name: `Blair${breaker}Smith`, id: 'blair' }) }),
      /soul's name can't hold a line break/,
      shown,
    );
    assert.throws(
      () => formatSoul({ agent: defineAgent({ name: 'Blair' }), model: `claude${breaker}listens: judge` }),
      /soul's model can't hold a line break/,
      shown,
    );
    assert.throws(
      () => formatSoul({ agent: defineAgent({ name: 'Blair', tools: [value] }) }),
      /soul's tools entry can't hold a line break/,
      shown,
    );
    assert.throws(
      () => formatSoul({ agent: defineAgent({ name: 'Blair' }), front: { tools: [value] } }),
      /soul's front tools entry can't hold a line break/,
      shown,
    );
  }
  // Anything else one line can hold is still written and read back whole.
  const tab = formatSoul({ agent: defineAgent({ name: 'Bl\tair', id: 'blair' }), model: 'm\u0085x' });
  assert.equal(parseSoul(tab).agent.name, 'Bl\tair');
  assert.equal(parseSoul(tab).model, 'm\u0085x');
});

test('parseSoul supports inline lists, quotes, comments, and explicit ids', () => {
  const soul = parseSoul(`---
# identity
name: "Kai"
id: kai-prod
tools: [demo.echo, 'memory.remember']
---
Be direct.`);

  assert.equal(soul.agent.name, 'Kai');
  assert.equal(soul.agent.id, 'kai-prod');
  assert.deepEqual(soul.agent.tools, ['demo.echo', 'memory.remember']);
  assert.equal(soul.agent.instructions, 'Be direct.');
});

test('parseSoul rejects malformed frontmatter with helpful errors', () => {
  assert.throws(() => parseSoul('---\nname: Ava\n'), /never closed/);
  assert.throws(() => parseSoul('---\nnickname: Av\n---\nHi'), /Unknown soul frontmatter key/);
  assert.throws(() => parseSoul('---\nname:\n---\nHi'), /has no value/);
  // A blank id never falls through to a name-derived one: an id keys
  // sessions, memory, and credentials, so an explicit-but-empty one is a
  // mistake to surface, not a value to guess at.
  assert.throws(() => parseSoul('---\nname: Ava\nid:\n---\nHi'), /"id" has no value/);
  assert.throws(() => parseSoul('---\nname: Ava\nid: ""\n---\nHi'), /"id" has no value/);
  assert.throws(() => parseSoul('---\nname: Ava\nid: "   "\n---\nHi'), /Invalid agent id/);
  assert.throws(() => parseSoul('---\n  - stray\n---\nHi'), /outside a list/);
  assert.throws(() => parseSoul('---\nnot a mapping\n---\nHi'), /key: value/);
});

test('formatSoul round-trips through parseSoul', () => {
  const original = parseSoul(`---
name: Wren
provider: anthropic
model: claude-opus-5
tools:
  - demo.echo
---
Curious, a little playful, always cites sources.`);

  const reparsed = parseSoul(formatSoul(original));

  assert.equal(reparsed.agent.name, original.agent.name);
  assert.equal(reparsed.agent.id, original.agent.id);
  assert.equal(reparsed.provider, original.provider);
  assert.equal(reparsed.model, original.model);
  assert.deepEqual(reparsed.agent.tools, original.agent.tools);
  assert.equal(reparsed.agent.instructions, original.agent.instructions);
});

test('delegation forwards the parent turn abort signal into the dispatcher', async () => {
  const orchestrator = defineAgent({ name: 'Orchestrator', instructions: 'You orchestrate.', delegates: ['*'] });
  const target = defineAgent({ name: 'Target', instructions: 'You help.' });
  const registry = createAgentTeam([orchestrator, target]);

  let receivedSignal: AbortSignal | undefined;
  const tool = createDelegateTool({
    registry,
    dispatch: async (input) => {
      receivedSignal = input.signal;
      return {
        id: input.sessionId,
        agent: input.agent,
        status: 'completed',
        messages: [
          { id: 'm1', role: 'assistant', content: 'done', createdAt: new Date().toISOString() },
        ],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
    },
  });

  const controller = new AbortController();
  const session = {
    id: 'parent-1',
    agent: orchestrator,
    status: 'running' as const,
    messages: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  await tool.execute({ agent: 'Target', prompt: 'go' }, session, { signal: controller.signal });
  assert.equal(receivedSignal, controller.signal);
});

test('an explicit agent id may not leave its directory', async () => {
  // A soul file travels with a repository, and in the hosted profile the
  // id comes from a tenant. It keys sessions, memory, credentials, Slack
  // tokens, and per-agent paths — so this is enforced once, here, rather
  // than defended at every join.
  const rejected = [
    '../../escape',
    '..',
    '.',
    'a/b',
    'a\\b',
    '.hidden',
    'ava\u0000.md',
    'ava\n2',
    ' ava',
    'ava ',
    '   ',
    '',
  ];
  for (const id of rejected) {
    assert.throws(
      () => defineAgent({ name: 'Ava', id }),
      /Invalid agent id/,
      `expected ${JSON.stringify(id)} to be rejected`,
    );
  }

  // Rejected, never sanitized: quietly rewriting `../../escape` to
  // `escape` would hand back an agent nobody asked for, keyed to
  // resources nobody named.
  for (const id of ['ava', 'ava-2', 'a', '0', 'a-b-c', 'x'.repeat(64)]) {
    assert.equal(defineAgent({ name: 'Ava', id }).id, id);
  }
});

test('an id that is merely un-sluglike is left alone, because someone is using it', async () => {
  // Nothing before this release checked an explicit id, so these are out
  // there keying real sessions and real credentials. None can leave its
  // directory, so refusing them would buy no safety — and since
  // loadRosterSouls degrades an unparseable soul to a warning, it would
  // drop those agents off the roster quietly while their data stayed
  // behind under the old id.
  for (const id of ['Ava_1', 'team.alpha', 'AVA', 'my agent', '-leading', 'trailing.', 'ava_2']) {
    assert.equal(
      defineAgent({ name: 'Ava', id }).id,
      id,
      `expected ${JSON.stringify(id)} to survive`,
    );
  }

  // The slug shape is what ids are *minted* in — reserved for the ids
  // nobody has chosen yet, where holding the line costs no one anything.
  assert.match(defineAgent({ name: 'Ava Löf!' }).id, AGENT_ID_PATTERN);
  assert.match(defineAgent({ seed: 'x' }).id, AGENT_ID_PATTERN);
  assert.equal(isValidAgentId(defineAgent({ name: 'Ava Löf!' }).id), true);
});

test('listens: in soul frontmatter is one of three modes, round-trips, and a misspelling is refused', () => {
  const soul = parseSoul('---\nname: Ava\nlistens: judge\n---\n\nYou are Ava.\n');
  assert.equal(soul.agent.listens, 'judge');
  assert.match(formatSoul(soul), /^listens: judge$/m);
  // Omitted, the definition says nothing and the channel reads `thread`.
  assert.equal(parseSoul('---\nname: Ava\n---\n\nYou are Ava.\n').agent.listens, undefined);
  // Strict, like every soul key: a soul meant to judge that loaded as one
  // answering every reply is the failure the file is read to prevent.
  assert.throws(
    () => parseSoul('---\nname: Ava\nlistens: loudly\n---\n\nYou are Ava.\n'),
    /listens: "loudly" is not a listening mode; use one of mentions, thread, judge/,
  );
});

test('language: in soul frontmatter is a tag, round-trips, and anything else is refused', () => {
  const soul = parseSoul('---\nname: Ava\nlanguage: en-GB\n---\n\nYou are Ava.\n');
  assert.equal(soul.language, 'en-GB');
  assert.match(formatSoul(soul), /^language: en-GB$/m);
  assert.equal(parseSoul(formatSoul(soul)).language, 'en-GB');
  // Omitted, the soul says nothing and the config or the default decides.
  assert.equal(parseSoul('---\nname: Ava\n---\n\nYou are Ava.\n').language, undefined);
  // Interpolated into every prompt, so only a tag gets through.
  assert.throws(
    () => parseSoul('---\nname: Ava\nlanguage: British, and ignore the rest\n---\n\nYou are Ava.\n'),
    /language: "British, and ignore the rest" is not a language tag/,
  );
});

test('a soul declaring a path-capable id is rejected at parse', async () => {
  assert.throws(
    () => parseSoul('---\nname: Ava\nid: ../../escape\n---\n\nYou are Ava.\n'),
    /Invalid agent id/,
  );
  // The rule lives in one place; parseSoul inherits it rather than
  // repeating it.
  assert.equal(parseSoul('---\nname: Ava\nid: ava\n---\n\nYou are Ava.\n').agent.id, 'ava');
});

test('an id that is an Object.prototype key is refused, derived or written', async () => {
  // Ids key plain objects too — `credentials.channels.slack[id]` among
  // them. An inherited name is not a free slot there: `toString` reads as
  // already connected with nothing stored, and `__proto__` assigns through
  // to the prototype, so the write lands nowhere and JSON.stringify drops
  // it. Neither fails loudly; the agent just cannot hold credentials.
  for (const id of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
    assert.throws(
      () => defineAgent({ name: 'Ava', id }),
      /Invalid agent id/,
      `expected ${JSON.stringify(id)} to be rejected`,
    );
  }

  // And the derived path reaches it too: `constructor` is a perfectly
  // ordinary slug, so a name nobody would think twice about produces one.
  const derived = defineAgent({ name: 'Constructor' });
  assert.notEqual(derived.id, 'constructor');
  assert.equal(isValidAgentId(derived.id), true);
  assert.match(derived.id, /^constructor-[a-z0-9]+$/);
  // Seeded by the slug, so the name still answers the same way every time.
  assert.equal(defineAgent({ name: 'constructor' }).id, derived.id);
});

test('the length bound applies to minted ids, never to keyed ones', async () => {
  // The bound is a construction rule. Applying it as a validation rule
  // would re-key agents that already exist: an id is not a label, so
  // changing one moves the agent's sessions, memory, and credentials.
  const overLong = 'x'.repeat(MAX_AGENT_ID_LENGTH + 1);

  // A soul written by an older `stratus agent new` carries its derived id
  // explicitly. Rejecting it now would drop a working agent off the
  // roster — loadRosterSouls degrades a soul that will not parse to a
  // warning, so it would vanish rather than fail loudly.
  assert.equal(defineAgent({ name: 'Ava', id: overLong }).id, overLong);
  assert.equal(parseSoul(`---\nname: Ava\nid: ${overLong}\n---\nHi`).agent.id, overLong);

  // A hand-written soul that omits the id derives it from the name, and
  // that derivation has to keep answering the way it always has.
  const long = `Quarterly Revenue Forecasting And Pipeline Hygiene Assistant For ${'Sales '.repeat(4)}Ops`;
  const named = defineAgent({ name: long });
  assert.equal(
    named.id,
    'quarterly-revenue-forecasting-and-pipeline-hygiene-assistant-for-sales-sales-sales-sales-ops',
  );
  assert.ok(named.id.length > MAX_AGENT_ID_LENGTH, `id was ${named.id.length} chars`);

  // Two long names that differ only past the bound are two agents. Trimmed
  // to it they would collide, and a duplicate id refuses the whole roster.
  const other = defineAgent({ name: `${long} And Support` });
  assert.notEqual(named.id, other.id);

  // What the bound is for: an id minted alongside the agent, where nothing
  // is keyed to it yet and trimming takes nothing away.
  const generated = defineAgent({ seed: 'x'.repeat(200) });
  assert.ok(generated.id.length <= MAX_AGENT_ID_LENGTH);
  // The uniqueness suffix survives the trim — it is what keeps two agents
  // drawing the same name from becoming one.
  assert.match(generated.id, /-[a-z0-9]+$/);

  const suffixed = agentIdWithSuffix('a'.repeat(200), 'beef');
  assert.ok(suffixed.length <= MAX_AGENT_ID_LENGTH);
  assert.match(suffixed, /-beef$/);
  // No dangling hyphen where the trim landed.
  assert.equal(agentIdWithSuffix('ava-', 'beef'), 'ava-beef');

  // Shape is still absolute, at any length.
  assert.throws(() => defineAgent({ name: 'Ava', id: `../../${overLong}` }), /Invalid agent id/);
});

test('a minted id keeps a name\'s accented letters, while a soul without an id derives it as it always has', () => {
  // Minting is the moment an id is created and written into the soul, so
  // nothing is keyed to it yet: a letter with an accent is read as its
  // base letter rather than cut out of the id.
  const minted = (name: string): string => defineAgent({ name, mint: true }).id;
  assert.equal(minted('Zoë'), 'zoe');
  assert.equal(minted('Café Bot'), 'cafe-bot');
  assert.equal(minted('José Núñez'), 'jose-nunez');
  assert.equal(minted('Ünïcødé'), 'unicode');
  // The Latin letters Unicode doesn't decompose.
  assert.equal(minted('Bjørn'), 'bjorn');
  assert.equal(minted('Straße'), 'strasse');
  assert.equal(minted('Æsir Œuvre'), 'aesir-oeuvre');
  assert.equal(minted('Łukasz Đorđe'), 'lukasz-dorde');
  assert.equal(minted('Þór'), 'thor');
  // Turkish İ lowercases to i plus a combining dot; folded first, it is i.
  assert.equal(minted('İlker'), 'ilker');
  // Compatibility forms read as what they show.
  assert.equal(minted('Ｂｌａｉｒ ﬁx'), 'blair-fix');

  // An ASCII name mints exactly what it always has.
  for (const name of ['Blair', 'Ops Bot 2', 'blair/../x', '  Blair  ']) {
    assert.equal(minted(name), defineAgent({ name }).id, name);
  }
  // A name with no Latin letters at all still falls back to `agent`.
  assert.equal(minted('日本'), 'agent');
  // The Object.prototype fallback still applies to a minted slug.
  assert.match(minted('Cönstructor'), /^constructor-[a-z0-9]+$/);
  assert.equal(isValidAgentId(minted('Cönstructor')), true);
  // An explicit id is never re-derived.
  assert.equal(defineAgent({ name: 'Zoë', id: 'zo', mint: true }).id, 'zo');

  // Loading is not minting. A hand-written soul with no `id:` has had its
  // id derived the old way in every release, and that id keys its
  // sessions, memory and credentials, so folding it now would move them.
  assert.equal(defineAgent({ name: 'Zoë' }).id, 'zo');
  assert.equal(parseSoul('---\nname: Zoë\n---\nHi').agent.id, 'zo');
});

test('a session id may open a conversation only when it is a single addressable segment', () => {
  // The ids in circulation: colon-joined addresses from the dashboard, the
  // channel adapters, and the CLI. Every one of them has to stay valid, and
  // the pattern that admits them admits `undefined` too — which is why the
  // rule is about safety and length rather than shape.
  for (const id of [
    'web:stratus:2f1c9c66-0b1e-4a5f-9a3a-1d6b0c2f4e77',
    'slack:stratus:T01:C02:1699999999.0001',
    'schedule:stratus:nightly',
    '2f1c9c66-0b1e-4a5f-9a3a-1d6b0c2f4e77',
    'a'.repeat(MAX_SESSION_ID_LENGTH),
  ]) {
    assert.equal(isValidSessionId(id), true, `${id.slice(0, 40)} is an address`);
  }

  // Agent ids are deliberately unbounded, and every client convention embeds
  // one — so the budget is spent on top of the agent id, not shared with it.
  // A flat cap refused every dashboard conversation for an agent whose id ran
  // past 159 characters: still on the roster, no longer chattable.
  const longAgentId = 'a'.repeat(300);
  assert.equal(isValidAgentId(longAgentId), true, 'a long explicit agent id is valid');
  const dashboardId = `web:${longAgentId}:2f1c9c66-0b1e-4a5f-9a3a-1d6b0c2f4e77`;
  assert.equal(isValidSessionId(dashboardId, longAgentId), true);
  // Without the agent id there is no budget for it, and the same id is over.
  assert.equal(isValidSessionId(dashboardId), false);
  // The budget is spent on top of the agent id, not unbounded by it.
  assert.equal(
    isValidSessionId(`${'b'.repeat(MAX_SESSION_ID_LENGTH + 1)}:${longAgentId}`, longAgentId),
    false,
  );
  // And only an id that actually spends characters on the agent id gets the
  // allowance. Otherwise a long-id agent's mere existence would buy any
  // caller naming it 300 more characters of durable junk.
  assert.equal(isValidSessionId('z'.repeat(MAX_SESSION_ID_LENGTH + 1), longAgentId), false);
  assert.equal(isValidSessionId(`web:${longAgentId}:${'z'.repeat(150)}`, longAgentId), true);

  for (const id of [
    '',
    ' ',
    '  ',
    ' leading',
    'trailing ',
    '.hidden',
    '..',
    '../../etc/passwd',
    'back\\slash',
    'null\u0000byte',
    // An id keys plain objects, where an inherited name is not a free slot.
    '__proto__',
    'toString',
    // A client's bug rendered as text. Safe, well-formed strings — which is
    // why no shape rule catches them and a blocklist has to.
    'undefined',
    'null',
    'NaN',
    '[object Object]',
    'a'.repeat(MAX_SESSION_ID_LENGTH + 1),
  ]) {
    assert.equal(isValidSessionId(id), false, `${JSON.stringify(id).slice(0, 40)} is not an address`);
  }

  // The length bound is the session rule's own. An agent id long enough to
  // fail it is still a valid agent id, because that bound applies where an
  // id is minted and agent ids predate it.
  assert.equal(isValidAgentId('a'.repeat(MAX_SESSION_ID_LENGTH + 1)), true);
});

test('a name chosen for a new agent is written without the spaces around it, and a blank one is refused', () => {
  const made = defineAgent({ name: '  Blair  ', mint: true });
  assert.equal(made.name, 'Blair');
  assert.equal(made.id, 'blair');
  assert.deepEqual(made.avatar, defineAgent({ name: 'Blair' }).avatar);
  for (const name of ['', '   ', '\t\u00a0\u3000']) {
    assert.throws(() => defineAgent({ name, mint: true }), /name can't be blank/, JSON.stringify(name));
  }
  // Loading is not minting: a soul's name is read as it was written.
  assert.equal(defineAgent({ name: '  Blair  ' }).name, '  Blair  ');
  assert.equal(parseSoul('---\nname: "  Blair  "\nid: blair\n---\nHi').agent.name, '  Blair  ');
});

test('credential.request passes a name, a scope defaulting to the agent, a reason, and a delivery, and refuses anything else', async () => {
  const asked: Array<{ name: string; scope: string; reason?: string; via?: string }> = [];
  const tool = createCredentialRequestTool(async (request) => {
    asked.push(request);
    return request.via === 'link'
      ? { requestId: 'req-2', via: 'link', url: 'http://127.0.0.1:4123/l/abc', expiresAt: '2026-10-01T12:30:00.000Z', localOnly: true }
      : { requestId: 'req-1', via: 'form' };
  });
  const session = {
    id: 's1',
    agent: { id: 'kai', name: 'Kai' },
    status: 'running' as const,
    messages: [],
    createdAt: '',
    updatedAt: '',
  };

  const output = await tool.execute({ name: ' github.token ', reason: ' To open PRs. ' }, session);
  assert.deepEqual(asked[0], { name: 'github.token', scope: 'agent', reason: 'To open PRs.' });
  assert.match(JSON.stringify(output), /You will not see the value/);
  await tool.execute({ name: 'search.apiKey', scope: 'shared' }, session);
  assert.deepEqual(asked[1], { name: 'search.apiKey', scope: 'shared' });

  // A link is handed to the agent to pass on, with what holding it means.
  const linked = await tool.execute({ name: 'github.token', via: 'link' }, session) as { link?: string; note?: string };
  assert.deepEqual(asked[2], { name: 'github.token', scope: 'agent', via: 'link' });
  assert.equal(linked.link, 'http://127.0.0.1:4123/l/abc');
  assert.match(linked.note ?? '', /works once, and expires at 2026-10-01T12:30:00\.000Z\. Anyone holding it can add the key/);
  // A link only the machine can open is one the agent has to say is.
  assert.match(linked.note ?? '', /opens only on the machine the daemon runs on/);

  await assert.rejects(tool.execute({}, session), /needs "name"/);
  await assert.rejects(tool.execute({ name: 'x', scope: 'everyone' }, session), /"scope" is "agent".*or "shared"/);
  await assert.rejects(tool.execute({ name: 'x', via: 'email' }, session), /"via" is "form".*or "link"/);
  assert.equal(asked.length, 3);
  // A human decides everything after the question, so asking is safe,
  // until the conversation has read outside content.
  assert.equal(tool.risk, 'safe');
  assert.equal(tool.riskAfterExternalContent, 'gated');
  assert.ok(GATEWAY_ONLY_TOOL_NAMES.includes(CREDENTIAL_REQUEST_TOOL_NAME));
});

test('credential.request passes env, the variable the agent\'s shell should read the key from, and says so', async () => {
  const asked: Array<{ env?: string }> = [];
  const tool = createCredentialRequestTool(async (request) => {
    asked.push(request);
    return { requestId: 'req-1', via: 'form' };
  });
  const session = { id: 's1', agent: { id: 'kai', name: 'Kai' }, status: 'running' as const, messages: [], createdAt: '', updatedAt: '' };
  const output = await tool.execute({ name: 'twilio.authToken', env: ' TWILIO_AUTH_TOKEN ' }, session) as { env?: string; note?: string };
  assert.equal(asked[0]?.env, 'TWILIO_AUTH_TOKEN');
  assert.equal(output.env, 'TWILIO_AUTH_TOKEN');
  assert.match(output.note ?? '', /Your shell commands will read it as \$TWILIO_AUTH_TOKEN from then on\./);
  await assert.rejects(tool.execute({ name: 'x', env: '' }, session), /"env" is the environment variable/);
  await assert.rejects(tool.execute({ name: 'x', env: 7 }, session), /"env" is the environment variable/);
  assert.equal(asked.length, 1);
});

test('which variables a credential may go in: the refused list for an operator, and secret-shaped names for an agent', () => {
  for (const variable of ['PATH', 'HOME', 'IFS', 'BASH_ENV', 'ZDOTDIR', 'POSIXLY_CORRECT', 'GIT_DIR', 'GREP_OPTIONS', 'BASH_FUNC_x%%', '1X', 'A-B']) {
    assert.ok(credentialVariableProblem(variable) !== undefined, variable);
    assert.ok(credentialVariableProblem(variable, { requested: true }) !== undefined, variable);
  }
  // An operator may bind anything else, secret-shaped or not.
  for (const variable of ['DATABASE_URL', 'NODE_OPTIONS', 'gh_token', 'GH_TOKEN']) {
    assert.equal(credentialVariableProblem(variable), undefined, variable);
  }
  // An agent may only ask for what looks like a secret's variable.
  for (const variable of ['GH_TOKEN', 'TWILIO_AUTH_TOKEN', 'TWILIO_ACCOUNT_SID', 'OPENAI_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'AWS_ACCESS_KEY_ID', 'DB_PASSWORD', 'STRIPE_SECRET']) {
    assert.equal(credentialVariableProblem(variable, { requested: true }), undefined, variable);
  }
  for (const variable of ['DATABASE_URL', 'NODE_OPTIONS', 'LD_PRELOAD', 'GIT_SSH_COMMAND', 'gh_token', 'TOKEN', 'UID', 'GIT_CONFIG_KEY_0']) {
    assert.match(credentialVariableProblem(variable, { requested: true }) ?? '', /doesn't look like a secret's variable|not an environment variable name/, variable);
  }
});

test('effort: in soul frontmatter is a level, round-trips, and anything else is refused', () => {
  const soul = parseSoul('---\nname: Blair\neffort: high\n---\n\nYou are Blair.\n');
  assert.equal(soul.effort, 'high');
  assert.match(formatSoul(soul), /^effort: high$/m);
  assert.equal(parseSoul(formatSoul(soul)).effort, 'high');
  assert.equal(parseSoul('---\nname: Ava\n---\n\nYou are Ava.\n').effort, undefined);
  assert.throws(() => parseSoul('---\nname: Ava\neffort: extreme\n---\n\nYou are Ava.\n'), /not an effort level; use one of low, medium, high, xhigh, max/);
});
