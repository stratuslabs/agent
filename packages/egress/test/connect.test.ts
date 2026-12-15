import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import zlib from 'node:zlib';

import {
  chromiumProxyArgs,
  createEgressProxy,
  createPinnedLookup,
  requestThroughPolicy,
} from '../src/index.ts';

/** A server on loopback, standing in for everything an agent must not reach. */
const startInternalService = async (): Promise<{ port: number; close: () => Promise<void> }> => {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end(`internal service reached: ${request.url}`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

test('a name that resolves to loopback is refused at the connection, not just at the URL', async (t) => {
  const service = await startInternalService();
  t.after(() => service.close());

  // `localhost` passes every check a URL string can be given — it is not a
  // literal address, and its scheme is fine. It dies where it has to: at
  // the resolution the socket itself uses.
  await assert.rejects(
    () => requestThroughPolicy(`http://localhost:${service.port}/api/v1/credentials`),
    /Refusing to connect to localhost/,
  );

  // And the service really was reachable — otherwise the test above would
  // pass just as well against a port nothing is listening on.
  const allowed = await requestThroughPolicy(`http://localhost:${service.port}/health`, {
    policy: { allowedHosts: ['localhost'] },
  });
  assert.equal(allowed.status, 200);
  assert.match(allowed.body, /internal service reached: \/health/);
});

test('a response is cut off at the byte cap rather than read whole', async (t) => {
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('x'.repeat(50_000));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as AddressInfo).port;

  const response = await requestThroughPolicy(`http://localhost:${port}/big`, {
    policy: { allowedHosts: ['localhost'] },
    maxBytes: 1_000,
  });
  assert.equal(response.truncated, true);
  assert.ok(response.body.length < 50_000);
});

test('the byte cap counts UTF-8 bytes and cuts between characters, wherever the chunk that crosses it starts', async (t) => {
  // Each write is its own chunk on the way in (the server waits between
  // them), so the cap is crossed in the first chunk and in a later one.
  const serve = async (writes: string[]): Promise<number> => {
    const server = http.createServer(async (_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      for (const write of writes) {
        response.write(write);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    return (server.address() as AddressInfo).port;
  };
  const cases: Array<{ writes: string[]; maxBytes: number; expected: string }> = [
    // Two bytes a letter: 1,001 bytes hold 500 of them, not 1,001.
    { writes: ['\u00e9'.repeat(5_000)], maxBytes: 1_001, expected: '\u00e9'.repeat(500) },
    // Three bytes a character, and a cap they fill exactly.
    { writes: ['\u65e5'.repeat(1_000)], maxBytes: 99, expected: '\u65e5'.repeat(33) },
    // Four bytes and two UTF-16 units an emoji: nine bytes hold two, and
    // never the first half of a third.
    { writes: ['\u{1f600}'.repeat(100)], maxBytes: 9, expected: '\u{1f600}'.repeat(2) },
    // The bytes already read count against the cap.
    { writes: ['a'.repeat(7), '\u{1f600}'.repeat(100)], maxBytes: 13, expected: `${'a'.repeat(7)}\u{1f600}` },
    // Room for less than one character keeps none of it.
    { writes: ['a', '\u{1f600}'.repeat(10)], maxBytes: 4, expected: 'a' },
  ];
  for (const { writes, maxBytes, expected } of cases) {
    const port = await serve(writes);
    const response = await requestThroughPolicy(`http://localhost:${port}/text`, {
      policy: { allowedHosts: ['localhost'] },
      maxBytes,
    });
    assert.equal(response.truncated, true);
    assert.equal(response.body, expected, `cap ${maxBytes}`);
    assert.ok(Buffer.byteLength(response.body, 'utf8') <= maxBytes);
    assert.ok(response.body.isWellFormed());
  }
});

test('a body is read in the character set the page declares, and as UTF-8 when it declares none', async (t) => {
  const latin = (text: string): Buffer => Buffer.from(text, 'latin1');
  const of = (...values: number[]): Buffer => Buffer.from(values);
  // 日本語 in Shift_JIS, 한국어 in EUC-KR: what a browser shows for these bytes.
  const shiftJis = of(0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea);
  const eucKr = of(0xc7, 0xd1, 0xb1, 0xb9, 0xbe, 0xee);
  const cases: Array<{ name: string; type?: string; body: Buffer; maxBytes?: number; expected: string; truncated?: boolean }> = [
    // café ’ in windows-1252, named in the header.
    { name: 'header windows-1252', type: 'text/html; charset=windows-1252', body: Buffer.concat([latin('caf'), of(0xe9, 0x20, 0x92)]), expected: 'café ’' },
    // All of windows-1252's 0x80–0x9F, the range Node 22.16 and 24.0 read
    // as C1 controls; five bytes there have no character and stay as they are.
    {
      name: 'windows-1252 0x80-0x9f',
      type: 'text/plain; charset=windows-1252',
      body: Buffer.from(Array.from({ length: 32 }, (_, index) => 0x80 + index)),
      expected: '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ',
    },
    // ISO-8859-1, quoted and in capitals, reads as a browser reads it.
    { name: 'header iso-8859-1', type: 'text/plain; charset="ISO-8859-1"', body: Buffer.concat([latin('Gr'), of(0xfc, 0xdf), latin('e')]), expected: 'Grüße' },
    // Named only in the page, both ways a page names it.
    {
      name: 'meta http-equiv Shift_JIS',
      type: 'text/html',
      body: Buffer.concat([latin('<meta http-equiv="Content-Type" content="text/html; charset=Shift_JIS"><p>'), shiftJis]),
      expected: '<meta http-equiv="Content-Type" content="text/html; charset=Shift_JIS"><p>日本語',
    },
    { name: 'meta charset euc-kr', type: 'text/html', body: Buffer.concat([latin('<meta charset=euc-kr><p>'), eucKr]), expected: '<meta charset=euc-kr><p>한국어' },
    // The header outranks the page, as it does in a browser.
    { name: 'header over meta', type: 'text/html; charset=utf-8', body: Buffer.concat([latin('<meta charset="shift_jis">'), Buffer.from('é')]), expected: '<meta charset="shift_jis">é' },
    // A <meta> in plain text is just text.
    { name: 'meta in text/plain', type: 'text/plain', body: Buffer.concat([latin('<meta charset="shift_jis">'), Buffer.from('é')]), expected: '<meta charset="shift_jis">é' },
    // A byte order mark names the charset ahead of the header, and is not
    // part of the text.
    { name: 'utf-8 BOM', type: 'text/html', body: Buffer.concat([of(0xef, 0xbb, 0xbf), Buffer.from('naïve')]), expected: 'naïve' },
    { name: 'utf-8 BOM over header', type: 'text/html; charset=windows-1252', body: Buffer.concat([of(0xef, 0xbb, 0xbf), Buffer.from('naïve')]), expected: 'naïve' },
    { name: 'utf-16le BOM', type: 'text/plain', body: Buffer.concat([of(0xff, 0xfe), Buffer.from('naïve', 'utf16le')]), expected: 'naïve' },
    // A page that names UTF-16 in ASCII isn't UTF-16.
    { name: 'meta utf-16', type: 'text/html', body: Buffer.concat([latin('<meta charset="utf-16">'), Buffer.from('é')]), expected: '<meta charset="utf-16">é' },
    { name: 'meta utf-16 alias', type: 'text/html', body: Buffer.concat([latin('<meta charset="unicode">'), Buffer.from('é')]), expected: '<meta charset="unicode">é' },
    // No declaration, or one nobody knows: UTF-8, as before.
    { name: 'undeclared', body: Buffer.from('naïve 東京 \u{1f426}'), expected: 'naïve 東京 \u{1f426}' },
    { name: 'unknown label', type: 'text/plain; charset=x-made-up', body: Buffer.from('naïve'), expected: 'naïve' },
    // The cap counts the bytes as they arrive, and still keeps whole
    // characters: three bytes of Shift_JIS hold 日 and half of 本.
    { name: 'cap inside a Shift_JIS character', type: 'text/plain; charset=shift_jis', body: shiftJis, maxBytes: 3, expected: '日', truncated: true },
  ];
  const server = http.createServer((request, response) => {
    const found = cases[Number(request.url?.slice(1))]!;
    response.writeHead(200, found.type === undefined ? {} : { 'content-type': found.type });
    response.end(found.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as AddressInfo).port;

  for (const [index, { name, maxBytes, expected, truncated }] of cases.entries()) {
    const response = await requestThroughPolicy(`http://localhost:${port}/${index}`, {
      policy: { allowedHosts: ['localhost'] },
      ...(maxBytes === undefined ? {} : { maxBytes }),
    });
    assert.equal(response.body, expected, name);
    assert.equal(response.truncated, truncated ?? false, name);
  }
});

test('a document that names its encoding only in an XML declaration is read in that encoding', async (t) => {
  const latin = (text: string): Buffer => Buffer.from(text, 'latin1');
  const of = (...values: number[]): Buffer => Buffer.from(values);
  const shiftJis = of(0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea);
  const eucKr = of(0xc7, 0xd1, 0xb1, 0xb9, 0xbe, 0xee);
  const declaring = (encoding: string, quote = '"'): string => `<?xml version="1.0" encoding=${quote}${encoding}${quote}?>`;
  const cases: Array<{ name: string; type?: string; body: Buffer; expected: string }> = [
    // Feeds very often send their encoding this way and nowhere else.
    {
      name: 'RSS feed in ISO-8859-1',
      type: 'application/rss+xml',
      body: Buffer.concat([latin(`${declaring('ISO-8859-1')}<title>Gr`), of(0xfc, 0xdf), latin('e</title>')]),
      expected: `${declaring('ISO-8859-1')}<title>Grüße</title>`,
    },
    {
      name: 'text/xml in windows-1252, single quotes',
      type: 'text/xml',
      body: Buffer.concat([latin(`${declaring('windows-1252', "'")}<a>it`), of(0x92), latin('s</a>')]),
      expected: `${declaring('windows-1252', "'")}<a>it’s</a>`,
    },
    {
      name: 'Atom feed in Shift_JIS',
      type: 'application/atom+xml',
      body: Buffer.concat([latin(`${declaring('Shift_JIS')}<title>`), shiftJis, latin('</title>')]),
      expected: `${declaring('Shift_JIS')}<title>日本語</title>`,
    },
    // As a browser does for HTML whose <meta> names nothing, and for a
    // body that comes with no type at all.
    { name: 'text/html with no <meta>', type: 'text/html', body: Buffer.concat([latin(`${declaring('euc-kr')}<p>`), eucKr]), expected: `${declaring('euc-kr')}<p>한국어` },
    { name: 'no Content-Type', body: Buffer.concat([latin(`${declaring('iso-8859-1')}<a>caf`), of(0xe9), latin('</a>')]), expected: `${declaring('iso-8859-1')}<a>café</a>` },
    // The header outranks the declaration, and a <meta> outranks it in HTML.
    { name: 'header over declaration', type: 'application/xml; charset=utf-8', body: Buffer.concat([latin(declaring('shift_jis')), Buffer.from('é')]), expected: `${declaring('shift_jis')}é` },
    {
      name: '<meta> over declaration',
      type: 'text/html',
      body: Buffer.concat([latin(`${declaring('shift_jis')}<meta charset="euc-kr"><p>`), eucKr]),
      expected: `${declaring('shift_jis')}<meta charset="euc-kr"><p>한국어`,
    },
    // Plain text is just text, and a declaration counts only at the very start.
    { name: 'declaration in text/plain', type: 'text/plain', body: Buffer.concat([latin(declaring('shift_jis')), Buffer.from('é')]), expected: `${declaring('shift_jis')}é` },
    { name: 'declaration after a space', type: 'application/xml', body: Buffer.concat([latin(` ${declaring('shift_jis')}`), Buffer.from('é')]), expected: ` ${declaring('shift_jis')}é` },
    // UTF-16 named in bytes that read as ASCII isn't UTF-16; an unknown name is UTF-8, as before.
    { name: 'declaration naming UTF-16', type: 'application/xml', body: Buffer.concat([latin(declaring('UTF-16')), Buffer.from('é')]), expected: `${declaring('UTF-16')}é` },
    { name: 'declaration naming an unknown encoding', type: 'application/xml', body: Buffer.concat([latin(declaring('x-made-up')), Buffer.from('é')]), expected: `${declaring('x-made-up')}é` },
  ];
  const server = http.createServer((request, response) => {
    const found = cases[Number(request.url?.slice(1))]!;
    response.writeHead(200, found.type === undefined ? {} : { 'content-type': found.type });
    response.end(found.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as AddressInfo).port;

  for (const [index, { name, expected }] of cases.entries()) {
    const response = await requestThroughPolicy(`http://localhost:${port}/${index}`, { policy: { allowedHosts: ['localhost'] } });
    assert.equal(response.body, expected, name);
  }
});

test('a compressed body is read as the text it holds, and the cap counts that text, not the compressed bytes', { timeout: 20_000 }, async (t) => {
  const page = Buffer.from('Le café, naïve 東京 \u{1f426}. '.repeat(40));
  // A server that compresses whatever the request asked for, as S3 does
  // for a file uploaded with Content-Encoding: gzip.
  const cases: Array<{ name: string; encoding: string; body: Buffer; type?: string; status?: number; maxBytes?: number; expected: string; truncated?: boolean }> = [
    { name: 'gzip', encoding: 'gzip', body: zlib.gzipSync(page), expected: page.toString() },
    { name: 'x-gzip, in capitals', encoding: 'X-GZIP', body: zlib.gzipSync(page), expected: page.toString() },
    { name: 'deflate', encoding: 'deflate', body: zlib.deflateSync(page), expected: page.toString() },
    { name: 'br', encoding: 'br', body: zlib.brotliCompressSync(page), expected: page.toString() },
    // Listed in the order they were applied, so undone last to first.
    { name: 'gzip then br', encoding: 'gzip, br', body: zlib.brotliCompressSync(zlib.gzipSync(page)), expected: page.toString() },
    { name: 'identity', encoding: 'identity', body: page, expected: page.toString() },
    // The character set applies to the text, once it is uncompressed.
    { name: 'gzip of windows-1252', encoding: 'gzip', type: 'text/plain; charset=windows-1252', body: zlib.gzipSync(Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x92])), expected: 'café ’' },
    // Nothing to uncompress.
    { name: 'empty 204', encoding: 'gzip', status: 204, body: Buffer.alloc(0), expected: '' },
    { name: '204 naming an encoding it cannot undo', encoding: 'zstd', status: 204, body: Buffer.alloc(0), expected: '' },
    // Ten megabytes in about ten kilobytes: the cap holds on what it expands to.
    { name: 'gzip bomb', encoding: 'gzip', body: zlib.gzipSync(Buffer.alloc(10_000_000, 'a')), maxBytes: 1_000, expected: 'a'.repeat(1_000), truncated: true },
    // And still cuts between characters.
    { name: 'cap inside a character', encoding: 'br', body: zlib.brotliCompressSync(Buffer.from('日'.repeat(100))), maxBytes: 10, expected: '日'.repeat(3), truncated: true },
  ];
  const refused: Array<{ name: string; encoding: string; body: Buffer; error: RegExp }> = [
    { name: 'an encoding it cannot undo', encoding: 'zstd', body: Buffer.from('anything'), error: /encoded as "zstd".*gzip, deflate and br/ },
    { name: 'a body that is not what it says', encoding: 'gzip', body: Buffer.from('plain text, not gzip'), error: /said it was gzip-compressed, but it could not be uncompressed/ },
    // Not a coding's name at all, so not repeated back.
    { name: 'not a name', encoding: 'gzip, {"x": 1}', body: Buffer.from('anything'), error: /encoded as something unnamed, and only/ },
    { name: 'six layers', encoding: 'gzip, gzip, gzip, gzip, gzip, gzip', body: Buffer.from('anything'), error: /encoded 6 times over, and at most 5/ },
    // Names every object answers to are still not codings.
    { name: 'constructor', encoding: 'constructor', body: Buffer.from('anything'), error: /encoded as "constructor", and only/ },
    { name: '__proto__ after gzip', encoding: 'gzip, __proto__', body: Buffer.from('anything'), error: /encoded as "__proto__", and only/ },
  ];
  const all = [...cases, ...refused];
  const server = http.createServer((request, response) => {
    const found = all[Number(request.url?.slice(1))]!;
    response.writeHead('status' in found && found.status !== undefined ? found.status : 200, {
      'content-type': 'type' in found && found.type !== undefined ? found.type : 'text/plain; charset=utf-8',
      'content-encoding': found.encoding,
    });
    response.end(found.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as AddressInfo).port;

  for (const [index, { name, maxBytes, expected, truncated, status }] of cases.entries()) {
    const response = await requestThroughPolicy(`http://localhost:${port}/${index}`, {
      policy: { allowedHosts: ['localhost'] },
      ...(maxBytes === undefined ? {} : { maxBytes }),
    });
    assert.equal(response.status, status ?? 200, name);
    assert.equal(response.body, expected, name);
    assert.equal(response.truncated, truncated ?? false, name);
  }
  for (const [offset, { name, error }] of refused.entries()) {
    await assert.rejects(
      () => requestThroughPolicy(`http://localhost:${port}/${cases.length + offset}`, { policy: { allowedHosts: ['localhost'] } }),
      error,
      name,
    );
  }
});

test('uncompressing is bounded on every layer, and by the deadline, not only by the text it ends in', { timeout: 30_000 }, async (t) => {
  // Empty gzip members uncompress to nothing, so a body made of them never
  // reaches the cap on the text, however much work it is.
  const empty = zlib.gzipSync(Buffer.alloc(0));
  const membersOf = (bytes: number): Buffer => Buffer.alloc(bytes - (bytes % empty.length), empty);
  // Gzip of those members, sent as 'gzip, gzip': small enough to arrive
  // whole at once, and what it holds is the problem.
  const nested = (bytes: number): Buffer => zlib.gzipSync(membersOf(bytes));
  const tenMegabytes = nested(10_000_000);
  const twentyMegabytes = nested(20_000_000);
  const server = http.createServer((request, response) => {
    if (request.url === '/endless') {
      // For as long as anyone reads.
      response.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' });
      const timer = setInterval(() => response.write(membersOf(1_000)), 1);
      response.on('close', () => clearInterval(timer));
      return;
    }
    response.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip, gzip' });
    response.end(request.url === '/ten' ? tenMegabytes : twentyMegabytes);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  const port = (server.address() as AddressInfo).port;
  const policy = { allowedHosts: ['localhost'] };

  // What arrives is held to the cap: an endless download stops.
  const endless = await requestThroughPolicy(`http://localhost:${port}/endless`, { policy, maxBytes: 10_000 });
  assert.equal(endless.truncated, true);
  assert.equal(endless.body, '');

  // So is each layer in between: a few kilobytes that say ten megabytes
  // of gzip that say nothing stop at the cap too, not after all of it.
  assert.ok(tenMegabytes.length < 100_000);
  const layered = await requestThroughPolicy(`http://localhost:${port}/ten`, { policy, maxBytes: 100_000 });
  assert.equal(layered.truncated, true);
  assert.equal(layered.body, '');

  // And with a cap too large to stop it, the deadline does: the response is
  // over long before what it says has been uncompressed.
  await assert.rejects(
    () => requestThroughPolicy(`http://localhost:${port}/twenty`, { policy, maxBytes: 1_000_000_000, timeoutMs: 40 }),
    /Timed out after 40ms/,
  );
});

test('the browser proxy refuses a request the policy refuses, and forwards one it does not', async (t) => {
  const service = await startInternalService();
  t.after(() => service.close());

  const proxy = await createEgressProxy();
  t.after(() => proxy.close());

  const throughProxy = (target: string): Promise<{ status: number; body: string }> =>
    new Promise((resolve, reject) => {
      const request = http.request(
        { host: '127.0.0.1', port: proxy.port, method: 'GET', path: target },
        (response) => {
          let body = '';
          response.setEncoding('utf8');
          response.on('data', (chunk: string) => {
            body += chunk;
          });
          response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
        },
      );
      request.on('error', reject);
      request.end();
    });

  const refused = await throughProxy(`http://localhost:${service.port}/api/v1/credentials`);
  assert.equal(refused.status, 403);
  assert.match(refused.body, /Refusing to connect to localhost/);
  assert.equal(proxy.refusals.length, 1);

  const blocked = await throughProxy('file:///etc/passwd');
  assert.equal(blocked.status, 403);
  assert.match(blocked.body, /only http:, https:/);

  // The same proxy, told this host is fine, carries the request through —
  // so the refusal above is the policy's doing and not a broken proxy.
  const open = await createEgressProxy({ allowedHosts: ['localhost'] });
  t.after(() => open.close());
  const allowed = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port: open.port, method: 'GET', path: `http://localhost:${service.port}/ok` },
      (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          body += chunk;
        });
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
      },
    );
    request.on('error', reject);
    request.end();
  });
  assert.equal(allowed.status, 200);
  assert.match(allowed.body, /internal service reached: \/ok/);
});

test('a proxied connection the browser abandons is torn down upstream, and close() tears down the rest', async (t) => {
  // A server that never stops talking: the only way its socket closes is
  // if the proxy closes it.
  const upstreamClosed: Array<() => void> = [];
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.write('start ');
    const timer = setInterval(() => response.write('x'), 20);
    response.socket?.on('close', () => {
      clearInterval(timer);
      upstreamClosed.shift()?.();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => {
    // Force-closed: a connection this test proves was leaked would
    // otherwise hold `server.close()` open forever.
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  const port = (server.address() as AddressInfo).port;
  const proxy = await createEgressProxy({ allowedHosts: ['localhost'] });
  t.after(() => proxy.close());

  // A bounded wait for the upstream socket to close — the gate, with a way
  // to lose: an upstream nobody tears down fails the assertion at 3s.
  const nextUpstreamClose = (): Promise<'closed' | 'still open'> =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve('still open'), 3_000);
      upstreamClosed.push(() => {
        clearTimeout(timer);
        resolve('closed');
      });
    });

  const abandon = (): Promise<void> =>
    new Promise((resolve, reject) => {
      const request = http.request(
        { host: '127.0.0.1', port: proxy.port, method: 'GET', path: `http://localhost:${port}/forever` },
        (response) => {
          response.once('data', () => {
            // What a browser does with a page it left: the socket goes,
            // without an end.
            request.destroy();
            resolve();
          });
        },
      );
      request.on('error', reject);
      request.end();
    });

  const first = nextUpstreamClose();
  await abandon();
  assert.equal(await first, 'closed', 'the upstream socket is torn down when the browser side is');

  // A connection still in use when the proxy closes goes with it.
  const second = nextUpstreamClose();
  await new Promise<void>((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port: proxy.port, method: 'GET', path: `http://localhost:${port}/forever` },
      (response) => response.once('data', () => resolve()),
    );
    request.on('error', () => {});
    request.on('error', reject);
    request.end();
  });
  await proxy.close();
  assert.equal(await second, 'closed', 'close() tears down the upstream sockets it still has');
});

test('a CONNECT whose browser left while the name was resolving leaves no upstream behind, even after close()', async (t) => {
  // An upstream that records what connected to it and whether it closed —
  // and keeps its side open after the proxy ends its own, the way a peer
  // that is still talking does. A well-behaved peer would close in answer
  // to the half-close and hide the leak; this one leaves the proxy's
  // socket open until the proxy destroys it.
  const upstreams: Array<{ closed: Promise<void> }> = [];
  let sawConnection!: () => void;
  const connection = new Promise<void>((resolve) => { sawConnection = resolve; });
  const accepted: net.Socket[] = [];
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    accepted.push(socket);
    upstreams.push({ closed: new Promise<void>((resolve) => socket.on('close', () => resolve())) });
    sawConnection();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => {
    // Force-closed: a connection this test proves was leaked would
    // otherwise hold `server.close()` open forever.
    for (const socket of accepted) {
      socket.destroy();
    }
    server.close(() => resolve());
  }));
  const port = (server.address() as AddressInfo).port;

  // A resolution held open until the test lets it finish, and then the
  // address the server above is on (the system's answer for `localhost`
  // may lead with `::1`, and a dial refused by the kernel proves nothing).
  let resolving!: () => void;
  const started = new Promise<void>((resolve) => { resolving = resolve; });
  let finish!: () => void;
  const held = new Promise<void>((resolve) => { finish = resolve; });
  const proxy = await createEgressProxy({ allowedHosts: ['localhost'] }, {
    lookup: async () => {
      resolving();
      await held;
      return [{ address: '127.0.0.1', family: 4 }];
    },
  });

  const client = net.connect(proxy.port, '127.0.0.1');
  client.on('error', () => {});
  await new Promise<void>((resolve) => client.on('connect', resolve));
  client.write(`CONNECT localhost:${port} HTTP/1.1\r\nHost: localhost:${port}\r\n\r\n`);
  await started;

  // The proxy closes while the name is still resolving: its sweep destroys
  // the browser's socket, the browser sees its end go, and only then does
  // the dial go through — by which time the proxy's own close event for
  // that socket has long fired.
  const clientGone = new Promise<void>((resolve) => client.on('close', () => resolve()));
  await proxy.close();
  await clientGone;
  finish();

  // Bounded, with a way to lose: an upstream dialed for a browser that is
  // gone either never connects or closes at once — one still open at 2s is
  // the socket that kept a stopped daemon alive.
  const within = <T,>(what: Promise<T>, otherwise: string): Promise<T | string> =>
    Promise.race([what, new Promise<string>((resolve) => setTimeout(() => resolve(otherwise), 2_000))]);
  if (await within(connection.then(() => 'connected'), 'never connected') === 'connected') {
    assert.equal(await within(upstreams[0]!.closed.then(() => 'closed'), 'still open'), 'closed', 'the upstream dialed after the browser left was torn down');
  }
});

test('the proxy keeps its last hundred refusals and counts every one', async (t) => {
  const proxy = await createEgressProxy();
  t.after(() => proxy.close());
  const refused = (): Promise<number> =>
    new Promise((resolve, reject) => {
      const request = http.request(
        { host: '127.0.0.1', port: proxy.port, method: 'GET', path: 'http://localhost:1/' },
        (response) => {
          response.resume();
          response.on('end', () => resolve(response.statusCode ?? 0));
        },
      );
      request.on('error', reject);
      request.end();
    });
  for (let i = 0; i < 105; i += 1) {
    assert.equal(await refused(), 403);
  }
  assert.equal(proxy.refusalCount, 105);
  assert.equal(proxy.refusals.length, 100);
});

test('a browser is launched pinned to the proxy, loopback included', () => {
  const args = chromiumProxyArgs({ url: 'http://127.0.0.1:9999' });
  assert.ok(args.includes('--proxy-server=http://127.0.0.1:9999'));
  // Without this, Chromium bypasses the proxy for exactly the addresses the
  // proxy exists to refuse.
  assert.ok(args.includes('--proxy-bypass-list=<-loopback>'));
});

test('a permitted connection is never reused by a policy that would have refused it', async (t) => {
  const service = await startInternalService();
  t.after(() => service.close());
  const target = `http://localhost:${service.port}/`;

  // One policy that may reach this host, used first so a socket to it
  // exists and is warm.
  const allowed = await requestThroughPolicy(target, { policy: { allowedHosts: ['localhost'] } });
  assert.equal(allowed.status, 200);

  // A second policy that may not. Node's global agent pools sockets by
  // host and port and knows nothing about `lookup`, so a shared pool would
  // hand this request the connection above — no resolution, no check, and
  // a policy bypass that gets likelier the busier the process is.
  await assert.rejects(
    () => requestThroughPolicy(target, { policy: {} }),
    /Refusing to connect to localhost/,
  );

  // And the same, one layer up: two proxies, two policies, one host.
  const open = await createEgressProxy({ allowedHosts: ['localhost'] });
  const strict = await createEgressProxy({});
  t.after(() => Promise.all([open.close(), strict.close()]));

  const through = (proxy: { port: number }): Promise<number> => new Promise((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port: proxy.port, method: 'GET', path: target },
      (response) => {
        response.resume();
        response.on('end', () => resolve(response.statusCode ?? 0));
      },
    );
    request.on('error', reject);
    request.end();
  });

  assert.equal(await through(open), 200);
  assert.equal(await through(strict), 403);
});

test('the timeout bounds the whole exchange, not just a quiet socket', async (t) => {
  // A server that dribbles: one byte at a time, often enough that an
  // inactivity timer never fires. Without a wall-clock deadline this
  // request runs until the server tires of it.
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' });
    const dribble = setInterval(() => response.write('x'), 20);
    response.on('close', () => clearInterval(dribble));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => {
    // Connections first: this server never stops writing on its own, so
    // waiting for it to drain is waiting forever — and a cleanup that
    // hangs would turn a failed assertion back into a hung suite.
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  const port = (server.address() as AddressInfo).port;

  // Given a way to lose: without the deadline this never settles, and a
  // suite with no timeout would hang rather than report the regression.
  const attempt = requestThroughPolicy(`http://localhost:${port}/slow`, {
    policy: { allowedHosts: ['localhost'] },
    timeoutMs: 300,
  }).then(() => 'completed', (error: Error) => error.message);

  const outcome = await Promise.race([
    attempt,
    new Promise<string>((resolve) => {
      const timer = setTimeout(() => resolve('still running'), 5_000);
      timer.unref?.();
    }),
  ]);

  assert.notEqual(outcome, 'still running', 'the request outlived its own timeout');
  assert.match(outcome, /Timed out after 300ms/);
});

test('a CONNECT authority with a bracketed IPv6 host is parsed, not split on every colon', async (t) => {
  const proxy = await createEgressProxy();
  t.after(() => proxy.close());

  const connect = (authority: string): Promise<void> => new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1',
      port: proxy.port,
      method: 'CONNECT',
      path: authority,
    });
    request.on('connect', (_response, socket) => {
      socket.destroy();
      resolve();
    });
    request.on('response', (response) => {
      response.resume();
      response.on('end', () => resolve());
    });
    request.on('error', reject);
    request.end();
  });

  // Split on every colon, `[fd00::1]:443` yields a host of `[`, which is
  // then looked up in DNS — so the refusal would name a bracket, and an
  // IPv6-literal address a browser is *allowed* to reach would fail as if
  // the policy had refused it.
  await connect('[fd00::1]:443');
  assert.match(proxy.refusals.at(-1) ?? '', /fd00::1/);
  assert.doesNotMatch(proxy.refusals.at(-1) ?? '', /connect to \[/);

  // No port is 443, not a parse failure.
  await connect('[fd00::1]');
  assert.match(proxy.refusals.at(-1) ?? '', /fd00::1/);

  // And the ordinary form still parses as it did.
  await connect('nothing.invalid:443');
  assert.match(proxy.refusals.at(-1) ?? '', /nothing\.invalid/);
});

test('a host outside onlyHosts is refused before its name is looked up, on every path that dials', async (t) => {
  // The lookup is a request too: `<secret>.attacker.example` hands its
  // first label to that zone's nameserver whether or not anything connects.
  const looked: string[] = [];
  const proxy = await createEgressProxy({ onlyHosts: ['docs.python.org'] }, {
    lookup: async (hostname) => {
      looked.push(hostname);
      return [{ address: '93.184.216.34', family: 4 }];
    },
  });
  t.after(() => proxy.close());

  const status = await new Promise<number>((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1',
      port: proxy.port,
      method: 'CONNECT',
      path: 'secret.attacker.example:443',
    });
    request.on('connect', (response, socket) => {
      socket.destroy();
      resolve(response.statusCode ?? 0);
    });
    request.on('response', (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on('error', reject);
    request.end();
  });
  assert.equal(status, 403);
  assert.deepEqual(looked, []);
  assert.match(proxy.refusals.at(-1) ?? '', /secret\.attacker\.example is not one of the hosts this agent may reach/);

  // The pinned lookup Node's own requests use refuses the same way. The
  // name does not exist, so a lookup that had run would fail with ENOTFOUND
  // instead of the policy's refusal.
  const lookup = createPinnedLookup({ onlyHosts: ['docs.python.org'] });
  const error = await new Promise<Error | null>((resolve) => {
    lookup('secret.attacker.invalid', { all: true }, (failure) => resolve(failure));
  });
  assert.match(error?.message ?? '', /is not one of the hosts this agent may reach/);
});
