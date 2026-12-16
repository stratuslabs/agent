import test from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';

import { startApi } from './harness.ts';

/**
 * Request targets Node's HTTP parser passes on but the WHATWG URL parser
 * refuses. A browser sends the first one itself: it keeps `//%` as the path
 * of `ws://127.0.0.1:<port>//%`, with the loopback `Host` the API allows.
 */
const UNREADABLE_TARGETS = ['//%', '//[', 'http://['];

/**
 * One raw HTTP/1.1 exchange, answered with the status line and the body.
 * Bounded: an upgrade listener that throws leaves the socket open with no
 * answer, so the client gives up after 5 s and the test fails on the empty
 * status line instead of hanging (and the API can still stop).
 */
const exchange = (port: number, head: string): Promise<{ statusLine: string; body: string }> =>
  new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(head));
    socket.setTimeout(5_000, () => socket.destroy());
    let received = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => { received += chunk; });
    socket.on('error', reject);
    socket.on('close', () => {
      const [headers = '', ...rest] = received.split('\r\n\r\n');
      resolve({ statusLine: headers.split('\r\n')[0] ?? '', body: rest.join('\r\n\r\n') });
    });
  });

const upgrade = (port: number, target: string, host: string | undefined): Promise<{ statusLine: string }> =>
  exchange(
    port,
    `GET ${target} HTTP/1.1\r\n${host === undefined ? '' : `Host: ${host}\r\n`}`
      + 'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n'
      + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
  );

test('a WebSocket upgrade whose path is not a URL is refused 400, and the daemon keeps answering', async () => {
  const harness = await startApi();
  try {
    const port = Number(new URL(harness.url).port);
    for (const target of UNREADABLE_TARGETS) {
      for (const host of [`127.0.0.1:${port}`, undefined]) {
        const reply = await upgrade(port, target, host);
        assert.equal(reply.statusLine, 'HTTP/1.1 400 Bad Request', `upgrade for ${target} ${host ? 'with' : 'without'} a Host`);
      }
    }
    const live = await harness.call('/api/v1/livez', { auth: 'none' });
    assert.equal(live.status, 200, 'the daemon is still up');
    // The stream itself still opens: only the unreadable target was refused.
    const stream = await upgrade(port, '/api/v1/events', `127.0.0.1:${port}`);
    assert.equal(stream.statusLine, 'HTTP/1.1 401 Unauthorized');
  } finally {
    await harness.stop();
  }
});

test('a request whose path is not a URL is a 400 that says so, not a 500', async () => {
  const harness = await startApi();
  try {
    const port = Number(new URL(harness.url).port);
    for (const target of UNREADABLE_TARGETS) {
      const reply = await exchange(port, `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
      assert.equal(reply.statusLine, 'HTTP/1.1 400 Bad Request', `request for ${target}`);
      const body = JSON.parse(reply.body) as { error: { code: string; message: string } };
      assert.equal(body.error.code, 'invalid_url');
      assert.match(body.error.message, /not a valid URL path/);
    }
    // A foreign Host is still refused first, whatever the path.
    const foreign = await exchange(port, 'GET //% HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n');
    assert.equal(foreign.statusLine, 'HTTP/1.1 403 Forbidden');
  } finally {
    await harness.stop();
  }
});
