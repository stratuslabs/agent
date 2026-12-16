import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { ToolRegistry, type JsonObject, type Session, type Tool } from '@stratusagent/core';

import { createBrowserPlugin, type BrowserDriver } from '../src/index.ts';
import { launchable } from './real-browser.ts';

const sessionFor = (id: string): Session => ({
  id,
  agent: { id: 'ava', name: 'ava' },
  status: 'running',
  messages: [],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});

/**
 * A page whose click and fill wait, as Playwright's do, for an element that
 * is not there yet. `show()` puts it there: every action still waiting
 * lands. Closing the context ends the wait the way Playwright does, with a
 * rejection, and an action whose context is gone never lands.
 */
interface Stage {
  /** Every action the tool asked the page for. */
  asked: string[];
  /** The actions that took effect. */
  landed: string[];
  contexts: number;
  closedContexts: number;
  show(): void;
}

const stagedDriver = (stage: Stage): BrowserDriver => {
  const shows: Array<() => void> = [];
  stage.show = () => shows.forEach((show) => show());
  return {
    async launch() {
      return {
        async newContext() {
          stage.contexts += 1;
          let closed = false;
          const waiting: Array<{ what: string; resolve(): void; reject(error: Error): void }> = [];
          shows.push(() => {
            if (closed) {
              return;
            }
            for (const action of waiting.splice(0)) {
              stage.landed.push(action.what);
              action.resolve();
            }
          });
          const waitFor = (what: string): Promise<void> => new Promise<void>((resolve, reject) => {
            stage.asked.push(what);
            waiting.push({ what, resolve, reject });
          });
          return {
            async newPage() {
              let current = 'about:blank';
              return {
                async goto(url: string) {
                  current = url;
                  return { status: () => 200 };
                },
                url: () => current,
                async title() {
                  return 'Shop';
                },
                async content() {
                  return '';
                },
                async evaluate() {
                  return '';
                },
                async screenshot() {
                  return Buffer.from('png');
                },
                click: (selector: string) => waitFor(`click ${selector}`),
                fill: (selector: string, value: string) => waitFor(`type ${value} into ${selector}`),
                async route() {},
                async close() {},
              };
            },
            async close() {
              stage.closedContexts += 1;
              closed = true;
              for (const action of waiting.splice(0)) {
                action.reject(new Error('Target page, context or browser has been closed'));
              }
            },
          };
        },
        async close() {},
      };
    },
  };
};

const staged = async () => {
  const stage: Stage = { asked: [], landed: [], contexts: 0, closedContexts: 0, show: () => undefined };
  const tools = new ToolRegistry();
  const plugin = createBrowserPlugin({ allowedHosts: ['shop.example'] }, { driver: stagedDriver(stage) });
  await plugin.setup({ bus: { emit: async () => undefined, subscribe: () => () => undefined } as never, tools });
  return { stage, plugin, tool: (name: string) => tools.get(name) as Tool };
};

const settledWithin = <T>(work: Promise<T>, ms: number): Promise<T | 'still waiting'> =>
  Promise.race([work, new Promise<'still waiting'>((resolve) => setTimeout(() => resolve('still waiting'), ms))]);

for (const [action, input, what] of [
  ['click', { action: 'click', selector: '#place-order' }, 'click #place-order'],
  ['type', { action: 'type', selector: '#note', value: 'ship it' }, 'type ship it into #note'],
] as const) {
  test(`a turn stopped while browser.act waits to ${action} ends the call, and the ${action} never lands`, async (t) => {
    // The element isn't there yet, so the action waits for it (Playwright
    // waits up to the navigation timeout). A stop has to reach that wait:
    // left running, it lands whenever the element shows up, after the
    // person said stop and after the runner reported the call left behind.
    const { stage, plugin, tool } = await staged();
    t.after(() => plugin.dispose());
    const session = sessionFor(`stopped-${action}`);
    await tool('browser.goto').execute({ url: 'https://shop.example/cart' }, session);

    const stop = new AbortController();
    const acting = tool('browser.act').execute(input, session, { signal: stop.signal });
    // The action is waiting on the page before the stop arrives.
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(stage.asked, [what]);
    stop.abort();

    const outcome = await settledWithin(acting.then(() => 'answered', (error: Error) => error.message), 1_000);
    assert.match(String(outcome), /turn was stopped/, 'the call ends when the turn stops, not when the element appears');
    assert.equal(stage.closedContexts, 1, "the conversation's page was closed, which is what ends Playwright's wait");

    stage.show();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(stage.landed, [], 'nothing lands after the stop');

    // The next call opens a fresh page and works as usual.
    await tool('browser.goto').execute({ url: 'https://shop.example/cart' }, session);
    assert.equal(stage.contexts, 2);
  });
}

test('browser.act on a turn already stopped clicks nothing and leaves the page open', async (t) => {
  // Opening the page can take seconds (a Chromium launch), and the stop
  // may arrive in them. Nothing has been asked of the page yet, so there is
  // nothing to close: the action just doesn't start.
  const { stage, plugin, tool } = await staged();
  t.after(() => plugin.dispose());
  const session = sessionFor('already-stopped');
  await tool('browser.goto').execute({ url: 'https://shop.example/cart' }, session);

  const stop = new AbortController();
  stop.abort();
  const outcome = await settledWithin(
    tool('browser.act').execute({ action: 'click', selector: '#place-order' }, session, { signal: stop.signal })
      .then(() => 'answered', (error: Error) => error.message),
    1_000,
  );
  assert.match(String(outcome), /turn was stopped before browser\.act could click #place-order, so nothing was clicked/);
  assert.deepEqual(stage.asked, []);
  assert.equal(stage.closedContexts, 0);
});

test('browser.act that finishes before any stop answers as before and leaves no listener on the signal', async (t) => {
  const { stage, plugin, tool } = await staged();
  t.after(() => plugin.dispose());
  const session = sessionFor('finished');
  await tool('browser.goto').execute({ url: 'https://shop.example/cart' }, session);

  const turn = new AbortController();
  const acting = tool('browser.act').execute({ action: 'click', selector: '#place-order' }, session, { signal: turn.signal });
  await new Promise((resolve) => setTimeout(resolve, 20));
  stage.show();
  assert.deepEqual(await acting as JsonObject, {
    action: 'click',
    selector: '#place-order',
    url: 'https://shop.example/cart',
    title: 'Shop',
  });
  assert.deepEqual(stage.landed, ['click #place-order']);
  assert.equal(getEventListeners(turn.signal, 'abort').length, 0, 'a finished call stops listening for the turn');

  // A stop after the call answered changes nothing.
  turn.abort();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(stage.closedContexts, 0);
});

test('in a real browser, a click the turn was stopped before never reaches the page', async (t) => {
  const settings = await launchable();
  if (settings === undefined) {
    t.skip('no Chromium or Chrome to click in');
    return;
  }
  // The button appears a second after the page loads, so the click is
  // still waiting for it when the turn stops. If the click landed, the
  // page would ask the server for /clicked.
  const clicks: string[] = [];
  const server = http.createServer((request, response) => {
    if (request.url === '/clicked') {
      clicks.push(request.url);
      response.end('ok');
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(`<!doctype html><html><body><p>cart</p><script>
      setTimeout(() => {
        const button = document.createElement('button');
        button.id = 'place-order';
        button.textContent = 'Place order';
        button.onclick = () => fetch('/clicked');
        document.body.append(button);
      }, 1000);
    </script></body></html>`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as AddressInfo).port;

  const plugin = createBrowserPlugin({ ...settings, chromiumSandbox: false, allowedHosts: ['localhost'] });
  t.after(() => plugin.dispose());
  const tools = new ToolRegistry();
  await plugin.setup({ bus: { emit: async () => undefined, subscribe: () => () => undefined } as never, tools });
  const session = sessionFor('real-stop');
  await (tools.get('browser.goto') as Tool).execute({ url: `http://localhost:${port}/` }, session);

  const stop = new AbortController();
  setTimeout(() => stop.abort(), 200);
  await assert.rejects(
    () => (tools.get('browser.act') as Tool).execute({ action: 'click', selector: '#place-order' }, session, { signal: stop.signal }),
    /turn was stopped/,
  );
  // Past the moment the button appears, with room to spare.
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  assert.deepEqual(clicks, [], 'no click reached the page after the stop');
});
