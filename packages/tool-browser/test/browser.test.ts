import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { ToolRegistry, type AgentWorkspaces, type JsonObject, type Session, type Tool } from '@stratusagent/core';

import {
  createBrowserPlugin,
  type BrowserContextLike,
  type BrowserDriver,
  type BrowserLike,
  type PageLike,
  type RouteLike,
} from '../src/index.ts';

interface Recorder {
  launches: number;
  /** The proxy each launch was pointed at, so a test can send a request through it. */
  proxyUrls: string[];
  contextProxyUrls: string[];
  contexts: number;
  closedContexts: number;
  closedBrowsers: number;
  visited: string[];
  routes: Array<(route: RouteLike) => void | Promise<void>>;
}

const fakeDriver = (recorder: Recorder, page?: Partial<PageLike>): BrowserDriver => ({
  async launch(options) {
    recorder.launches += 1;
    recorder.proxyUrls.push(String(options.proxy?.server ?? ''));
    const browser: BrowserLike = {
      async newContext(options) {
        recorder.contexts += 1;
        recorder.contextProxyUrls.push(String(options?.proxy?.server ?? ''));
        const context: BrowserContextLike = {
          async newPage() {
            let current = 'about:blank';
            const stub: PageLike = {
              async goto(url) {
                recorder.visited.push(url);
                current = url;
                return { status: () => 200 };
              },
              url: () => current,
              async title() {
                return 'Example Domain';
              },
              async content() {
                return '<html><body><p>hello</p></body></html>';
              },
              async evaluate() {
                return 'On kettles\nThe kettle is in the cupboard.';
              },
              async screenshot(options) {
                // Faithful to Playwright: given a path, it writes the file
                // there, through a link if one is there. The tool gives
                // none; it saves the bytes itself.
                const bytes = Buffer.from('png');
                if (options.path) {
                  await writeFile(options.path, bytes);
                }
                return bytes;
              },
              async click() {},
              async fill() {},
              async route(_pattern, handler) {
                recorder.routes.push(handler);
              },
              async close() {},
              ...page,
            };
            return stub;
          },
          async close() {
            recorder.closedContexts += 1;
          },
        };
        return context;
      },
      async close() {
        recorder.closedBrowsers += 1;
      },
    };
    return browser;
  },
});

const emptyRecorder = (): Recorder => ({
  launches: 0,
  proxyUrls: [],
  contextProxyUrls: [],
  contexts: 0,
  closedContexts: 0,
  closedBrowsers: 0,
  visited: [],
  routes: [],
});

const sessionFor = (id: string, agentId = 'ava'): Session => ({
  id,
  agent: { id: agentId, name: agentId },
  status: 'running',
  messages: [],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});

const pluginWith = async (config: JsonObject, recorder: Recorder, workspaces?: AgentWorkspaces) => {
  const tools = new ToolRegistry();
  const plugin = createBrowserPlugin(config, { driver: fakeDriver(recorder) });
  await plugin.setup({
    bus: { emit: async () => undefined, subscribe: () => () => undefined } as never,
    tools,
    ...(workspaces !== undefined ? { workspaces } : {}),
  });
  return { plugin, tools, tool: (name: string) => tools.get(name) as Tool };
};

test('a page whose script never yields is given up on within the timeout, and the next call gets a fresh page', async (t) => {
  // Playwright bounds navigation, not `evaluate` or `title`; a busy main
  // thread answers neither. The first read hangs forever; the second page
  // answers, which is what a fresh context buys.
  const recorder = emptyRecorder();
  let reads = 0;
  const tools = new ToolRegistry();
  const plugin = createBrowserPlugin(
    { allowedHosts: ['example.com'], navigationTimeoutMs: 50 },
    {
      driver: fakeDriver(recorder, {
        evaluate: () => (reads++ === 0 ? new Promise<never>(() => {}) : Promise.resolve('answered')),
      }),
    },
  );
  await plugin.setup({ bus: { emit: async () => undefined, subscribe: () => () => undefined } as never, tools });
  t.after(() => plugin.dispose?.());
  const read = tools.get('browser.read') as Tool;
  const session = sessionFor('busy');

  // Raced against a bound of its own, so a read that never gives up fails
  // this assertion instead of hanging the suite.
  const outcome = await Promise.race([
    read.execute({ url: 'https://example.com/' }, session).then(() => 'answered', (error: Error) => error.message),
    new Promise<string>((resolve) => setTimeout(() => resolve('still waiting'), 2_000)),
  ]);
  assert.match(outcome, /did not answer for its text within 50ms.*fresh page/);
  assert.equal(recorder.closedContexts, 1, 'the unresponsive context was closed');

  const again = await read.execute({ url: 'https://example.com/' }, session) as JsonObject;
  assert.equal(again.text, 'answered');
  assert.equal(recorder.contexts, 2, 'the second call ran in a fresh context');
});

test('a timeout longer than Node can arm a timer for waits for a slow page instead of giving up at once', async (t) => {
  // Over 2^31-1 ms (about 24.8 days), Node fires a timer after 1 ms, which
  // read a page that answers in 100 ms as one that never would.
  const recorder = emptyRecorder();
  const tools = new ToolRegistry();
  const plugin = createBrowserPlugin(
    { allowedHosts: ['example.com'], navigationTimeoutMs: 3_000_000_000 },
    {
      driver: fakeDriver(recorder, {
        evaluate: () => new Promise((resolve) => setTimeout(() => resolve('answered'), 100)),
      }),
    },
  );
  await plugin.setup({ bus: { emit: async () => undefined, subscribe: () => () => undefined } as never, tools });
  t.after(() => plugin.dispose?.());
  const read = tools.get('browser.read') as Tool;

  const result = await read.execute({ url: 'https://example.com/' }, sessionFor('patient')) as JsonObject;
  assert.equal(result.text, 'answered');
  assert.equal(recorder.closedContexts, 0, 'the page was not given up on');
});

test('a browser that never opens a page fails the call within the timeout, and the next call launches a fresh one', async (t) => {
  // The first browser launches and then never produces a page, the way a
  // Chromium that died during page creation left `newPage` pending.
  const recorder = emptyRecorder();
  const base = fakeDriver(recorder);
  const driver: BrowserDriver = {
    async launch(options) {
      const browser = await base.launch(options);
      if (recorder.launches > 1) {
        return browser;
      }
      return {
        ...browser,
        async newContext(contextOptions) {
          const context = await browser.newContext(contextOptions);
          return { ...context, newPage: () => new Promise<PageLike>(() => {}) };
        },
      };
    },
  };
  const tools = new ToolRegistry();
  const plugin = createBrowserPlugin({ allowedHosts: ['example.com'], navigationTimeoutMs: 50 }, { driver });
  await plugin.setup({ bus: { emit: async () => undefined, subscribe: () => () => undefined } as never, tools });
  t.after(() => plugin.dispose?.());
  const read = tools.get('browser.read') as Tool;
  const session = sessionFor('wedged');

  const outcome = await Promise.race([
    read.execute({ url: 'https://example.com/' }, session).then(() => 'answered', (error: Error) => error.message),
    new Promise<string>((resolve) => setTimeout(() => resolve('still waiting'), 2_000)),
  ]);
  assert.match(outcome, /did not open a page within 50ms.*next browser call starts a fresh one/);
  assert.equal(recorder.closedBrowsers, 1, 'the wedged browser was closed');

  const again = await read.execute({ url: 'https://example.com/' }, session) as JsonObject;
  assert.equal(again.text, 'On kettles\nThe kettle is in the cupboard.');
  assert.equal(recorder.launches, 2, 'the second call ran in a fresh browser');
});

test('giving up on a page is itself bounded, when even closing its context hangs', async (t) => {
  // A transport wedged enough that the first `context.close()` never
  // settles either. The call still comes back within the timeout with the
  // same error, and the next call runs in a fresh context; the close
  // carries on unwaited.
  let reads = 0;
  let contexts = 0;
  let closes = 0;
  const routes: Array<(route: RouteLike) => void | Promise<void>> = [];
  const driver: BrowserDriver = {
    async launch() {
      return {
        async newContext() {
          contexts += 1;
          return {
            async newPage() {
              return {
                async goto() {
                  return { status: () => 200 };
                },
                url: () => 'https://example.com/',
                async title() {
                  return 'Example Domain';
                },
                async content() {
                  return '';
                },
                evaluate: () => (reads++ === 0 ? new Promise<never>(() => {}) : Promise.resolve('answered')),
                async screenshot() {
                  return Buffer.from('png');
                },
                async click() {},
                async fill() {},
                async route(_pattern, handler) {
                  routes.push(handler);
                },
                async close() {},
              };
            },
            close: () => (closes++ === 0 ? new Promise<never>(() => {}) : Promise.resolve()),
          };
        },
        async close() {},
      };
    },
  };
  const tools = new ToolRegistry();
  const plugin = createBrowserPlugin({ allowedHosts: ['example.com'], navigationTimeoutMs: 50 }, { driver });
  await plugin.setup({ bus: { emit: async () => undefined, subscribe: () => () => undefined } as never, tools });
  t.after(() => plugin.dispose());
  const read = tools.get('browser.read') as Tool;
  const session = sessionFor('wedged');

  // The page that is about to hang was refused something first.
  await tools.get('browser.goto')!.execute({ url: 'https://example.com/' }, session);
  await routes[0]!({
    request: () => ({ url: () => 'file:///etc/passwd' }),
    async abort() {},
    async continue() {},
  });

  const outcome = await Promise.race([
    read.execute({}, session).then(() => 'answered', (error: Error) => error.message),
    new Promise<string>((resolve) => setTimeout(() => resolve('still waiting'), 2_000)),
  ]);
  assert.match(outcome, /did not answer for its text within 50ms.*fresh page/);

  const again = await read.execute({ url: 'https://example.com/' }, session) as JsonObject;
  assert.equal(again.text, 'answered');
  assert.equal(contexts, 2, 'the second call ran in a fresh context');
  // The refusal belonged to the page that was given up on; the fresh page
  // is not told about it, even though the old context never finished closing.
  assert.equal(again.blockedRequests, undefined, 'the abandoned page\'s refusals went with it');
});

test('a call may narrow maxTextBytes, never raise it', async (t) => {
  const recorder = emptyRecorder();
  const tools = new ToolRegistry();
  const plugin = createBrowserPlugin(
    { allowedHosts: ['example.com'], maxTextBytes: 20 },
    { driver: fakeDriver(recorder, { async evaluate() { return 'x'.repeat(1_000); } }) },
  );
  await plugin.setup({ bus: { emit: async () => undefined, subscribe: () => () => undefined } as never, tools });
  t.after(() => plugin.dispose?.());
  const read = tools.get('browser.read') as Tool;

  const lifted = await read.execute({ url: 'https://example.com/', maxBytes: 1_000_000 }, sessionFor('s1')) as JsonObject;
  assert.equal(lifted.truncated, true);
  assert.ok(String(lifted.text).startsWith('x'.repeat(20) + '\n'), 'a bigger maxBytes does not lift the cap');
  const narrowed = await read.execute({ url: 'https://example.com/', maxBytes: 5 }, sessionFor('s1')) as JsonObject;
  assert.ok(String(narrowed.text).startsWith('xxxxx\n'));
});

test('browser.read keeps at most its cap in UTF-8 bytes, cut between characters', async (t) => {
  const cases: Array<{ page: string; cap: number; keep: string }> = [
    // Three bytes a character: a 9-byte cap keeps three, not nine.
    { page: '漢字テキスト'.repeat(10), cap: 9, keep: '漢字テ' },
    // Two bytes a character, an odd cap: the half character is left off.
    { page: 'é'.repeat(50), cap: 7, keep: 'ééé' },
    // Four bytes, two UTF-16 units: never half of the pair.
    { page: '😀'.repeat(20), cap: 9, keep: '😀😀' },
    { page: 'ab😀cd'.repeat(5), cap: 5, keep: 'ab' },
  ];
  for (const { page, cap, keep } of cases) {
    const recorder = emptyRecorder();
    const tools = new ToolRegistry();
    const plugin = createBrowserPlugin(
      { allowedHosts: ['example.com'], maxTextBytes: cap },
      { driver: fakeDriver(recorder, { async evaluate() { return page; } }) },
    );
    await plugin.setup({ bus: { emit: async () => undefined, subscribe: () => () => undefined } as never, tools });
    t.after(() => plugin.dispose?.());
    const read = tools.get('browser.read') as Tool;
    const result = await read.execute({ url: 'https://example.com/' }, sessionFor('s1')) as JsonObject;
    assert.equal(result.truncated, true);
    assert.equal(String(result.text), `${keep}\n… truncated at ${cap} bytes`, `${JSON.stringify(page.slice(0, 6))} at ${cap} bytes`);
  }
});

test('a call\'s maxBytes is a whole count, and one under 1 counts as not set', async (t) => {
  const recorder = emptyRecorder();
  const tools = new ToolRegistry();
  const plugin = createBrowserPlugin(
    { allowedHosts: ['example.com'], maxTextBytes: 20 },
    { driver: fakeDriver(recorder, { async evaluate() { return 'x'.repeat(1_000); } }) },
  );
  await plugin.setup({ bus: { emit: async () => undefined, subscribe: () => () => undefined } as never, tools });
  t.after(() => plugin.dispose?.());
  const read = tools.get('browser.read') as Tool;

  const tiny = await read.execute({ url: 'https://example.com/', maxBytes: 0.5 }, sessionFor('s1')) as JsonObject;
  assert.equal(tiny.text, `${'x'.repeat(20)}\n… truncated at 20 bytes`, 'the operator cap, not an empty page');
  const fraction = await read.execute({ url: 'https://example.com/', maxBytes: 5.9 }, sessionFor('s1')) as JsonObject;
  assert.equal(fraction.text, 'xxxxx\n… truncated at 5 bytes');
});

test('one browser, a context per conversation, dropped when idle', async (t) => {
  const recorder = emptyRecorder();
  const { plugin, tool } = await pluginWith({ allowedHosts: ['example.com'], idleMs: 60_000 }, recorder);
  t.after(() => plugin.dispose());

  await tool('browser.goto').execute({ url: 'https://example.com/a' }, sessionFor('conversation-1'));
  await tool('browser.goto').execute({ url: 'https://example.com/b' }, sessionFor('conversation-1'));
  await tool('browser.goto').execute({ url: 'https://example.com/c' }, sessionFor('conversation-2'));

  // One browser however many conversations; one context each, so two
  // conversations never share a login.
  assert.equal(recorder.launches, 1);
  assert.equal(recorder.contexts, 2);

  // The clock is the caller's, so this asserts a decision rather than
  // racing a timer: nothing is idle yet at t+0.
  assert.deepEqual(await plugin.sweepIdle(Date.now()), []);
  const swept = await plugin.sweepIdle(Date.now() + 61_000);
  assert.deepEqual(swept.sort(), ['conversation-1', 'conversation-2']);
  assert.equal(recorder.closedContexts, 2);
  // And the browser goes with the last conversation — an idle Chromium
  // overnight is the leak this pack would otherwise cause.
  assert.equal(recorder.closedBrowsers, 1);
});

test('the concurrency cap drops the oldest conversation, not the newest', async (t) => {
  const recorder = emptyRecorder();
  const evicted: string[] = [];
  const { plugin, tool } = await pluginWith({ allowedHosts: ['example.com'], maxContexts: 2 }, recorder);
  t.after(() => plugin.dispose());
  void evicted;

  await tool('browser.goto').execute({ url: 'https://example.com/1' }, sessionFor('one'));
  await tool('browser.goto').execute({ url: 'https://example.com/2' }, sessionFor('two'));
  await tool('browser.goto').execute({ url: 'https://example.com/3' }, sessionFor('three'));

  assert.equal(recorder.contexts, 3);
  assert.equal(recorder.closedContexts, 1);
  // The one that has been waiting longest is the one that goes.
  await tool('browser.goto').execute({ url: 'https://example.com/2b' }, sessionFor('two'));
  assert.equal(recorder.contexts, 3, 'session two should still have its context');
});

test('a file: URL is refused before the browser is asked to navigate', async (t) => {
  const recorder = emptyRecorder();
  const { plugin, tool } = await pluginWith({}, recorder);
  t.after(() => plugin.dispose());

  await assert.rejects(
    () => tool('browser.goto').execute({ url: 'file:///home/ada/.stratus/credentials.json' }, sessionFor('s')),
    /only http:, https:/,
  );
  await assert.rejects(
    () => tool('browser.read').execute({ url: 'http://169.254.169.254/latest/meta-data/' }, sessionFor('s')),
    /link-local/,
  );
  // Never handed to the browser at all: by the time an interception handler
  // sees a local URL, the read has had its chance.
  assert.deepEqual(recorder.visited, []);
});

test('every request the page makes faces the scheme policy, not only the navigation', async (t) => {
  const recorder = emptyRecorder();
  const { plugin, tool } = await pluginWith({ allowedHosts: ['example.com'] }, recorder);
  t.after(() => plugin.dispose());

  await tool('browser.goto').execute({ url: 'https://example.com/' }, sessionFor('s'));
  const handler = recorder.routes[0];
  assert.ok(handler, 'the page should have been routed');

  const aborted: string[] = [];
  const continued: string[] = [];
  const routeFor = (url: string): RouteLike => ({
    request: () => ({ url: () => url }),
    async abort() {
      aborted.push(url);
    },
    async continue() {
      continued.push(url);
    },
  });

  // A subresource, a redirect target, and a perfectly ordinary image.
  await handler(routeFor('file:///etc/passwd'));
  await handler(routeFor('http://169.254.169.254/latest/meta-data/'));
  await handler(routeFor('https://example.com/logo.png'));

  assert.deepEqual(aborted, ['file:///etc/passwd', 'http://169.254.169.254/latest/meta-data/']);
  assert.deepEqual(continued, ['https://example.com/logo.png']);

  // What was blocked reaches the agent, so a half-rendered page is not a
  // mystery it has to guess at.
  const result = await tool('browser.read').execute({}, sessionFor('s')) as JsonObject;
  assert.equal((result.blockedRequests as string[]).length, 2);
  assert.match(String(result.text), /kettle is in the cupboard/);
});

test('a workspace that cannot be made stops screenshots and nothing else', async (t) => {
  // Preparing the workspace is the half that can fail, and every browser
  // tool takes the same settings — so asking for it eagerly would let an
  // obstacle at `agents/<id>/workspace` take out navigation and reading,
  // neither of which writes a file.
  const refusing: AgentWorkspaces = {
    forAgent: (agentId) => `/nowhere/agents/${agentId}/workspace`,
    prepare: () => {
      throw new Error('agents/ava/workspace cannot be made');
    },
    all: async () => [],
  };
  const { plugin, tool } = await pluginWith({ allowedHosts: ['example.com'] }, emptyRecorder(), refusing);
  t.after(() => plugin.dispose());

  const read = await tool('browser.read').execute({ url: 'https://example.com/' }, sessionFor('s', 'ava')) as JsonObject;
  assert.match(String(read.text), /kettle/);

  // Only the one that needs a file says so.
  await assert.rejects(
    () => tool('browser.screenshot').execute({ url: 'https://example.com/' }, sessionFor('s', 'ava')),
    /cannot be made/,
  );
});

test('a screenshot lands in the agent’s own workspace and comes back as a path', async (t) => {
  const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'stratus-shots-'));
  const recorder = emptyRecorder();
  const { plugin, tool } = await pluginWith({ allowedHosts: ['example.com'], workspaceRoot }, recorder);
  t.after(() => plugin.dispose());

  const result = await tool('browser.screenshot').execute(
    { url: 'https://example.com/' },
    sessionFor('s', 'ava'),
  ) as JsonObject;

  // `file` is the key a channel acts on: an ok result carrying one is
  // delivered as an attachment, which is what makes "screenshot example.com
  // and show me" end in a picture rather than a path.
  assert.match(String(result.file), new RegExp(`${path.sep}ava${path.sep}screenshots${path.sep}`));
  const written = await readdir(path.join(workspaceRoot, 'ava', 'screenshots'));
  assert.equal(written.length, 1);

  // Without somewhere to write, it says so rather than picking a directory
  // on the operator's behalf.
  const homeless = await pluginWith({ allowedHosts: ['example.com'] }, emptyRecorder());
  t.after(() => homeless.plugin.dispose());
  await assert.rejects(
    () => homeless.tool('browser.screenshot').execute({ url: 'https://example.com/' }, sessionFor('s')),
    /nowhere to write/,
  );

  // And with no configured root, the host answers — through a layout that
  // puts the id in the middle, which no join of a root and an id reaches.
  const home = await mkdtemp(path.join(os.tmpdir(), 'stratus-shots-seam-'));
  const hosted = await pluginWith({ allowedHosts: ['example.com'] }, emptyRecorder(), {
    forAgent: (agentId) => path.join(home, 'agents', agentId, 'workspace'),
    prepare: (agentId) => path.join(home, 'agents', agentId, 'workspace'),
    all: async () => [],
  });
  t.after(() => hosted.plugin.dispose());
  const seated = await hosted.tool('browser.screenshot').execute(
    { url: 'https://example.com/' },
    sessionFor('s', 'ava'),
  ) as JsonObject;
  assert.ok(String(seated.file).startsWith(path.join(home, 'agents', 'ava', 'workspace', 'screenshots') + path.sep), String(seated.file));
});

test('every tool carries the risk the manifest declares, acting included', async () => {
  const manifest = (await import('../package.json', { with: { type: 'json' } })).default as {
    stratus: { contributes: { tools: Array<{ name: string; risk: string }> } };
  };
  const recorder = emptyRecorder();
  const { plugin, tools } = await pluginWith({}, recorder);
  await plugin.dispose();

  assert.deepEqual(
    tools.list().map((tool) => [tool.name, tool.risk]),
    manifest.stratus.contributes.tools.map((entry) => [entry.name, entry.risk]),
  );
  // `gated`, and judged per site from here on. The manifest is the loader's
  // view of the same fact, so a risk lowered in one and not the other is a
  // tool an operator was told one thing about and got another.
  assert.equal(tools.get('browser.act')?.risk, 'gated');
});

test('the plugin is torn down through the hook a host actually calls', async () => {
  const recorder = emptyRecorder();
  const { plugin, tool } = await pluginWith({ allowedHosts: ['example.com'] }, recorder);

  await tool('browser.goto').execute({ url: 'https://example.com/' }, sessionFor('s'));
  assert.equal(recorder.launches, 1);

  // `dispose` is the kernel's teardown hook, and the only one the gateway
  // and the CLI call. A plugin that named its cleanup anything else would
  // leave a Chromium and a listening proxy behind every shutdown — and a
  // `stratus run` that never exits.
  assert.equal(typeof (plugin as { dispose?: unknown }).dispose, 'function');
  await plugin.dispose();
  assert.equal(recorder.closedContexts, 1);
  assert.equal(recorder.closedBrowsers, 1);
});

test('an agent whose policy is narrower than the default gets a browser that enforces it', async (t) => {
  const recorder = emptyRecorder();
  // A permissive default, and one agent locked down under it — the shape an
  // operator writes to exempt everyone but Ava, or to exempt only Ava.
  const { plugin, tool } = await pluginWith(
    { allowPrivateAddresses: true, agents: { ava: { allowPrivateAddresses: false } } },
    recorder,
  );
  t.after(() => plugin.dispose());

  await tool('browser.goto').execute({ url: 'https://example.com/' }, sessionFor('juno-1', 'juno'));
  await tool('browser.goto').execute({ url: 'https://example.com/' }, sessionFor('ava-1', 'ava'));

  // Two browsers, because a proxy is chosen when Chromium launches: a
  // context inside the permissive browser could not have enforced Ava's
  // narrower policy, and interception cannot narrow a hostname without
  // re-opening the rebinding race the proxy closes.
  assert.equal(recorder.launches, 2);

  // Ava's own policy is what refuses hers, at her browser's proxy.
  await assert.rejects(
    () => tool('browser.goto').execute({ url: 'http://169.254.169.254/' }, sessionFor('ava-1', 'ava')),
    /link-local/,
  );
  // And the permissive agent still has what the default granted: the two
  // are enforced separately rather than one winning.
  const permitted = await tool('browser.goto').execute(
    { url: 'http://169.254.169.254/' },
    sessionFor('juno-1', 'juno'),
  ) as JsonObject;
  assert.equal(permitted.url, 'http://169.254.169.254/');

  // A third agent with no entry shares the default's browser rather than
  // launching a third.
  await tool('browser.goto').execute({ url: 'https://example.com/' }, sessionFor('rex-1', 'rex'));
  assert.equal(recorder.launches, 2);
});

test('a refusal is reported once, to the conversation whose page was browsing, and not to one that began later', async (t) => {
  const recorder = emptyRecorder();
  const { plugin, tool } = await pluginWith({ allowedHosts: ['example.com'] }, recorder);
  t.after(() => plugin.dispose());

  await tool('browser.goto').execute({ url: 'https://example.com/' }, sessionFor('first'));
  const proxy = new URL(recorder.contextProxyUrls[0]!);
  // What the page does when a script on it fetches a local address: the
  // request reaches the proxy, and the proxy refuses it.
  const through = (): Promise<number> =>
    new Promise((resolve, reject) => {
      const request = http.request(
        { host: proxy.hostname, port: Number(proxy.port), method: 'GET', path: 'http://localhost:1/health' },
        (response) => {
          response.resume();
          response.on('end', () => resolve(response.statusCode ?? 0));
        },
      );
      request.on('error', reject);
      request.end();
    });
  assert.equal(await through(), 403);

  // Every result reports, the act included — the next result is the next
  // result, whichever tool produced it.
  const reported = await tool('browser.act').execute({ action: 'click', selector: '#go' }, sessionFor('first')) as JsonObject;
  assert.match(String((reported.blockedRequests as string[])[0]), /localhost/);
  const again = await tool('browser.read').execute({}, sessionFor('first')) as JsonObject;
  assert.equal(again.blockedRequests, undefined, 'a refusal is reported once');

  // A conversation that began after the refusal was never browsing when it
  // happened, and is told nothing about it.
  await tool('browser.goto').execute({ url: 'https://example.com/' }, sessionFor('later'));
  const later = await tool('browser.read').execute({}, sessionFor('later')) as JsonObject;
  assert.equal(later.blockedRequests, undefined);
});

test('a refusal in one conversation is never reported to another under the same policy', async (t) => {
  const recorder = emptyRecorder();
  const { plugin, tool } = await pluginWith({ allowedHosts: ['example.com'] }, recorder);
  t.after(() => plugin.dispose());

  // Two conversations, one policy, one browser — and a proxy each.
  await tool('browser.goto').execute({ url: 'https://example.com/' }, sessionFor('one'));
  await tool('browser.goto').execute({ url: 'https://example.com/' }, sessionFor('two'));
  assert.equal(recorder.launches, 1);
  assert.equal(new Set(recorder.contextProxyUrls).size, 2, 'each context browses through its own proxy');

  // A page in the first conversation is refused a local address, with the
  // whole URL in the reason — which is what must stay out of the second.
  const proxy = new URL(recorder.contextProxyUrls[0]!);
  await new Promise<void>((resolve, reject) => {
    const request = http.request(
      { host: proxy.hostname, port: Number(proxy.port), method: 'GET', path: 'http://127.0.0.1:1/secret?token=abc' },
      (response) => {
        response.resume();
        response.on('end', () => resolve());
      },
    );
    request.on('error', reject);
    request.end();
  });

  const other = await tool('browser.read').execute({}, sessionFor('two')) as JsonObject;
  assert.equal(other.blockedRequests, undefined, 'the other conversation is told nothing');
  const own = await tool('browser.read').execute({}, sessionFor('one')) as JsonObject;
  assert.match(String((own.blockedRequests as string[])[0]), /token=abc/);
});

test('a refusal survives a call that fails after it, and is reported by the next one', async (t) => {
  // The refusal list is emptied by reading it. A `title()` that throws
  // after the drain would take the refusals with it, and no result would
  // ever carry them — so nothing is drained until the result is certain.
  const recorder = emptyRecorder();
  let titles = 0;
  const tools = new ToolRegistry();
  const plugin = createBrowserPlugin(
    { allowedHosts: ['example.com'] },
    {
      driver: fakeDriver(recorder, {
        // The second call is the one that fails, after the refusal below.
        title: () => (titles++ === 1 ? Promise.reject(new Error('Target page, context or browser has been closed')) : Promise.resolve('Example Domain')),
      }),
    },
  );
  await plugin.setup({ bus: { emit: async () => undefined, subscribe: () => () => undefined } as never, tools });
  t.after(() => plugin.dispose());
  const goto = tools.get('browser.goto') as Tool;
  const session = sessionFor('kept');

  await goto.execute({ url: 'https://example.com/' }, session);

  // What the page was refused before the failing call.
  const proxy = new URL(recorder.contextProxyUrls[0]!);
  await new Promise<void>((resolve, reject) => {
    const request = http.request(
      { host: proxy.hostname, port: Number(proxy.port), method: 'GET', path: 'http://127.0.0.1:1/health' },
      (response) => {
        response.resume();
        response.on('end', () => resolve());
      },
    );
    request.on('error', reject);
    request.end();
  });

  await assert.rejects(goto.execute({ url: 'https://example.com/' }, session), /has been closed/);

  const next = await goto.execute({ url: 'https://example.com/' }, session) as JsonObject;
  assert.match(String((next.blockedRequests as string[])[0]), /127\.0\.0\.1/);
});

test('one agent’s blocked requests are not reported to another', async (t) => {
  const recorder = emptyRecorder();
  const { plugin, tool } = await pluginWith({ allowedHosts: ['example.com'] }, recorder);
  t.after(() => plugin.dispose());

  await tool('browser.goto').execute({ url: 'https://example.com/' }, sessionFor('ava-session', 'ava'));
  await tool('browser.goto').execute({ url: 'https://example.com/' }, sessionFor('juno-session', 'juno'));

  const [avaRoute, junoRoute] = recorder.routes;
  assert.ok(avaRoute && junoRoute, 'both pages were routed');

  const routeFor = (url: string): RouteLike => ({
    request: () => ({ url: () => url }),
    async abort() {},
    async continue() {},
  });
  // Ava's page asks for something with a secret in it and is refused.
  await avaRoute(routeFor('file:///home/ada/.stratus/credentials.json?token=ava-secret'));

  const ava = await tool('browser.read').execute({}, sessionFor('ava-session', 'ava')) as JsonObject;
  assert.match(String((ava.blockedRequests as string[])[0]), /ava-secret/);

  // Juno's page was refused nothing, and must not be handed Ava's URL —
  // the contexts are isolated, and a report assembled process-wide would
  // hand back exactly what that isolation exists to prevent.
  const juno = await tool('browser.read').execute({}, sessionFor('juno-session', 'juno')) as JsonObject;
  assert.equal(juno.blockedRequests, undefined);
});

test('the idle sweep runs on its own timer, not only when a caller asks for it', async (t) => {
  // A mocked clock rather than a slept-through one: this asserts that the
  // pool schedules the sweep, and a test that waited for a real interval
  // would be racing the machine it runs on.
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 0 });

  const recorder = emptyRecorder();
  const { plugin, tool } = await pluginWith({ allowedHosts: ['example.com'], idleMs: 60_000 }, recorder);
  t.after(() => plugin.dispose());

  await tool('browser.goto').execute({ url: 'https://example.com/' }, sessionFor('quiet'));
  assert.equal(recorder.launches, 1);
  assert.equal(recorder.closedContexts, 0);

  // Nobody calls sweepIdle here. `idleMs` has to mean something on its own,
  // or it is a setting that reads as a promise the daemon never keeps.
  t.mock.timers.tick(60_000);
  await new Promise((resolve) => {
    setImmediate(resolve);
  });

  assert.equal(recorder.closedContexts, 1, 'the idle context was closed by the timer');
  assert.equal(recorder.closedBrowsers, 1, 'and the browser went with its last conversation');
});

test('the context cap holds when a burst of conversations starts at once', async (t) => {
  const recorder = emptyRecorder();
  const { plugin, tool } = await pluginWith({ allowedHosts: ['example.com'], maxContexts: 2 }, recorder);
  t.after(() => plugin.dispose());

  // Creating a context yields — a real driver talks to a browser — which is
  // what makes an unserialized check-then-create wrong: every call in the
  // burst sees room before any of them has taken it.

  await Promise.all(
    ['one', 'two', 'three', 'four', 'five'].map((name) =>
      tool('browser.goto').execute({ url: 'https://example.com/' }, sessionFor(name))),
  );

  // Five conversations, a cap of two: three contexts were evicted as they
  // went, and at no point were more than two open.
  assert.equal(recorder.contexts, 5);
  assert.equal(recorder.closedContexts, 3);
  assert.equal(recorder.contexts - recorder.closedContexts, 2);
});

test('a context that never got a page is closed, and a browser nobody holds goes with it', async (t) => {
  const recorder = emptyRecorder();
  // Chromium dying during page initialization: `newContext` succeeded,
  // `newPage` did not.
  const driver: BrowserDriver = {
    async launch() {
      recorder.launches += 1;
      return {
        async newContext() {
          recorder.contexts += 1;
          return {
            async newPage() {
              throw new Error('Target page, context or browser has been closed');
            },
            async close() {
              recorder.closedContexts += 1;
            },
          };
        },
        async close() {
          recorder.closedBrowsers += 1;
        },
      };
    },
  };

  const tools = new ToolRegistry();
  const plugin = createBrowserPlugin({ allowedHosts: ['example.com'] }, { driver });
  await plugin.setup({ bus: { emit: async () => undefined, subscribe: () => () => undefined } as never, tools });
  t.after(() => plugin.dispose());

  await assert.rejects(
    () => (tools.get('browser.goto') as Tool).execute({ url: 'https://example.com/' }, sessionFor('s')),
    /has been closed/,
  );

  // Neither is tracked anywhere the idle sweep or shutdown would find, so
  // this is the only place they can be released.
  assert.equal(recorder.closedContexts, 1);
  assert.equal(recorder.closedBrowsers, 1);

  // And the dead browser is not handed to the next caller.
  await assert.rejects(
    () => (tools.get('browser.goto') as Tool).execute({ url: 'https://example.com/' }, sessionFor('t')),
    /has been closed/,
  );
  assert.equal(recorder.launches, 2);
});

test('the origin browser.act is judged by comes from the page, never from the call', async (t) => {
  const recorder = emptyRecorder();
  const { plugin, tool } = await pluginWith({ allowedHosts: ['example.com', 'other.example.com'] }, recorder);
  t.after(() => plugin.dispose());
  const act = tool('browser.act');
  const session = sessionFor('acting');

  // Before anything is navigated to there is no page, so there is no origin
  // and no scope can cover the call. Asking must not open one either: this
  // runs while the call is still being *judged*, and a lookup that launched
  // a browser would start one for a call about to be refused.
  assert.equal(act.originFor?.(session, {}), undefined);
  assert.equal(recorder.launches, 0);

  await tool('browser.goto').execute({ url: 'https://example.com/reports/17?token=abc' }, session);
  // The origin of where it is, not the URL: a grant an operator reads as
  // "may act on example.com" must not carry a path or a query with it.
  assert.equal(act.originFor?.(session, {}), 'https://example.com');

  // It follows the page. A conversation that navigates elsewhere is judged
  // against where it now is, so a grant for one site does not travel.
  await tool('browser.goto').execute({ url: 'https://other.example.com/' }, session);
  assert.equal(act.originFor?.(session, {}), 'https://other.example.com');

  // And it is that conversation's page. Contexts are per conversation, and
  // so is the question of where a click would land.
  assert.equal(act.originFor?.(sessionFor('elsewhere'), {}), undefined);

  // A context the idle sweep has closed leaves no origin behind, rather
  // than the last one it happened to be on.
  await plugin.sweepIdle(Date.now() + 10 * 60_000);
  assert.equal(act.originFor?.(session, {}), undefined);
});

test('browser.act does not click a page that moved while its context was being opened', async (t) => {
  // Opening the page is not free — this can launch Chromium and build a
  // context — and it happens after the kernel's dispatch check. So the
  // action checks once more, at the last point anything in this process
  // can look before Playwright takes over.
  const recorder = emptyRecorder();
  const { plugin, tool } = await pluginWith({ allowedHosts: ['example.com', 'other.example.com'] }, recorder);
  t.after(() => plugin.dispose());
  const act = tool('browser.act');
  const session = sessionFor('drifting');

  await tool('browser.goto').execute({ url: 'https://example.com/reports' }, session);
  // What the kernel does immediately before dispatch: ask where the call
  // is being judged.
  assert.equal(act.originFor?.(session, {}), 'https://example.com');
  // ...and the page moves before the action opens it.
  await tool('browser.goto').execute({ url: 'https://other.example.com/' }, session);

  await assert.rejects(
    () => act.execute({ action: 'click', selector: '#submit' }, session),
    /was on https:\/\/example\.com when the call was approved and is on https:\/\/other\.example\.com now/,
  );

  // The steady case still works, and a call nobody judged is executed as
  // before rather than refused.
  assert.deepEqual(
    await act.execute({ action: 'click', selector: '#submit' }, session) as JsonObject,
    {
      action: 'click',
      selector: '#submit',
      url: 'https://other.example.com/',
      title: 'Example Domain',
    },
  );
});

test('the recorded origin is bounded: nothing kept for a page with none, and dropped when one is evicted', async (t) => {
  // `originFor` is a getter that writes, which is deliberate — but it runs
  // on every call the kernel judges, including ones that are then denied
  // and never execute. What it keeps has to be bounded by the contexts
  // that exist, or a long-lived daemon accumulates an entry per session.
  const recorder = emptyRecorder();
  const { plugin, tool } = await pluginWith({ allowedHosts: ['example.com'] }, recorder);
  t.after(() => plugin.dispose());
  const act = tool('browser.act');
  const session = sessionFor('bounded');

  // A conversation with no page records nothing at all.
  assert.equal(act.originFor?.(session, {}), undefined);
  await tool('browser.goto').execute({ url: 'https://example.com/' }, session);
  assert.equal(act.originFor?.(session, {}), 'https://example.com');

  // The sweep takes the context, so the next judgement is "no page" — and
  // the action executes against a fresh page that is also no page, which
  // agrees.
  await plugin.sweepIdle(Date.now() + 10 * 60_000);
  assert.equal(act.originFor?.(session, {}), undefined);
  const result = await act.execute({ action: 'click', selector: '#submit' }, session) as JsonObject;
  assert.equal(result.action, 'click');
});

test('a call judged on no page at all is still refused if one appears before it acts', async (t) => {
  // "Judged with no origin" and "never judged" are different facts, and
  // letting an absent entry stand for both skipped the check for exactly
  // the originless case: a page acquiring an origin between the judgement
  // and the action would be clicked on having been shown to nobody.
  const recorder = emptyRecorder();
  const { plugin, tool } = await pluginWith({ allowedHosts: ['example.com'] }, recorder);
  t.after(() => plugin.dispose());
  const act = tool('browser.act');
  const session = sessionFor('appearing');

  // What the kernel asks before dispatch, on a conversation that has never
  // navigated: no origin.
  assert.equal(act.originFor?.(session, {}), undefined);
  // ...and a page arrives before the action opens it.
  await tool('browser.goto').execute({ url: 'https://example.com/' }, session);

  await assert.rejects(
    () => act.execute({ action: 'click', selector: '#submit' }, session),
    /was on a page with no origin when the call was approved and is on https:\/\/example\.com now/,
  );

  // And a call nobody judged at all still runs: an absent entry means the
  // host's runner never asked, which is not the same as a judgement.
  const unjudged = sessionFor('unjudged');
  await tool('browser.goto').execute({ url: 'https://example.com/' }, unjudged);
  const result = await act.execute({ action: 'click', selector: '#submit' }, unjudged) as JsonObject;
  assert.equal(result.action, 'click');
});

test('a screenshot is handed to the model as an image, and the result says whether it was', async (t) => {
  const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'stratus-shots-'));
  const { plugin, tool } = await pluginWith({ allowedHosts: ['example.com'], workspaceRoot }, emptyRecorder());
  t.after(() => plugin.dispose());

  const attached: Array<{ mediaType: string; data: string; name?: string }> = [];
  const shown = await tool('browser.screenshot').execute(
    { url: 'https://example.com/' },
    sessionFor('s', 'ava'),
    { attachImage: (image) => attached.push(image) },
  ) as JsonObject;
  assert.deepEqual(shown.image, { shown: true });
  assert.equal(attached.length, 1);
  assert.equal(attached[0]?.mediaType, 'image/png');
  assert.equal(attached[0]?.data, Buffer.from('png').toString('base64'));
  assert.equal(attached[0]?.name, path.basename(String(shown.file)));

  // A refusal from the sink is the result's to report, never a failed call.
  const refused = await tool('browser.screenshot').execute(
    { url: 'https://example.com/' },
    sessionFor('s', 'ava'),
    { attachImage: () => { throw new Error('The bytes are not a complete image/png image.'); } },
  ) as JsonObject;
  assert.deepEqual(refused.image, { shown: false, reason: 'The bytes are not a complete image/png image.' });

  const noSink = await tool('browser.screenshot').execute({ url: 'https://example.com/' }, sessionFor('s', 'ava')) as JsonObject;
  assert.equal((noSink.image as JsonObject).shown, false);
});

test('a screenshot never writes through a link at its name, and lands beside it as a file of its own', async (t) => {
  // The daemon writes the screenshot, and no sandbox holds the daemon,
  // into the agent's workspace, where the agent's shell can make links. A
  // write that followed one would put PNG bytes over whatever it reached:
  // the credential store, say.
  const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'stratus-shots-'));
  const elsewhere = await mkdtemp(path.join(os.tmpdir(), 'stratus-victim-'));
  const victim = path.join(elsewhere, 'credentials.json');
  await writeFile(victim, 'the credential store');
  const shots = path.join(workspaceRoot, 'ava', 'screenshots');
  await mkdir(shots, { recursive: true });

  // Faithful to Playwright, which writes to a path it is given and follows
  // a link there; one is put at that path first, as a shell could.
  const recorder = emptyRecorder();
  const tools = new ToolRegistry();
  const at = Date.parse('2026-12-06T09:30:00.000Z');
  const plugin = createBrowserPlugin({ allowedHosts: ['example.com'], workspaceRoot }, {
    now: () => at,
    driver: fakeDriver(recorder, {
      async screenshot(options) {
        const bytes = Buffer.from('png');
        if (options.path) {
          await symlink(victim, options.path);
          await writeFile(options.path, bytes);
        }
        return bytes;
      },
    }),
  });
  t.after(() => plugin.dispose());
  await plugin.setup({ bus: { emit: async () => undefined, subscribe: () => () => undefined } as never, tools });
  const screenshot = tools.get('browser.screenshot') as Tool;

  const first = await screenshot.execute({ url: 'https://example.com/' }, sessionFor('s', 'ava')) as JsonObject;
  assert.equal(await readFile(victim, 'utf8'), 'the credential store');
  assert.ok((await lstat(String(first.file))).isFile(), `${String(first.file)} is not a file of its own`);
  assert.equal(await readFile(String(first.file), 'utf8'), 'png');

  // And a link already at the name it would take: it takes the next one.
  const planned = path.join(shots, '2026-12-06T09-30-00-000Z.png');
  await rm(planned, { force: true });
  await symlink(victim, planned);
  const second = await screenshot.execute({ url: 'https://example.com/' }, sessionFor('s', 'ava')) as JsonObject;
  assert.equal(await readFile(victim, 'utf8'), 'the credential store');
  assert.notEqual(second.file, planned);
  assert.equal(path.dirname(String(second.file)), shots);
  assert.ok((await lstat(String(second.file))).isFile());
});
