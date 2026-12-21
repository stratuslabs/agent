import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { formatSoul } from '@stratusagent/agents';
import {
  agentsDirPath,
  applySoulPins,
  claimSoulFile,
  loadRosterSouls,
  collectAvailableModels,
  defaultModelFor,
  globalConfigPath,
  KNOWN_CLAUDE_MODELS,
  KNOWN_CODEX_MODELS,
  listAgentSummaries,
  agentMemoryFilePath,
  saveConfigFile,
  servedRuntimes,
  verifyProviderKey,
  probeProviderModel,
  type StateEnvironment,
} from '../src/index.ts';

const newHome = async (): Promise<string> => mkdtemp(path.join(os.tmpdir(), 'stratus-shared-'));

const writeSoul = async (home: string, file: string, contents: string): Promise<void> => {
  const dir = agentsDirPath({ homeDir: home });
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, file), contents);
};

const jsonResponse = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

test('listAgentSummaries carries the structured avatar palette, not a rendered line', async () => {
  const home = await newHome();
  await writeSoul(home, 'ava.md', '---\nname: Ava\nid: ava\nprovider: anthropic\nmodel: claude-opus-5\n---\n\nYou are Ava.\n');

  const summaries = await listAgentSummaries({ homeDir: home, cwd: home, processEnv: {} });
  const ava = summaries.find((entry) => entry.id === 'ava');

  assert.ok(ava, 'the roster soul should be listed');
  // The whole reason this moved out of the CLI: a web or macOS surface has to
  // draw the palette, and it cannot recover one from "stratus theme, hue 214".
  assert.equal(typeof ava.avatar?.hue, 'number');
  assert.ok(Array.isArray(ava.avatar?.palette) && ava.avatar.palette.length > 0);
  assert.deepEqual(ava.runsOn, { provider: 'anthropic', model: 'claude-opus-5' });
  assert.equal(ava.provider, 'anthropic');
  assert.equal(ava.builtIn, false);

  // Only souls are listed: no agent lives in code, so with no default soul
  // configured none is the default.
  assert.deepEqual(summaries.map((entry) => [entry.id, entry.default]), [['ava', false]]);
});

test('listAgentSummaries degrades on a soul it cannot parse instead of failing the listing', async () => {
  const home = await newHome();
  await writeSoul(home, 'ava.md', '---\nname: Ava\nid: ava\n---\n\nYou are Ava.\n');
  // A directory named like a soul file cannot be read as one.
  await mkdir(path.join(agentsDirPath({ homeDir: home }), 'broken.md'), { recursive: true });

  const warnings: string[] = [];
  const summaries = await listAgentSummaries(
    { homeDir: home, cwd: home, processEnv: {} },
    (message) => warnings.push(message),
  );

  assert.ok(summaries.some((entry) => entry.id === 'ava'), 'the readable soul still lists');
  assert.ok(warnings.some((line) => line.includes('broken.md')), 'the unreadable one is reported');
});

test('claimSoulFile creates the agents directory it writes into', async () => {
  const home = await newHome();
  // No setup has run here: ~/.stratus/agents does not exist. The control API
  // reaches this function without the CLI's mkdir in front of it, so the
  // function has to be sufficient on its own.
  const claimed = await claimSoulFile(
    { homeDir: home, cwd: home, processEnv: {} },
    { name: 'Ava', instructions: 'You are Ava.' },
    (agent) => formatSoul({ agent }),
    () => {},
  );

  assert.equal(path.dirname(claimed.soulPath), agentsDirPath({ homeDir: home }));
  assert.match(await readFile(claimed.soulPath, 'utf8'), /Ava/);
});

test('claimSoulFile blames a config it can\'t use for the unchecked id, not the configured soul', async () => {
  // The configured default soul is found through the config, so when the
  // config itself can't be used no soul was read or failed: the note names
  // the file at fault. Its reason is left to the caller's own config line.
  for (const make of [
    (configPath: string) => writeFile(configPath, JSON.stringify({ maxTurns: 0 })),
    (configPath: string) => writeFile(configPath, '{ not json'),
    (configPath: string) => mkdir(configPath),
  ]) {
    const home = await newHome();
    const env = { homeDir: home, cwd: home, processEnv: {} };
    const configPath = globalConfigPath(env);
    await mkdir(path.dirname(configPath), { recursive: true });
    await make(configPath);
    const notes: string[] = [];
    await claimSoulFile(env, { name: 'Ava', instructions: 'You are Ava.' }, (agent) => formatSoul({ agent }), (note) => notes.push(note));
    assert.deepEqual(notes, [`Note: ${configPath} can't be used, so this id was not checked against the default soul it names.`]);
  }

  // A config that reads but names a soul that is gone keeps its own note.
  const home = await newHome();
  const env = { homeDir: home, cwd: home, processEnv: {} };
  await saveConfigFile(globalConfigPath(env), { soul: path.join(home, 'missing.md') });
  const notes: string[] = [];
  await claimSoulFile(env, { name: 'Ava', instructions: 'You are Ava.' }, (agent) => formatSoul({ agent }), (note) => notes.push(note));
  assert.deepEqual(notes, ['Note: could not read the configured default soul, so this id was not checked against the ids it declares.']);
});

test('a soul claimSoulFile writes lists tools: ["*"], so a new agent starts with every tool in a line it can narrow', async () => {
  // Setup, `stratus agent new` and POST /agents all create souls here. An
  // omitted tools: list is safe tools only now, so a new agent says what
  // it has instead of inheriting it from a missing key.
  const home = await newHome();
  const claimed = await claimSoulFile(
    { homeDir: home, cwd: home, processEnv: {} },
    { name: 'Ava', instructions: 'You are Ava.' },
    (agent) => formatSoul({ agent }),
    () => {},
  );

  assert.deepEqual(claimed.agent.tools, ['*']);
  const [entry] = await loadRosterSouls({ homeDir: home });
  assert.deepEqual(entry?.soul.agent.tools, ['*']);
});

test('claimSoulFile refuses a symlinked agents/ rather than writing a soul through it', async () => {
  const home = await newHome();
  // Every agent's state lives under agents/, so the stores refuse a link
  // there; a soul written through it first was the one write that got past.
  const outside = await mkdtemp(path.join(os.tmpdir(), 'stratus-outside-'));
  await mkdir(path.join(home, '.stratus'), { recursive: true });
  await symlink(outside, agentsDirPath({ homeDir: home }));

  await assert.rejects(() => claimSoulFile(
    { homeDir: home, cwd: home, processEnv: {} },
    { name: 'Ava', instructions: 'You are Ava.' },
    (agent) => formatSoul({ agent }),
    () => {},
  ), /is a symlink/);
  assert.deepEqual(await readdir(outside), []);
});

test('claimSoulFile refuses an id the roster already declares and takes a suffix', async () => {
  const home = await newHome();
  // The declared id, not the filename: a soul at renamed.md claiming `ava`
  // must still block a new agent that would resolve to `ava`.
  await writeSoul(home, 'renamed.md', '---\nname: Ava\nid: ava\n---\n\nThe first Ava.\n');

  const claimed = await claimSoulFile(
    { homeDir: home, cwd: home, processEnv: {} },
    { name: 'Ava', instructions: 'The second Ava.' },
    (agent) => formatSoul({ agent }),
    () => {},
  );

  assert.notEqual(claimed.agent.id, 'ava');
  assert.match(claimed.agent.id, /^ava-/);
});

test('claimSoulFile refuses an id that only a filesystem would call the same', async () => {
  const home = await newHome();
  // `AVA` is a legacy id this build keeps, and `agent new Ava` mints the
  // slug `ava`. Exact-string checking called that available, wrote
  // `ava.md`, and reported a new agent — after which the roster refuses
  // every soul on every platform and the daemon will not start. The
  // command meant to help is the one that broke it.
  await writeSoul(home, 'renamed.md', '---\nname: Ava\nid: AVA\n---\n\nThe first Ava.\n');

  const claimed = await claimSoulFile(
    { homeDir: home, cwd: home, processEnv: {} },
    { name: 'Ava', instructions: 'The second Ava.' },
    (agent) => formatSoul({ agent }),
    () => {},
  );

  assert.notEqual(claimed.agent.id, 'ava');
  assert.match(claimed.agent.id, /^ava-/);
  // And the roster it just wrote into still loads, which is the property
  // the refusal exists to keep.
  const roster = await loadRosterSouls({ homeDir: home, cwd: home, processEnv: {} }, () => {});
  assert.equal(roster.length, 2);
});

test('verifyProviderKey condemns a key only on an explicit auth failure', async () => {
  const rejected = await verifyProviderKey('openai', 'sk-bad', undefined, async () =>
    new Response('nope', { status: 401 }));
  assert.equal(rejected.status, 'rejected');

  // A compatible endpoint without GET /models says nothing about the key.
  const unsupported = await verifyProviderKey('openai', 'sk-good', 'http://localhost:1234/v1', async () =>
    new Response('no such route', { status: 404 }));
  assert.equal(unsupported.status, 'unreachable');

  const ok = await verifyProviderKey('anthropic', 'sk-ant', undefined, async () => jsonResponse({ data: [] }));
  assert.equal(ok.status, 'ok');
});

test('probeProviderModel sends an OpenAI-compatible run its own shape and judges only a refusal', async () => {
  const asked: Array<{ url: string; auth: string | null; body: unknown }> = [];
  const answered = await probeProviderModel('openai', 'sk-good', 'gpt-4.1-mini', 'http://localhost:1234/v1/', (async (input: string | URL | Request, init?: RequestInit) => {
    asked.push({ url: String(input), auth: new Headers(init?.headers).get('authorization'), body: JSON.parse(String(init?.body)) });
    return jsonResponse({ choices: [{ message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }] });
  }) as typeof fetch);
  assert.equal(answered.status, 'answered');
  // No output cap: the adapter sends none on a run, and some models refuse `max_tokens`.
  assert.deepEqual(asked, [{
    url: 'http://localhost:1234/v1/chat/completions',
    auth: 'Bearer sk-good',
    body: { model: 'gpt-4.1-mini', messages: [{ role: 'user', content: 'ping' }] },
  }]);

  const unknown = await probeProviderModel('openai', 'sk-good', 'gpt-nope', undefined, async () =>
    new Response(JSON.stringify({ error: { message: `The model \`gpt-nope\` does not exist${' x'.repeat(200)}` } }), { status: 404 }));
  assert.equal(unknown.status, 'refused');
  assert.match(unknown.detail ?? '', /^HTTP 404: The model `gpt-nope` does not exist/);
  assert.ok((unknown.detail ?? '').length <= 'HTTP 404: '.length + 200, 'a long provider message is cut to one line');

  const notJson = await probeProviderModel('anthropic', 'sk-ant', 'claude-opus-5', undefined, async () => new Response('<html>bad gateway</html>', { status: 502 }));
  assert.deepEqual(notJson, { status: 'no answer', detail: 'HTTP 502' });

  const offline = await probeProviderModel('anthropic', 'sk-ant', 'claude-opus-5', undefined, async () => { throw new TypeError('fetch failed'); });
  assert.deepEqual(offline, { status: 'no answer', detail: 'fetch failed' });
});

test('the key and model checks say why fetch failed, not only that it did', async () => {
  // How fetch fails: the reason is on `cause`, a Node error with a code.
  const failing = (message: string, code: string) => async (): Promise<Response> => {
    throw new TypeError('fetch failed', { cause: Object.assign(new Error(message), { code }) });
  };
  assert.deepEqual(
    await probeProviderModel('openai', 'sk', 'llama', 'http://127.0.0.1:11434/v1', failing('connect ECONNREFUSED 127.0.0.1:11434', 'ECONNREFUSED')),
    { status: 'no answer', detail: 'fetch failed (connect ECONNREFUSED 127.0.0.1:11434)' },
  );
  assert.deepEqual(
    await verifyProviderKey('anthropic', 'sk-ant', 'https://llm.example.invalid', failing('getaddrinfo ENOTFOUND llm.example.invalid', 'ENOTFOUND')),
    { status: 'unreachable', detail: 'fetch failed (getaddrinfo ENOTFOUND llm.example.invalid)' },
  );
});

test('probeProviderModel judges a 429 that says the account has no credit, not a plain rate limit', async () => {
  const answer = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });

  // OpenAI's out-of-credit answer is a 429 with code insufficient_quota.
  const noQuota = await probeProviderModel('openai', 'sk', 'gpt-4.1-mini', undefined, answer(429, {
    error: { message: 'You exceeded your current quota, please check your plan and billing details.', type: 'insufficient_quota', code: 'insufficient_quota' },
  }));
  assert.equal(noQuota.status, 'refused');
  assert.match(noQuota.detail ?? '', /^HTTP 429: You exceeded your current quota/);

  // A 429 whose message is about credit or billing is the same, whichever provider.
  const noCredit = await probeProviderModel('anthropic', 'sk-ant', 'claude-opus-5', undefined, answer(429, {
    type: 'error', error: { type: 'rate_limit_error', message: 'Your credit balance is too low to access the Anthropic API.' },
  }));
  assert.equal(noCredit.status, 'refused');

  // An ordinary rate limit still says nothing about the model.
  const limited = await probeProviderModel('anthropic', 'sk-ant', 'claude-opus-5', undefined, answer(429, {
    type: 'error', error: { type: 'rate_limit_error', message: 'Number of request tokens has exceeded your per-minute rate limit' },
  }));
  assert.equal(limited.status, 'no answer');
  const bare = await probeProviderModel('anthropic', 'sk-ant', 'claude-opus-5', undefined, async () => new Response('', { status: 429 }));
  assert.deepEqual(bare, { status: 'no answer', detail: 'HTTP 429' });
});

test('probeProviderModel counts a 200 as answered only when it carries a completion a run would accept', async () => {
  const ok = (body: string) => async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });

  // A run refuses these, so the probe must not call them answered.
  for (const body of ['', 'not json', '{}', JSON.stringify({ choices: [] }), JSON.stringify({ choices: [{ finish_reason: 'stop' }] })]) {
    const verdict = await probeProviderModel('openai', 'sk', 'gpt-4.1-mini', 'http://localhost:1234/v1', ok(body));
    assert.equal(verdict.status, 'refused', `openai 200 body ${JSON.stringify(body)}`);
    assert.match(verdict.detail ?? '', /^HTTP 200/);
  }
  for (const body of ['', '{}', JSON.stringify({ type: 'error' })]) {
    const verdict = await probeProviderModel('anthropic', 'sk-ant', 'claude-opus-5', undefined, ok(body));
    assert.equal(verdict.status, 'refused', `anthropic 200 body ${JSON.stringify(body)}`);
  }

  const anthropic = await probeProviderModel('anthropic', 'sk-ant', 'claude-opus-5', undefined,
    ok(JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'p' }], stop_reason: 'max_tokens' })));
  assert.equal(anthropic.status, 'answered');
});

test('probeProviderModel does not take a 429 that only mentions quota for an empty account', async () => {
  const answer = (body: unknown) => async () => new Response(JSON.stringify(body), { status: 429 });
  for (const message of ['Rate limit reached: quota exceeded for requests per minute', 'Daily quota exceeded, try again tomorrow', 'Too many requests for your credits tier']) {
    const verdict = await probeProviderModel('openai', 'sk', 'gpt-4.1-mini', 'http://localhost:1234/v1', answer({ error: { message, code: 'rate_limit_exceeded' } }));
    assert.equal(verdict.status, 'no answer', message);
  }
});

test('collectAvailableModels never sends the default provider secret to a second provider', async () => {
  const asked: Array<{ url: string; auth: string }> = [];
  const env: StateEnvironment = {
    homeDir: await newHome(),
    // STRATUS_API_KEY authenticates the DEFAULT provider only. OpenAI here is
    // the default; anthropic has its own stored sign-in and must be listed
    // from that, never from the generic variable.
    processEnv: { STRATUS_API_KEY: 'default-provider-secret' },
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      asked.push({
        url: String(input),
        auth: headers.get('authorization') ?? headers.get('x-api-key') ?? '',
      });
      // Provider-appropriate bodies: the chat-model filter is an OpenAI rule
      // (Anthropic's listing has no non-chat models to strip), so a shared
      // body would prove nothing about it. Keyed off the version header
      // rather than the path — the OpenAI default endpoint is also /v1/models.
      return headers.get('anthropic-version')
        ? jsonResponse({ data: [{ id: 'claude-opus-5' }] })
        : jsonResponse({ data: [{ id: 'gpt-4.1-mini' }, { id: 'text-embedding-3-small' }] });
    }) as typeof fetch,
  };

  const models = await collectAvailableModels(
    {
      provider: 'openai',
      credentials: { anthropic: { type: 'api_key', value: 'anthropic-own-key' } },
    },
    env,
  );

  const anthropicCall = asked.find((call) => call.url.startsWith('https://api.anthropic.com'));
  assert.ok(anthropicCall, 'anthropic was listed');
  assert.equal(anthropicCall.auth, 'anthropic-own-key');
  assert.ok(
    !asked.some((call) => call.auth.includes('default-provider-secret') && call.url.includes('api.anthropic.com')),
    'the default provider secret never reaches the other provider',
  );

  // Embeddings cannot serve /chat/completions and must not be offered.
  assert.ok(models.some((model) => model.id === 'gpt-4.1-mini'));
  assert.ok(!models.some((model) => model.id === 'text-embedding-3-small'));
});

test('collectAvailableModels falls back to the known lineup for a subscription token', async () => {
  const models = await collectAvailableModels(
    {
      provider: 'anthropic',
      credentials: { anthropic: { type: 'oauth_token', value: 'sub-token' } },
    },
    {
      homeDir: await newHome(),
      processEnv: {},
      // A subscription token cannot call the models endpoint at all.
      fetch: (async () => { throw new Error('should not be called'); }) as typeof fetch,
    },
  );

  assert.deepEqual(models.map((model) => model.id), KNOWN_CLAUDE_MODELS);
  // The lineup is the only menu a subscription sign-in ever sees, so a
  // released model missing from it cannot be picked in setup at all. These
  // are the current models on Claude's models overview, plus the default.
  for (const id of ['claude-fable-5-2', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5', defaultModelFor('anthropic')]) {
    assert.ok(KNOWN_CLAUDE_MODELS.includes(id), `${id} is missing from the Claude lineup`);
  }
  assert.equal(new Set(KNOWN_CLAUDE_MODELS).size, KNOWN_CLAUDE_MODELS.length);
});

test('collectAvailableModels offers the codex harness lineup, which no endpoint lists', async () => {
  const models = await collectAvailableModels(
    {
      provider: 'codex',
      credentials: { codex: { type: 'oauth_token', value: 'codex-login' } },
    },
    {
      homeDir: await newHome(),
      processEnv: {},
      fetch: (async () => { throw new Error('should not be called'); }) as typeof fetch,
    },
  );

  assert.deepEqual(models.map((model) => `${model.provider}:${model.id}`), KNOWN_CODEX_MODELS.map((id) => `codex:${id}`));
  // The picker is the only menu a codex sign-in sees. The bundled harness
  // lists its newest model first; the default must be pickable too.
  for (const id of ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6-sol', defaultModelFor('codex')]) {
    assert.ok(KNOWN_CODEX_MODELS.includes(id), `${id} is missing from the codex lineup`);
  }
  assert.equal(new Set(KNOWN_CODEX_MODELS).size, KNOWN_CODEX_MODELS.length);
});

test('servedRuntimes resolves one runtime per pinned soul, not just the daemon default', async () => {
  const home = await newHome();
  await writeSoul(home, 'ava.md', '---\nname: Ava\nid: ava\nprovider: anthropic\nmodel: claude-opus-5\n---\n\nYou are Ava.\n');
  await saveConfigFile(globalConfigPath({ homeDir: home }), { provider: 'demo' });

  const runtimes = await servedRuntimes({
    homeDir: home,
    cwd: home,
    processEnv: { ANTHROPIC_API_KEY: 'sk-ant-test' },
  });

  // The daemon default (demo) plus Ava's own pinned anthropic runtime — the
  // agent a default-only check would miss entirely.
  assert.ok(runtimes.some((served) => served.runtime.provider === 'demo'));
  const pinned = runtimes.find((served) => served.runtime.provider === 'anthropic');
  assert.ok(pinned, 'the pinned soul resolves its own runtime');
  assert.equal(pinned.runtime.provider === 'anthropic' ? pinned.runtime.model : undefined, 'claude-opus-5');
});

test('servedRuntimes takes its pin context from the config the daemon was pinned to', async () => {
  const home = await newHome();
  const pinned = path.join(home, 'pinned.json');
  await writeFile(pinned, `${JSON.stringify({ provider: 'openai', model: 'gpt-4.1-mini' })}\n`);
  // A different config in the working directory, which discovery prefers
  // unless it is told which file the daemon is actually running.
  await writeFile(path.join(home, 'stratus.config.json'), `${JSON.stringify({ provider: 'anthropic' })}\n`);
  await writeSoul(home, 'ava.md', '---\nname: Ava\nid: ava\nprovider: openai\nmodel: gpt-4o-mini\n---\n\nYou are Ava.\n');

  const runtimes = await servedRuntimes(
    { homeDir: home, cwd: home, processEnv: { STRATUS_API_KEY: 'sk-generic' } },
    pinned,
  );

  // The discovered config decides what `applySoulPins` demotes. Read from the
  // working directory it says the daemon-wide default is anthropic, so Ava's
  // openai pin looks like a provider switch and the generic key is stripped
  // as "chosen for the other provider" — leaving Ava with no credential and
  // dropping her runtime from the list entirely. Read from the pinned file
  // the default is openai, the key is hers to use, and she resolves.
  const models = runtimes.map((served) => (served.runtime.provider === 'openai' ? served.runtime.model : undefined));
  assert.ok(models.includes('gpt-4o-mini'), `Ava's pinned runtime is missing: ${JSON.stringify(models)}`);
  assert.ok(models.includes('gpt-4.1-mini'), 'and the daemon-wide default too');
});

test('a summary reports the runtime a pinned soul dispatches on, not the environment', async () => {
  const home = await newHome();
  await writeSoul(home, 'ava.md', '---\nname: Ava\nid: ava\nprovider: anthropic\n---\n\nYou are Ava.\n');
  await writeSoul(home, 'bea.md', '---\nname: Bea\nid: bea\n---\n\nYou are Bea.\n');
  await saveConfigFile(globalConfigPath({ homeDir: home }), { provider: 'openai', model: 'gpt-4.1-mini' });

  // A daemon started with the environment naming a different provider than
  // the soul pins. Dispatch runs `applySoulPins`, which demotes the
  // daemon-wide default and its model, so Ava's turns go to anthropic — and
  // a listing that ranked the environment above the pin claimed openai.
  const summaries = await listAgentSummaries({
    homeDir: home,
    cwd: home,
    processEnv: { STRATUS_PROVIDER: 'openai', STRATUS_MODEL: 'gpt-4o' },
  });

  const ava = summaries.find((entry) => entry.id === 'ava');
  assert.ok(ava);
  assert.equal(ava.runsOn.provider, 'anthropic', `reported ${JSON.stringify(ava.runsOn)}`);
  assert.notEqual(ava.runsOn.model, 'gpt-4o', 'the demoted default model must not ride along either');

  // A soul that pins nothing does follow the environment.
  const bea = summaries.find((entry) => entry.id === 'bea');
  assert.ok(bea);
  assert.deepEqual(bea.runsOn, { provider: 'openai', model: 'gpt-4o' });
});

test('servedRuntimes applies the configured default soul\'s pins, wherever it lives', async () => {
  const home = await newHome();
  // A default soul named by the config from outside the agents directory —
  // the roster scan never sees it, so this pass is the only one that can.
  const soulPath = path.join(home, 'project.md');
  await writeFile(soulPath, '---\nname: Ava\nid: ava\nprovider: anthropic\nmodel: claude-opus-5\n---\n\nYou are Ava.\n');
  await saveConfigFile(globalConfigPath({ homeDir: home }), { provider: 'openai', soul: soulPath });

  const runtimes = await servedRuntimes({
    homeDir: home,
    cwd: home,
    // The environment names a different provider than the soul pins, and
    // holds a key only for the one the soul actually uses.
    processEnv: { STRATUS_PROVIDER: 'openai', ANTHROPIC_API_KEY: 'sk-ant-test' },
  });

  // Dispatch runs `applySoulPins`, which demotes the environment for this
  // soul; `resolveRuntimeConfig` on its own ranks the environment higher. So
  // without the pins this pass reports openai — and, with no openai key,
  // drops the agent from the served set entirely, which is what the startup
  // credential check reads.
  assert.ok(
    runtimes.some((served) => served.runtime.provider === 'anthropic'),
    `the configured default soul's runtime is missing: ${JSON.stringify(runtimes.map((served) => served.runtime.provider))}`,
  );
});

test('applySoulPins drops a default model chosen for a different provider', async () => {
  const soul = {
    agent: { id: 'ava', name: 'Ava', instructions: 'You are Ava.' },
    provider: 'anthropic',
  };

  const { selection, env } = applySoulPins(
    soul,
    { provider: 'openai', model: 'gpt-4.1-mini', baseUrl: 'http://proxy.local/v1' },
    { processEnv: { STRATUS_API_KEY: 'openai-secret' } },
    { selectionProvider: 'openai', configPresent: true },
  );

  assert.equal(selection.provider, undefined, 'the demoted default provider is gone');
  assert.equal(selection.model, undefined, "openai's model must not ride along to anthropic");
  assert.equal(selection.baseUrl, undefined, "openai's endpoint must not ride along either");
  assert.equal(env.processEnv?.STRATUS_API_KEY, undefined, 'nor the generic key chosen for it');
  assert.equal(selection.presetSoul, soul);
});

test('saveConfigFile creates the directory and round-trips through loadAgentSummaries', async () => {
  const home = await newHome();
  const configPath = globalConfigPath({ homeDir: home });
  await saveConfigFile(configPath, { provider: 'anthropic', model: 'claude-opus-5' });

  assert.equal(JSON.parse(await readFile(configPath, 'utf8')).model, 'claude-opus-5');
  // Trailing newline, as every config this repo writes has.
  assert.ok((await readFile(configPath, 'utf8')).endsWith('\n'));

  await writeSoul(home, 'ava.md', '---\nname: Ava\nid: ava\n---\n\nYou are Ava.\n');
  const summaries = await listAgentSummaries({ homeDir: home, cwd: home, processEnv: {} });
  assert.deepEqual(summaries[0]?.runsOn, { provider: 'anthropic', model: 'claude-opus-5' });
  // Nothing has remembered anything yet.
  assert.equal(summaries[0]?.memories, 0);
  assert.equal(agentMemoryFilePath({ homeDir: home }, 'ava').endsWith(path.join('agents', 'ava', 'memory.jsonl')), true);
});
