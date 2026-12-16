import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { OptionalModuleHost } from '@stratusagent/plugins';

import { createPlaywrightDriver, type BrowserLike } from '../src/index.ts';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * A host that owns its stop, the way `stratus serve` does: it opens a page
 * in a real browser through the plugin, and on SIGINT it drains for a
 * second (in-flight work finishes), then disposes the plugin and exits 0.
 * Inline rather than a file under test/, which the runner would start as a
 * test of its own and wait on forever.
 */
const stopSignalHost = [
  "import http from 'node:http';",
  "import { ToolRegistry } from '@stratusagent/core';",
  `import { createBrowserPlugin } from ${JSON.stringify(path.join(packageDir, 'src', 'index.ts'))};`,
  `import { launchable } from ${JSON.stringify(path.join(packageDir, 'test', 'real-browser.ts'))};`,
  'const settings = await launchable();',
  "if (settings === undefined) { process.stdout.write('no browser\\n'); process.exit(0); }",
  "const server = http.createServer((request, response) => { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<p>open</p>'); });",
  "await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));",
  "const plugin = createBrowserPlugin({ ...settings, chromiumSandbox: false, allowedHosts: ['localhost'] });",
  'const tools = new ToolRegistry();',
  'await plugin.setup({ bus: { emit: async () => undefined, subscribe: () => () => undefined }, tools });',
  'const now = new Date().toISOString();',
  "const session = { id: 'host', agent: { id: 'ava', name: 'Ava' }, status: 'running', messages: [], createdAt: now, updatedAt: now };",
  'let stopping = false;',
  "process.on('SIGINT', () => {",
  '  if (stopping) return;',
  '  stopping = true;',
  "  process.stdout.write('draining\\n');",
  "  setTimeout(() => void plugin.dispose().then(() => { server.close(); process.stdout.write('drained\\n'); process.exit(0); }), 1000);",
  '});',
  "await tools.get('browser.goto').execute({ url: `http://localhost:${server.address().port}/` }, session);",
  "process.stdout.write('page open\\n');",
  'setInterval(() => undefined, 60000);',
].join('\n');

test("the driver leaves Ctrl+C to the host instead of Playwright's exit", async () => {
  const launches: Array<Record<string, unknown>> = [];
  const host: OptionalModuleHost = {
    resolve: () => 'playwright-core',
    import: async () => ({
      chromium: {
        async launch(options: Record<string, unknown>): Promise<BrowserLike> {
          launches.push(options);
          return { newContext: async () => { throw new Error('not used'); }, close: async () => undefined };
        },
      },
    }),
  };
  const driver = createPlaywrightDriver(host, { sandboxRefusal: async () => undefined });

  await driver.launch({ headless: true, proxy: { server: 'http://127.0.0.1:1', bypass: '<-loopback>' } });

  // Playwright's default installs a process-wide SIGINT handler that closes
  // its browsers and then exits the process with 130, cutting short
  // whatever stop the host was running.
  assert.equal(launches[0]?.handleSIGINT, false);
  // Its SIGTERM and SIGHUP handlers only close the browser and never end
  // the process. They stay: a host that dies by a signal it has no handler
  // for would otherwise leave Chromium running.
  assert.equal('handleSIGTERM' in launches[0]!, false);
  assert.equal('handleSIGHUP' in launches[0]!, false);
});

test("with a real browser open, Ctrl+C runs the host's own stop to the end", { skip: process.platform === 'win32', timeout: 90_000 }, async (t) => {
  const host = spawn(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', stopSignalHost],
    { cwd: packageDir, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let output = '';
  host.stdout.on('data', (chunk) => { output += chunk.toString(); });
  host.stderr.on('data', (chunk) => { output += chunk.toString(); });
  const closed = once(host, 'close') as Promise<[number | null, NodeJS.Signals | null]>;
  t.after(() => { host.kill('SIGKILL'); });

  const deadline = Date.now() + 30_000;
  while (!/page open|no browser/.test(output) && host.exitCode === null && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (output.includes('no browser')) {
    t.skip('no Chromium or Chrome to open a page in');
    await closed;
    return;
  }
  assert.match(output, /page open/, `the page never opened:\n${output}`);

  host.kill('SIGINT');
  const [code, signal] = await closed;

  // Exit 130 with no "drained" is Playwright's own handler ending the
  // process a moment after the stop began.
  assert.deepEqual([code, signal], [0, null], `the host's stop was cut short:\n${output}`);
  assert.match(output, /draining\n[\s\S]*drained\n/);
});
