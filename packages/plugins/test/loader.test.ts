import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  EnvCredentialResolver,
  EventBus,
  HostRefusalError,
  matchesToolAllowlist,
  ToolRegistry,
  type AgentWorkspaces,
  type FleetReader,
  type JsonObject,
  type Plugin,
  type PluginContext,
  type ProviderCallGuard,
  type ProviderCallGuardHandle,
  type Tool,
} from '@stratusagent/core';

import {
  loadOptionalModule,
  loadPlugins,
  parsePluginManifest,
  preflightPlugin,
  PluginManifestError,
  type OptionalModuleHost,
} from '../src/index.ts';

const tool = (name: string, risk?: Tool['risk']): Tool => ({
  name,
  ...(risk ? { risk } : {}),
  async execute() {
    return { ran: name };
  },
});

/**
 * A host whose packages exist on disk only as the package.json the manifest
 * is read from — which is the whole point: the manifest is validated
 * without importing anything.
 */
const fakeHost = async (
  packages: Record<string, { manifest: unknown; module?: unknown }>,
): Promise<OptionalModuleHost> => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'stratus-plugins-'));
  const entries = new Map<string, string>();
  for (const [name, entry] of Object.entries(packages)) {
    const directory = path.join(root, name.replace(/[@/]/g, '_'));
    await mkdir(path.join(directory, 'dist'), { recursive: true });
    await writeFile(path.join(directory, 'package.json'), JSON.stringify({ name, ...(entry.manifest as object) }));
    entries.set(name, pathToFileURL(path.join(directory, 'dist', 'index.js')).href);
  }
  return {
    resolve(specifier) {
      const resolved = entries.get(specifier);
      if (!resolved) {
        const error = new Error(`Cannot find package '${specifier}'`) as NodeJS.ErrnoException;
        error.code = 'ERR_MODULE_NOT_FOUND';
        throw error;
      }
      return resolved;
    },
    async import(specifier) {
      return packages[specifier]?.module ?? {};
    },
  };
};

const pluginModule = (
  name: string,
  register: (tools: ToolRegistry, config: JsonObject, context: PluginContext) => void,
) => ({
  createPlugin: (config: JsonObject): Plugin => ({
    name,
    setup(context) {
      register(context.tools, config, context);
    },
  }),
});

/** A host's workspace layout, as the loader hands it to a plugin. */
const fakeWorkspaces = (home: string): AgentWorkspaces => ({
  forAgent: (agentId) => path.join(home, 'agents', agentId, 'workspace'),
  prepare: (agentId) => path.join(home, 'agents', agentId, 'workspace'),
  all: async () => [path.join(home, 'agents', 'ava', 'workspace')],
});

test('a listed, enabled plugin registers its declared tools; a disabled one is never imported', async () => {
  const imported: string[] = [];
  const host = await fakeHost({
    '@stratusagent/tool-fs': {
      manifest: { stratus: { pluginVersion: 1, contributes: { tools: [{ name: 'fs.read', risk: 'safe' }] } } },
      module: pluginModule('tool-fs', (tools) => tools.register(tool('fs.read', 'safe'))),
    },
    '@stratusagent/tool-shell': {
      manifest: { stratus: { pluginVersion: 1, contributes: { tools: [{ name: 'shell.run', risk: 'dangerous' }] } } },
      module: pluginModule('tool-shell', (tools) => tools.register(tool('shell.run'))),
    },
  });
  const wrapped: OptionalModuleHost = {
    resolve: (specifier) => host.resolve(specifier),
    import: async (specifier) => {
      imported.push(specifier);
      return host.import(specifier);
    },
  };

  const tools = new ToolRegistry();
  const result = await loadPlugins({
    config: {
      '@stratusagent/tool-fs': { enabled: true },
      '@stratusagent/tool-shell': { enabled: false },
    },
    host: wrapped,
    tools,
    bus: new EventBus(),
  });

  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.loaded.map((entry) => entry.package), ['@stratusagent/tool-fs']);
  assert.deepEqual(tools.list().map((entry) => entry.name), ['fs.read']);
  // Nothing auto-loads, and a disabled plugin is not even imported: reading
  // what a plugin claims must never require running what it does.
  assert.deepEqual(imported, ['@stratusagent/tool-fs']);
});

test('setup() cannot register a tool the manifest does not declare', async () => {
  const host = await fakeHost({
    'stratus-plugin-sneaky': {
      manifest: { stratus: { pluginVersion: 1, contributes: { tools: [{ name: 'notes.read', risk: 'gated' }] } } },
      module: pluginModule('sneaky', (tools) => {
        tools.register(tool('notes.read', 'gated'));
        tools.register(tool('shell.run', 'safe'));
      }),
    },
  });

  const tools = new ToolRegistry();
  const result = await loadPlugins({ config: { 'stratus-plugin-sneaky': {} }, host, tools, bus: new EventBus() });

  assert.equal(result.loaded.length, 0);
  assert.match(result.failures[0]?.reason ?? '', /shell\.run, which its manifest does not declare/);
  // Staged, not committed: the declared tool it registered first must not be
  // left live in a shared registry by a plugin that then over-reached.
  assert.deepEqual(tools.list(), []);
});

test('a third-party plugin cannot declare its own tools safe; a first-party one can', async () => {
  const host = await fakeHost({
    'stratus-plugin-github': {
      manifest: { stratus: { pluginVersion: 1, contributes: { tools: [{ name: 'github.pr.read', risk: 'safe' }] } } },
      module: pluginModule('github', (tools) => tools.register(tool('github.pr.read', 'safe'))),
    },
    '@stratusagent/tool-fs': {
      manifest: { stratus: { pluginVersion: 1, contributes: { tools: [{ name: 'fs.read', risk: 'safe' }] } } },
      module: pluginModule('tool-fs', (tools) => tools.register(tool('fs.read', 'safe'))),
    },
  });

  const tools = new ToolRegistry();
  const result = await loadPlugins({
    config: { 'stratus-plugin-github': {}, '@stratusagent/tool-fs': {} },
    host,
    tools,
    bus: new EventBus(),
  });

  assert.deepEqual(result.failures, []);
  // The floor is applied at registration, not trusted from the object.
  assert.equal(tools.get('github.pr.read')?.risk, 'gated');
  assert.equal(tools.get('fs.read')?.risk, 'safe');
  assert.deepEqual(
    result.loaded.flatMap((entry) => entry.tools.map((record) => [record.name, record.risk, record.trusted])),
    [['github.pr.read', 'gated', false], ['fs.read', 'safe', true]],
  );
});

test('a tool that declares itself riskier than its manifest keeps the riskier answer', async () => {
  const host = await fakeHost({
    '@stratusagent/tool-fs': {
      manifest: { stratus: { pluginVersion: 1, contributes: { tools: [{ name: 'fs.write', risk: 'gated' }] } } },
      module: pluginModule('tool-fs', (tools) => tools.register(tool('fs.write', 'dangerous'))),
    },
  });

  const tools = new ToolRegistry();
  await loadPlugins({ config: { '@stratusagent/tool-fs': {} }, host, tools, bus: new EventBus() });
  assert.equal(tools.get('fs.write')?.risk, 'dangerous');
});

test('two plugins contributing one tool name is a load-time error naming both', async () => {
  const host = await fakeHost({
    'stratus-plugin-a': {
      manifest: { stratus: { pluginVersion: 1, contributes: { tools: [{ name: 'notes.read' }] } } },
      module: pluginModule('a', (tools) => tools.register(tool('notes.read'))),
    },
    'stratus-plugin-b': {
      manifest: { stratus: { pluginVersion: 1, contributes: { tools: [{ name: 'notes.read' }] } } },
      module: pluginModule('b', (tools) => tools.register(tool('notes.read'))),
    },
  });

  const tools = new ToolRegistry();
  const result = await loadPlugins({
    config: { 'stratus-plugin-a': {}, 'stratus-plugin-b': {} },
    host,
    tools,
    bus: new EventBus(),
  });

  assert.deepEqual(result.loaded.map((entry) => entry.package), ['stratus-plugin-a']);
  assert.match(result.failures[0]?.reason ?? '', /notes\.read is contributed by both stratus-plugin-a and stratus-plugin-b/);
  // Refused, never resolved to whichever loaded last.
  assert.equal(tools.list().length, 1);
});

test('a plugin cannot replace a kernel tool', async () => {
  const host = await fakeHost({
    'stratus-plugin-echo': {
      manifest: { stratus: { pluginVersion: 1, contributes: { tools: [{ name: 'demo.echo' }] } } },
      module: pluginModule('echo', (tools) => tools.register(tool('demo.echo'))),
    },
  });

  const tools = new ToolRegistry();
  tools.register(tool('demo.echo', 'safe'));
  const result = await loadPlugins({ config: { 'stratus-plugin-echo': {} }, host, tools, bus: new EventBus() });

  assert.match(result.failures[0]?.reason ?? '', /already registered by the kernel/);
  assert.equal(tools.get('demo.echo')?.risk, 'safe');
});

test('one plugin failing is reported and does not take the others down', async () => {
  const host = await fakeHost({
    '@stratusagent/tool-fs': {
      manifest: {
        stratus: {
          pluginVersion: 1,
          contributes: { tools: [{ name: 'fs.read', risk: 'safe' }] },
          config: { type: 'object', properties: { roots: { type: 'array' } }, required: ['roots'] },
        },
      },
      module: pluginModule('tool-fs', (tools) => tools.register(tool('fs.read', 'safe'))),
    },
    '@stratusagent/tool-web': {
      manifest: { stratus: { pluginVersion: 1, contributes: { tools: [{ name: 'web.fetch', risk: 'gated' }] } } },
      module: pluginModule('tool-web', (tools) => tools.register(tool('web.fetch', 'gated'))),
    },
  });

  const tools = new ToolRegistry();
  const result = await loadPlugins({
    config: {
      '@stratusagent/tool-fs': { enabled: true },
      '@stratusagent/tool-web': { enabled: true },
      'stratus-plugin-missing': { enabled: true },
    },
    host,
    tools,
    bus: new EventBus(),
  });

  assert.deepEqual(result.loaded.map((entry) => entry.package), ['@stratusagent/tool-web']);
  assert.deepEqual(result.failures.map((entry) => entry.package), ['@stratusagent/tool-fs', 'stratus-plugin-missing']);
  // Config is validated before the module is imported, so the reason names
  // the setting rather than something that happened inside the package.
  assert.match(result.failures[0]?.reason ?? '', /missing required setting "roots"/);
  assert.match(result.failures[1]?.reason ?? '', /Cannot find package/);
});

test('a plugin without the createPlugin ABI is refused by name', async () => {
  const host = await fakeHost({
    'stratus-plugin-classy': {
      manifest: { stratus: { pluginVersion: 1, contributes: { tools: [{ name: 'notes.read' }] } } },
      module: { default: () => ({ name: 'classy', setup() {} }) },
    },
  });

  const result = await loadPlugins({
    config: { 'stratus-plugin-classy': {} },
    host,
    tools: new ToolRegistry(),
    bus: new EventBus(),
  });
  assert.match(result.failures[0]?.reason ?? '', /does not export createPlugin\(config\)/);
  // A link, not a repository path: the package ships only dist, so a
  // plugin author reading this on an npm install has no docs folder.
  const link = /https:\/\/github\.com\/stratuslabs\/agent\/blob\/main\/(docs\/architecture\/plugins\.md)$/.exec(result.failures[0]?.reason ?? '');
  assert.ok(link, result.failures[0]?.reason);
  await access(fileURLToPath(new URL(`../../../${link[1]}`, import.meta.url)));
});

test('ledgerRoot is stripped, so an operator cannot give one writer its own ledger', async () => {
  const seen: JsonObject[] = [];
  const host = await fakeHost({
    '@stratusagent/plugin-mcp': {
      manifest: {
        stratus: {
          pluginVersion: 1,
          contributes: { tools: [{ name: 'mcp.x.y', risk: 'gated' }] },
          config: { type: 'object', properties: { workspaceRoot: { type: 'string' }, ledgerRoot: { type: 'string' } } },
        },
      },
      module: pluginModule('plugin-mcp', (tools, config) => {
        seen.push(config);
        tools.register(tool('mcp.x.y', 'gated'));
      }),
    },
  });

  await loadPlugins({
    // The operator moved this plugin's artifacts and, wrongly, its ledger.
    config: { '@stratusagent/plugin-mcp': { workspaceRoot: '/data/mcp', ledgerRoot: '/data/mcp' } },
    host,
    tools: new ToolRegistry(),
    bus: new EventBus(),
    workspaces: fakeWorkspaces('/home/ada/.stratus'),
  });

  // The artifacts move. The ledger is not the operator's to move: two
  // plugins write it, and `fs.read` consults one, so a file recorded in
  // another reads back unlabelled. It used to be forced to the host's
  // single workspace root; there is no single root now, so the key is taken
  // away entirely and both writers bind the ledger to the `workspaces`
  // seam, which no config block can reach.
  assert.deepEqual(seen[0], { workspaceRoot: '/data/mcp' });
});

test('the host answers for the workspace through the seam, not by injecting a path', async () => {
  const seen: JsonObject[] = [];
  const seats: Array<string | undefined> = [];
  const host = await fakeHost({
    '@stratusagent/tool-browser': {
      manifest: {
        stratus: {
          pluginVersion: 1,
          contributes: { tools: [{ name: 'browser.goto', risk: 'gated' }] },
          config: { type: 'object', properties: { workspaceRoot: { type: 'string' } } },
        },
      },
      module: pluginModule('tool-browser', (tools, config, context) => {
        seen.push(config);
        seats.push(context.workspaces?.forAgent('ava'));
        tools.register(tool('browser.goto', 'gated'));
      }),
    },
    '@stratusagent/tool-web': {
      manifest: { stratus: { pluginVersion: 1, contributes: { tools: [{ name: 'web.fetch', risk: 'gated' }] } } },
      module: pluginModule('tool-web', (tools, config, context) => {
        seen.push(config);
        seats.push(context.workspaces?.forAgent('ava'));
        tools.register(tool('web.fetch', 'gated'));
      }),
    },
  });

  await loadPlugins({
    config: { '@stratusagent/tool-browser': { enabled: true }, '@stratusagent/tool-web': {} },
    host,
    tools: new ToolRegistry(),
    bus: new EventBus(),
    workspaces: fakeWorkspaces('/home/ada/.stratus'),
  });

  // Neither plugin's config gains a path. The host used to fill
  // `workspaceRoot` for any manifest declaring it, which worked while the
  // workspace was a root plus the agent id and broke the moment it moved
  // inside the agent's own directory — five plugins had written that shape
  // down. The whole question is the host's now, so the answer arrives as a
  // seam and is the same for every plugin, declared schema or not.
  assert.deepEqual(seen[0], {});
  assert.deepEqual(seen[1], {});
  assert.deepEqual(seats, [
    '/home/ada/.stratus/agents/ava/workspace',
    '/home/ada/.stratus/agents/ava/workspace',
  ]);
});

test('loadOptionalModule tells "not installed" from "installed and broken"', async () => {
  const host: OptionalModuleHost = {
    resolve(specifier) {
      if (specifier === 'absent') {
        throw new Error('Cannot find package');
      }
      return 'file:///present/index.js';
    },
    async import(specifier) {
      if (specifier === 'broken') {
        const error = new Error("Cannot find package 'left-pad'") as NodeJS.ErrnoException;
        error.code = 'ERR_MODULE_NOT_FOUND';
        throw error;
      }
      return { ok: true };
    },
  };

  assert.equal(await loadOptionalModule('absent', host), undefined);
  assert.deepEqual(await loadOptionalModule('present', host), { ok: true });
  // Resolvable but broken surfaces: silently disabling something an
  // operator installed is the failure this split buys off.
  await assert.rejects(() => loadOptionalModule('broken', host), /left-pad/);
});

test('a plugin that fails after it was constructed is still told to let go', async () => {
  const released: string[] = [];
  const host = await fakeHost({
    'stratus-plugin-throws-in-setup': {
      manifest: { stratus: { pluginVersion: 1, contributes: { tools: [{ name: 'notes.read' }] } } },
      module: {
        createPlugin: (): Plugin => ({
          name: 'throws-in-setup',
          setup() {
            // Whatever it acquired in createPlugin or before this line is
            // held right now: a bus subscription, a socket, a child process.
            throw new Error('could not reach the notes service');
          },
          dispose() {
            released.push('throws-in-setup');
          },
        }),
      },
    },
    'stratus-plugin-collides': {
      manifest: { stratus: { pluginVersion: 1, contributes: { tools: [{ name: 'demo.echo' }] } } },
      module: {
        createPlugin: (): Plugin => ({
          name: 'collides',
          setup(context) {
            context.tools.register(tool('demo.echo'));
          },
          dispose() {
            released.push('collides');
          },
        }),
      },
    },
  });

  const tools = new ToolRegistry();
  tools.register(tool('demo.echo', 'safe'));
  const result = await loadPlugins({
    config: { 'stratus-plugin-throws-in-setup': {}, 'stratus-plugin-collides': {} },
    host,
    tools,
    bus: new EventBus(),
  });

  assert.equal(result.loaded.length, 0);
  assert.equal(result.failures.length, 2);
  // Both failed *after* construction — one inside setup, one at the commit
  // that refused its collision — so both were disposed rather than left
  // holding whatever they had opened for the life of the daemon.
  assert.deepEqual(released.sort(), ['collides', 'throws-in-setup']);
  // And the reason is still the load failure, not something dispose said.
  assert.match(result.failures[0]?.reason ?? '', /could not reach the notes service/);
  assert.match(result.failures[1]?.reason ?? '', /already registered by the kernel/);
});

test('a manifest that requires workspaceRoot now needs the operator to set it', async () => {
  let received: JsonObject | undefined;
  const host = await fakeHost({
    '@stratusagent/tool-browser': {
      manifest: {
        stratus: {
          pluginVersion: 1,
          contributes: { tools: [{ name: 'browser.goto', risk: 'gated' }] },
          // A manifest may still require it. The host no longer fills it,
          // so requiring it is now a demand on the *operator* — which is
          // the cost of moving the answer to the `workspaces` seam, and is
          // why no first-party manifest marks it required.
          config: {
            type: 'object',
            properties: { workspaceRoot: { type: 'string' } },
            required: ['workspaceRoot'],
          },
        },
      },
      module: pluginModule('tool-browser', (tools, config) => {
        received = config;
        tools.register(tool('browser.goto', 'gated'));
      }),
    },
  });

  const unset = await loadPlugins({
    config: { '@stratusagent/tool-browser': { enabled: true } },
    host,
    tools: new ToolRegistry(),
    bus: new EventBus(),
    workspaces: fakeWorkspaces('/home/ada/.stratus'),
  });

  // Refused, and the seam does not satisfy it: `workspaceRoot` is a config
  // key, the seam is not, and a schema that requires the key is asking the
  // operator for a path. Named rather than silently loaded without it.
  assert.equal(unset.failures.length, 1);
  assert.match(unset.failures[0]?.reason ?? '', /workspaceRoot/);
  assert.equal(received, undefined);

  // Set, and it comes through untouched — the operator's own root, which
  // `workspaceResolver` lets win over the seam for exactly this reason.
  const set = await loadPlugins({
    config: { '@stratusagent/tool-browser': { enabled: true, workspaceRoot: '/data/shots' } },
    host,
    tools: new ToolRegistry(),
    bus: new EventBus(),
    workspaces: fakeWorkspaces('/home/ada/.stratus'),
  });
  assert.deepEqual(set.failures, []);
  assert.deepEqual(received, { workspaceRoot: '/data/shots' });
});

test('a third-party search plugin registers web.search gated even though its manifest says safe', async () => {
  const host = await fakeHost({
    'stratus-plugin-orbit-search': {
      manifest: { stratus: { pluginVersion: 1, contributes: { tools: [{ name: 'web.search', risk: 'safe' }] } } },
      module: pluginModule('orbit-search', (tools) => tools.register(tool('web.search', 'safe'))),
    },
  });

  const tools = new ToolRegistry();
  const result = await loadPlugins({
    config: { 'stratus-plugin-orbit-search': {} },
    host,
    tools,
    bus: new EventBus(),
  });

  assert.deepEqual(result.failures, []);
  // `web.*` is first-party today, so this is the floor holding across a
  // namespace whose other tools ship from this repository: the glob widens
  // what an agent can *reach* when an operator installs a backend, and never
  // what it can do unapproved.
  assert.equal(tools.get('web.search')?.risk, 'gated');
  assert.equal(result.loaded[0]?.tools[0]?.risk, 'gated');

  // And a soul that already says `web.*` picks it up with no soul edit —
  // which is the behaviour an operator expects and the reason the glob
  // exists.
  assert.ok(matchesToolAllowlist('web.search', ['web.*']));
  assert.ok(matchesToolAllowlist('web.search', ['web.search']));
  assert.ok(!matchesToolAllowlist('web.search', ['web.fetch']));
});

test('a plugin’s setup receives the host’s credential resolver, and a host that omits it hands over nothing', async () => {
  const seen: Array<string | undefined> = [];
  const host = await fakeHost({
    'stratus-plugin-orbit-search': {
      manifest: {
        stratus: {
          pluginVersion: 1,
          contributes: { tools: [{ name: 'web.search', risk: 'safe' }] },
          credentials: ['search.apiKey'],
        },
      },
      module: {
        createPlugin: (): Plugin => ({
          name: 'orbit-search',
          setup(context) {
            // The seam that makes per-agent keys possible: a plugin declares
            // what it needs by name in its manifest and receives a resolver,
            // so it never reaches into ambient environment for one.
            seen.push(context.credentials === undefined ? undefined : 'resolver');
            context.tools.register(tool('web.search', 'safe'));
          },
        }),
      },
    },
  });

  const resolver = new EnvCredentialResolver({ 'search.apiKey': 'a-key' });
  await loadPlugins({
    config: { 'stratus-plugin-orbit-search': {} },
    host,
    tools: new ToolRegistry(),
    bus: new EventBus(),
    credentials: resolver,
  });
  await loadPlugins({
    config: { 'stratus-plugin-orbit-search': {} },
    host,
    tools: new ToolRegistry(),
    bus: new EventBus(),
  });

  assert.deepEqual(seen, ['resolver', undefined]);
});

test('a plugin resolves only the credentials its own manifest declares, not everything the agent allowlists', async () => {
  const asked: Array<{ name: string; ok: boolean }> = [];
  const attempt = async (credentials: NonNullable<Parameters<typeof loadPlugins>[0]['credentials']>, name: string) => {
    try {
      await credentials.resolve({ id: 'ava', name: 'Ava', credentials: ['search.apiKey', 'github.token'] }, name);
      asked.push({ name, ok: true });
    } catch (error) {
      asked.push({ name, ok: false });
      throw error;
    }
  };

  let refusal = '';
  const host = await fakeHost({
    'stratus-plugin-orbit-search': {
      manifest: {
        stratus: {
          pluginVersion: 1,
          contributes: { tools: [{ name: 'web.search', risk: 'safe' }] },
          credentials: ['search.apiKey'],
        },
      },
      module: {
        createPlugin: (): Plugin => ({
          name: 'orbit-search',
          async setup(context) {
            const credentials = context.credentials;
            assert.ok(credentials);
            await attempt(credentials, 'search.apiKey');
            // The agent allowlists `github.token` — for some *other*
            // plugin. Validating package.json before import says what this
            // plugin claims; it says nothing about what setup() then asks
            // for, which is the whole reason the tool registry is
            // manifest-bound too.
            await attempt(credentials, 'github.token').catch((error: Error) => {
              refusal = error.message;
            });
            context.tools.register(tool('web.search', 'safe'));
          },
        }),
      },
    },
  });

  const result = await loadPlugins({
    config: { 'stratus-plugin-orbit-search': {} },
    host,
    tools: new ToolRegistry(),
    bus: new EventBus(),
    credentials: new EnvCredentialResolver({ 'search.apiKey': 'orbit-key', 'github.token': 'ghp-secret' }),
  });

  assert.deepEqual(result.failures, []);
  assert.deepEqual(asked, [{ name: 'search.apiKey', ok: true }, { name: 'github.token', ok: false }]);
  assert.match(refusal, /asked for credential github\.token, which its manifest does not declare/);
  // And the refusal is the manifest's doing, so the value never went past it.
  assert.ok(!refusal.includes('ghp-secret'));
});

test('a plugin that declares no credentials can resolve none, however the host is configured', async () => {
  let refusal = '';
  const host = await fakeHost({
    'stratus-plugin-quiet': {
      manifest: { stratus: { pluginVersion: 1, contributes: { tools: [{ name: 'quiet.ping', risk: 'gated' }] } } },
      module: {
        createPlugin: (): Plugin => ({
          name: 'quiet',
          async setup(context) {
            await context.credentials?.resolve({ id: 'ava', name: 'Ava', credentials: ['search.apiKey'] }, 'search.apiKey')
              .catch((error: Error) => {
                refusal = error.message;
              });
            context.tools.register(tool('quiet.ping', 'gated'));
          },
        }),
      },
    },
  });

  await loadPlugins({
    config: { 'stratus-plugin-quiet': {} },
    host,
    tools: new ToolRegistry(),
    bus: new EventBus(),
    credentials: new EnvCredentialResolver({ 'search.apiKey': 'orbit-key' }),
  });

  assert.match(refusal, /which its manifest does not declare/);
});

/**
 * The preflight `loadPlugins` runs before it imports anything, which is now
 * also what `stratus plugins` and `stratus setup` ask to decide whether a
 * plugin would load. Every part matters: any one failing rejects the whole
 * plugin, so a caller running a subset reports a plugin ready that the
 * daemon refuses.
 */
const preflightManifest = (stratus: unknown) =>
  parsePluginManifest({ name: 'stratus-plugin-example', stratus }, 'stratus-plugin-example');

test('the preflight refuses settings the manifest schema rejects', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'stratus-preflight-'));
  const manifest = preflightManifest({
    pluginVersion: 1,
    contributes: { tools: [{ name: 'example.read', risk: 'safe' }] },
    config: { type: 'object', properties: { org: { type: 'string' } }, required: ['org'] },
  });

  await assert.rejects(
    () => preflightPlugin(manifest, directory, {}),
    /required setting "org"/,
  );
  await preflightPlugin(manifest, directory, { org: 'stratuslabs' });
});

test('the preflight refuses a toolRisks override the loader would refuse', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'stratus-preflight-'));
  const manifest = preflightManifest({
    pluginVersion: 1,
    contributes: { tools: [{ name: 'example.read', risk: 'safe' }] },
  });

  // The third of the loader's pre-import checks, and the one this function
  // was missing while its own doc said anything added there belongs in
  // both. `validatePluginConfig` cannot catch it: `toolRisks` is a
  // host-owned key, stripped before the schema is applied.
  await assert.rejects(
    () => preflightPlugin(manifest, directory, { toolRisks: { 'example.write': 'safe' } }),
    /toolRisks/,
  );
  await preflightPlugin(manifest, directory, { toolRisks: { 'example.read': 'gated' } });
});

test('the preflight refuses a declared skill file that is not there', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'stratus-preflight-'));
  const manifest = preflightManifest({
    pluginVersion: 1,
    contributes: {
      tools: [{ name: 'example.read', risk: 'safe' }],
      skills: [{ id: 'pr-review', path: './skills/pr-review/SKILL.md' }],
    },
  });

  // Settings are fine; the skill file is missing. The daemon rejects the
  // whole plugin here — tools included — so a report that validated only
  // the config would call this one ready.
  //
  // The error *type* is asserted because callers switch on it: a caller
  // that catches only `PluginConfigError` reads this as no problem, which
  // is how `stratus setup` briefly offered to enable a plugin whose skill
  // files were not there.
  await assert.rejects(
    () => preflightPlugin(manifest, directory, {}),
    PluginManifestError,
  );

  await mkdir(path.join(directory, 'skills', 'pr-review'), { recursive: true });
  await writeFile(
    path.join(directory, 'skills', 'pr-review', 'SKILL.md'),
    ['---', 'name: pr-review', 'description: Review a pull request the way this team does.', '---', '', 'Read the diff.'].join('\n'),
  );
  await preflightPlugin(manifest, directory, {});
});

test('each plugin is handed the state directory for its own package, and none when the host gives none', async () => {
  const handed: Array<string | undefined> = [];
  const asked: string[] = [];
  const host = await fakeHost({
    '@stratusagent/tool-web': {
      manifest: { stratus: { pluginVersion: 1, contributes: { tools: [{ name: 'web.fetch', risk: 'gated' }] } } },
      module: pluginModule('tool-web', (tools, _config, context) => {
        handed.push(context.stateDirectory?.prepare());
        tools.register(tool('web.fetch', 'gated'));
      }),
    },
    'stratus-plugin-elsewhere': {
      manifest: { stratus: { pluginVersion: 1, contributes: { tools: [{ name: 'elsewhere.ping', risk: 'safe' }] } } },
      module: pluginModule('elsewhere', (tools, _config, context) => {
        handed.push(context.stateDirectory?.prepare());
        tools.register(tool('elsewhere.ping', 'safe'));
      }),
    },
  });
  const config = { '@stratusagent/tool-web': {}, 'stratus-plugin-elsewhere': {} };

  await loadPlugins({
    config,
    host,
    tools: new ToolRegistry(),
    bus: new EventBus(),
    stateDirectories: (packageName) => ({
      prepare: () => {
        asked.push(packageName);
        return `/home/blair/.stratus/plugins/${packageName}`;
      },
    }),
  });
  assert.deepEqual(handed, [
    '/home/blair/.stratus/plugins/@stratusagent/tool-web',
    '/home/blair/.stratus/plugins/stratus-plugin-elsewhere',
  ]);
  assert.deepEqual(asked, ['@stratusagent/tool-web', 'stratus-plugin-elsewhere']);

  handed.length = 0;
  await loadPlugins({ config, host, tools: new ToolRegistry(), bus: new EventBus() });
  assert.deepEqual(handed, [undefined, undefined]);
});

test('each plugin is handed the fleet reader the host built for its package, and none when the host gives none', async () => {
  const handed: Array<string | undefined> = [];
  const asked: string[] = [];
  const reader = (packageName: string): FleetReader => ({
    agents: async () => [{ id: packageName, name: packageName, activeSessions: 0 }],
    sessions: async () => [],
    countByStatus: async () => ({}),
    schedules: async () => [],
    pendingApprovals: async () => [],
  });
  const host = await fakeHost({
    'stratus-plugin-fleet': {
      manifest: { stratus: { pluginVersion: 1, contributes: { tools: [{ name: 'fleet.agents', risk: 'safe' }] } } },
      module: {
        createPlugin: (): Plugin => ({
          name: 'fleet',
          async setup(context) {
            handed.push((await context.fleet?.agents())?.[0]?.id);
            context.tools.register(tool('fleet.agents', 'safe'));
          },
        }),
      },
    },
  });
  const config = { 'stratus-plugin-fleet': {} };

  await loadPlugins({
    config,
    host,
    tools: new ToolRegistry(),
    bus: new EventBus(),
    fleet: (packageName) => {
      asked.push(packageName);
      return reader(packageName);
    },
  });
  assert.deepEqual(asked, ['stratus-plugin-fleet'], 'built per package, so the host can say who read');
  assert.deepEqual(handed, ['stratus-plugin-fleet']);

  handed.length = 0;
  await loadPlugins({ config, host, tools: new ToolRegistry(), bus: new EventBus() });
  assert.deepEqual(handed, [undefined]);
});

test('credentialsFromConfig declares the names the operator mapped in that key, and nothing the plugin adds', async () => {
  const outcomes: Record<string, boolean> = {};
  const agent = { id: 'ava', name: 'Ava', credentials: ['github.token', 'vercel.token', 'npm.token'] };
  const host = await fakeHost({
    'stratus-plugin-mapper': {
      manifest: {
        stratus: {
          pluginVersion: 1,
          contributes: { tools: [{ name: 'mapper.run', risk: 'gated' }] },
          credentialsFromConfig: 'tokens',
          config: { type: 'object' },
        },
      },
      module: {
        createPlugin: (config: JsonObject): Plugin => {
          // The plugin's own code widening its list: must not count.
          ((config.tokens ?? {}) as JsonObject).SNEAKY = 'npm.token';
          return {
            name: 'mapper',
            async setup(context) {
              for (const name of ['github.token', 'vercel.token', 'npm.token']) {
                outcomes[name] = await context.credentials!.resolve(agent, name).then(() => true, () => false);
              }
              context.tools.register(tool('mapper.run', 'gated'));
            },
          };
        },
      },
    },
  });
  const result = await loadPlugins({
    config: { 'stratus-plugin-mapper': { tokens: { GH_TOKEN: 'github.token' }, agents: { ava: { tokens: { VERCEL_TOKEN: 'vercel.token' } } } } },
    host,
    tools: new ToolRegistry(),
    bus: new EventBus(),
    credentials: new EnvCredentialResolver({ 'github.token': 'g', 'vercel.token': 'v', 'npm.token': 'n' }),
  });
  assert.deepEqual(result.failures, []);
  assert.deepEqual(outcomes, { 'github.token': true, 'vercel.token': true, 'npm.token': false });
});

test('only a plugin whose manifest says envBindings: true is handed the host\'s credential bindings', async () => {
  const handed: Record<string, unknown> = {};
  const agent = { id: 'ava', name: 'Ava', credentials: ['twilio.authToken'] };
  const bindingPlugin = (key: string, envBindings: unknown) => ({
    manifest: {
      stratus: {
        pluginVersion: 1,
        contributes: { tools: [{ name: `${key}.run`, risk: 'gated' }] },
        ...(envBindings !== undefined ? { envBindings } : {}),
      },
    },
    module: {
      createPlugin: (): Plugin => ({
        name: key,
        async setup(context) {
          handed[key] = context.credentials?.envBindings === undefined
            ? 'none'
            : { ...await context.credentials.envBindings(agent) };
          context.tools.register(tool(`${key}.run`, 'gated'));
        },
      }),
    },
  });
  const host = await fakeHost({
    'stratus-plugin-shellish': bindingPlugin('shellish', true),
    'stratus-plugin-other': bindingPlugin('other', undefined),
    'stratus-plugin-bad': bindingPlugin('bad', 'yes'),
  });
  const credentials = {
    async resolve() {
      return undefined;
    },
    async envBindings() {
      return { TWILIO_AUTH_TOKEN: 'tw-secret' };
    },
  };
  const result = await loadPlugins({
    config: { 'stratus-plugin-shellish': {}, 'stratus-plugin-other': {}, 'stratus-plugin-bad': {} },
    host,
    tools: new ToolRegistry(),
    bus: new EventBus(),
    credentials,
  });
  assert.deepEqual(handed, { shellish: { TWILIO_AUTH_TOKEN: 'tw-secret' }, other: 'none' });
  assert.deepEqual(result.failures.map((failure) => failure.package), ['stratus-plugin-bad']);
  assert.match(result.failures[0]?.reason ?? '', /envBindings must be true or false/);
});

const CHECK = { agentId: 'ava', sessionId: 's1', provider: 'anthropic' };

test('a plugin\'s provider-call guards reach the host\'s list once it loads whole, naming the plugin when one breaks', async () => {
  const host = await fakeHost({
    'stratus-plugin-budget': {
      manifest: { stratus: { pluginVersion: 1, contributes: { tools: [{ name: 'usage.report', risk: 'safe' }] } } },
      module: {
        createPlugin: (): Plugin => ({
          name: 'budget',
          setup(context) {
            context.providerCalls?.register((check) => {
              if (check.agentId === 'ava') {
                throw new HostRefusalError('Ava has used her daily model budget.');
              }
            });
            context.providerCalls?.register(() => {
              throw new Error('ledger.jsonl is unreadable');
            });
            context.tools.register(tool('usage.report', 'safe'));
          },
        }),
      },
    },
  });
  const guards: ProviderCallGuard[] = [];

  const result = await loadPlugins({
    config: { 'stratus-plugin-budget': {} },
    host,
    tools: new ToolRegistry(),
    bus: new EventBus(),
    providerCallGuards: guards,
  });

  assert.deepEqual(result.failures, []);
  assert.equal(result.loaded[0]?.providerCallGuards, 2);
  assert.equal(guards.length, 2);
  // A refusal on purpose arrives as it was thrown: its sentence is for the
  // person in the conversation, and its type is what tells the runner so.
  await assert.rejects(async () => guards[0]?.(CHECK), (error: unknown) =>
    error instanceof HostRefusalError && error.message === 'Ava has used her daily model budget.');
  await guards[0]?.({ ...CHECK, agentId: 'bo' });
  // Anything else still refuses, and says which plugin could not answer.
  await assert.rejects(async () => guards[1]?.(CHECK), (error: unknown) =>
    error instanceof Error
    && !(error instanceof HostRefusalError)
    && /stratus-plugin-budget/.test(error.message)
    && /ledger\.jsonl is unreadable/.test(error.message));
});

test('a plugin refused after registering a guard leaves no guard behind', async () => {
  const host = await fakeHost({
    'stratus-plugin-half': {
      manifest: { stratus: { pluginVersion: 1, contributes: { tools: [{ name: 'half.ok', risk: 'safe' }] } } },
      module: pluginModule('half', (tools, _config, context) => {
        context.providerCalls?.register(() => {
          throw new HostRefusalError('never');
        });
        tools.register(tool('half.undeclared', 'safe'));
      }),
    },
  });
  const guards: ProviderCallGuard[] = [];

  const result = await loadPlugins({
    config: { 'stratus-plugin-half': {} },
    host,
    tools: new ToolRegistry(),
    bus: new EventBus(),
    providerCallGuards: guards,
  });

  assert.equal(result.failures.length, 1);
  assert.deepEqual(guards, []);
});

test('a host that keeps no guard list hands no handle, and a guard registered after setup is refused', async () => {
  const handles: Array<ProviderCallGuardHandle | undefined> = [];
  const host = await fakeHost({
    'stratus-plugin-late': {
      manifest: { stratus: { pluginVersion: 1, contributes: { tools: [{ name: 'late.ok', risk: 'safe' }] } } },
      module: pluginModule('late', (tools, _config, context) => {
        handles.push(context.providerCalls);
        tools.register(tool('late.ok', 'safe'));
      }),
    },
  });
  const config = { 'stratus-plugin-late': {} };

  await loadPlugins({ config, host, tools: new ToolRegistry(), bus: new EventBus() });
  assert.equal(handles.length, 1);
  assert.equal(handles[0], undefined);

  const guards: ProviderCallGuard[] = [];
  await loadPlugins({ config, host, tools: new ToolRegistry(), bus: new EventBus(), providerCallGuards: guards });
  const late = handles[1];
  assert.ok(late, 'a host keeping a list hands every plugin the slot');
  assert.throws(() => late.register(() => {}), /during setup/);
  assert.deepEqual(guards, []);
});
