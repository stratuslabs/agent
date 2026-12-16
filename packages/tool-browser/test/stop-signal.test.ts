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
 * in a real browser through the plugin, and on the stop signal named by
 * STOP_SIGNAL it drains for a second, reads the page it still has open (the
 * work a turn finishing during the drain does), then disposes the plugin
 * and exits 0. Inline rather than a file under test/, which the runner
 * would start as a test of its own and wait on forever.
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
  'process.on(process.env.STOP_SIGNAL, () => {',
  '  if (stopping) return;',
  '  stopping = true;',
  "  process.stdout.write('draining\\n');",
  '  setTimeout(async () => {',
  "    const read = await tools.get('browser.read').execute({}, session).catch((error) => ({ error: String(error) }));",
  "    process.stdout.write(`read during the drain: ${JSON.stringify(read)}\\n`);",
  "    await plugin.dispose();",
  "    server.close();",
  "    process.stdout.write('drained\\n');",
  '    process.exit(0);',
  '  }, 1000);',
  '});',
  "await tools.get('browser.goto').execute({ url: `http://localhost:${server.address().port}/` }, session);",
  "process.stdout.write('page open\\n');",
  'setInterval(() => undefined, 60000);',
].join('\n');

test('the driver leaves every stop signal to the host', async () => {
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

  // Playwright's default installs process-wide handlers. On SIGINT it
  // closes its browsers and then exits the process with 130, cutting short
  // whatever stop the host was running. On SIGTERM and SIGHUP it closes
  // them the moment the signal lands: a daemon draining its turns had their
  // pages taken away under them, and a host with no handler of its own no
  // longer ended at all, since Node's default exit gives way to any
  // listener. The host closes the browser when it disposes the plugin, at
  // the end of its own stop.
  assert.equal(launches[0]?.handleSIGINT, false);
  assert.equal(launches[0]?.handleSIGTERM, false);
  assert.equal(launches[0]?.handleSIGHUP, false);
});

for (const [stopSignal, what] of [['SIGINT', 'Ctrl+C'], ['SIGTERM', "a service manager's stop"], ['SIGHUP', 'a hangup']] as const) {
  test(`with a real browser open, ${what} runs the host's own stop to the end, the page still open during it`, { skip: process.platform === 'win32', timeout: 90_000 }, async (t) => {
    const host = spawn(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', stopSignalHost],
      { cwd: packageDir, env: { ...process.env, STOP_SIGNAL: stopSignal }, stdio: ['ignore', 'pipe', 'pipe'] },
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

    host.kill(stopSignal);
    const [code, signal] = await closed;

    // Exit 130 with no "drained" is Playwright's SIGINT handler ending the
    // process a moment after the stop began.
    assert.deepEqual([code, signal], [0, null], `the host's stop was cut short:\n${output}`);
    assert.match(output, /draining\n[\s\S]*drained\n/);
    // A blank page (about:blank, no text) or a closed-browser error is
    // Playwright's SIGTERM or SIGHUP handler closing the browser as the
    // stop began, under the work the drain was there to let finish.
    assert.match(output, /read during the drain: [^\n]*"text":"open"/, `the page was gone during the drain:\n${output}`);
  });
}
