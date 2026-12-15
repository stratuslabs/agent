import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Readable } from 'node:stream';

import { assertRequestAllowed, checkAddress, checkHost, EgressPolicyError, type EgressPolicy } from './addresses.ts';
import { decodeBody } from './charset.ts';
import { contentDecodingFor } from './content-coding.ts';

/**
 * One policy, as a key — sorted, because `{a,b}` and `{b,a}` are the same
 * policy. Exported because anything that keeps a per-policy resource needs
 * the same answer to "is this the same policy", and two spellings of that
 * question would be two answers.
 */
export const policyKeyFor = (policy: EgressPolicy): string => JSON.stringify({
  allowPrivateAddresses: policy.allowPrivateAddresses ?? false,
  allowedHosts: [...(policy.allowedHosts ?? [])].sort(),
  allowedSchemes: [...(policy.allowedSchemes ?? [])].sort(),
  // Unset and empty are different policies — every public host against
  // none — so unset stays `null` rather than collapsing into `[]`.
  onlyHosts: policy.onlyHosts === undefined ? null : [...policy.onlyHosts].sort(),
});

/**
 * Connection options that keep a policy's sockets to itself.
 *
 * `agent: false` is the load-bearing half. Node's global agent pools
 * sockets by host and port and knows nothing about `lookup`, so a
 * connection opened under a permissive policy is a connection a stricter
 * one can be handed — no DNS resolution happens on a reused socket, and the
 * pinned lookup that would have refused it is never called. That is a
 * policy bypass that gets *more* likely the busier the daemon is, and it
 * cost us a browser test that passed alone and failed in company.
 *
 * The price is no keep-alive for tool traffic, which for a fetch an agent
 * makes a few times a turn is not a price worth a shared pool.
 */
const pinnedConnection = (policy: EgressPolicy): { agent: false; lookup: net.LookupFunction } => ({
  agent: false,
  lookup: createPinnedLookup(policy),
});

/**
 * A DNS lookup that hands the socket only addresses the policy allows.
 *
 * This is the whole point of the module. Resolving a name in one place and
 * connecting in another is a DNS rebinding race: the attacker's server
 * answers `93.184.216.34` for the check and `169.254.169.254` a moment
 * later for the connection, and a checker that looked the name up itself
 * would have validated an address nothing ever connected to. Node lets the
 * connection's *own* resolution be replaced, so the addresses this returns
 * are the addresses the socket uses — there is no second lookup to lose to.
 */
export const createPinnedLookup = (policy: EgressPolicy): net.LookupFunction => {
  const lookup: net.LookupFunction = (hostname, options, callback) => {
    // Before the query, not after: the query is itself a request. A name
    // like `<secret>.attacker.example` delivers its first label to whoever
    // runs that zone's nameserver, connection or no connection.
    const reachable = checkHost(policy, hostname);
    if (!reachable.allowed) {
      (callback as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
        new EgressPolicyError(`Refusing to connect to ${hostname}: ${reachable.reason}.`) as NodeJS.ErrnoException,
        '',
        0,
      );
      return;
    }
    dns.lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (error) {
        (callback as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
          error,
          '',
          0,
        );
        return;
      }
      const permitted = addresses.filter((entry) => checkAddress(policy, hostname, entry.address).allowed);
      if (permitted.length === 0) {
        const first = addresses[0];
        const verdict = first ? checkAddress(policy, hostname, first.address) : undefined;
        (callback as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
          new EgressPolicyError(
            `Refusing to connect to ${hostname}: ${verdict?.reason ?? 'it resolves to no public address'}`,
          ) as NodeJS.ErrnoException,
          '',
          0,
        );
        return;
      }
      if ((options as dns.LookupOneOptions & { all?: boolean }).all) {
        (callback as unknown as (err: null, addresses: dns.LookupAddress[]) => void)(null, permitted);
        return;
      }
      const [chosen] = permitted;
      (callback as (err: null, address: string, family: number) => void)(
        null,
        chosen?.address ?? '',
        chosen?.family ?? 4,
      );
    });
  };
  return lookup;
};

export interface PolicyRequestOptions {
  policy?: EgressPolicy;
  headers?: Record<string, string>;
  /** Give up on the whole exchange after this long. */
  timeoutMs?: number;
  /** Stop reading here. A tool's output is bounded; so is what it downloads. */
  maxBytes?: number;
  signal?: AbortSignal;
}

export interface PolicyResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  /**
   * The body as text: uncompressed when its Content-Encoding is gzip,
   * deflate or br (the header is left as the server sent it), then read in
   * the character set the response declares.
   */
  body: string;
  /** True when `maxBytes` cut the body short. */
  truncated: boolean;
}

/**
 * One HTTP exchange, pinned to a validated address.
 *
 * Redirects are deliberately **not** followed here: each hop is a new
 * request to a new host, so each one has to face the policy again. A
 * caller loops and re-enters this, which is what makes "an approved public
 * URL that redirects into the metadata endpoint" a refusal rather than a
 * fetch.
 */
export const requestThroughPolicy = async (
  rawUrl: string,
  options: PolicyRequestOptions = {},
): Promise<PolicyResponse> => {
  const policy = options.policy ?? {};
  const url = assertRequestAllowed(rawUrl, policy);
  const transport = url.protocol === 'https:' ? https : http;
  const maxBytes = options.maxBytes ?? 2_000_000;

  return new Promise<PolicyResponse>((resolve, reject) => {
    let deadline: NodeJS.Timeout | undefined;
    let abandonBody: (() => void) | undefined;
    const settle = <T>(finish: (value: T) => void) => (value: T): void => {
      if (deadline) {
        clearTimeout(deadline);
        deadline = undefined;
      }
      finish(value);
    };
    const succeed = settle(resolve);
    const fail = settle(reject);

    const request = transport.request(
      url,
      {
        method: 'GET',
        headers: options.headers ?? {},
        ...pinnedConnection(policy),
        ...(options.signal ? { signal: options.signal } : {}),
      },
      (response) => {
        // A response that can't have a body (1xx, 204, 304) has nothing to
        // uncompress, whatever its Content-Encoding names.
        const status = response.statusCode ?? 0;
        const decoding = status < 200 || status === 204 || status === 304
          ? { decoders: [] }
          : contentDecodingFor(response.headers['content-encoding']);
        if ('refused' in decoding) {
          response.destroy();
          fail(new Error(`Can't read the response from ${url.href}: ${decoding.refused}.`));
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        // Cut short, either end: the response read no further, or the text
        // reached the cap.
        let truncated = false;
        // The text reached the cap: nothing more is kept.
        let full = false;
        let text: string | undefined;
        // Decoded once, when the body is whole or the cap has cut it, in
        // the charset the response declares (see decodeBody).
        const finish = (): void => {
          text ??= decodeBody(Buffer.concat(chunks), response.headers['content-type'], !truncated);
          succeed({ status, headers: response.headers, body: text, truncated });
        };
        // The response, then each decoder in the order it is fed.
        const stages: Readable[] = [response, ...decoding.decoders.map(({ stream }) => stream)];
        const teardown = (): void => {
          for (const stage of stages) {
            stage.destroy();
          }
        };
        // The deadline may come after the response is over, while what it
        // said is still being uncompressed.
        abandonBody = teardown;

        // The body is read as it reads once uncompressed (see
        // contentDecodingFor), so the cap holds on what it expands to: ten
        // kilobytes of gzip can say ten megabytes.
        decoding.decoders.forEach(({ coding, stream }, index) => {
          const source = stages[index]!;
          source.pipe(stream);
          // Whatever feeds a decoder is held to the cap too: the response,
          // as it always has been, so a body that never expands can't
          // download forever, and each layer in between, so a bomb inside
          // a bomb can't make work the cap on the text never sees.
          // Compressed data is no bigger than what it says, give or take a
          // few bytes, so a real page past the cap here is past it anyway.
          // What did get in is still uncompressed, up to the cap.
          let fed = 0;
          let cut = false;
          source.on('data', (chunk: Buffer) => {
            fed += chunk.length;
            if (!cut && fed > maxBytes) {
              cut = true;
              truncated = true;
              source.unpipe(stream);
              stream.end();
              for (const upstream of stages.slice(0, index + 1)) {
                upstream.destroy();
              }
            }
          });
          stream.on('error', (error) => {
            if (full) {
              return;
            }
            if (truncated) {
              // Cut short already: keep what was uncompressed.
              teardown();
              finish();
              return;
            }
            teardown();
            fail(new Error(
              `The response from ${url.href} said it was ${coding}-compressed, but it could not be uncompressed (${error.message}).`,
            ));
          });
        });
        const body = stages[stages.length - 1]!;

        body.on('data', (chunk: Buffer) => {
          if (full) {
            return;
          }
          if (bytes + chunk.length > maxBytes) {
            // Kept to the cap, not to the end of whichever chunk crossed
            // it: a single response can arrive in one piece, and "stop
            // after the chunk that went over" is no cap at all. The cap
            // counts bytes as they arrive (uncompressed, when they come
            // compressed); decodeBody leaves off a character the cut split.
            chunks.push(chunk.subarray(0, maxBytes - bytes));
            bytes = maxBytes;
            full = true;
            truncated = true;
            // Stop the transfer rather than reading a gigabyte we have
            // already decided not to keep, and answer now: a decoder can
            // cross the cap after the response itself has closed.
            teardown();
            finish();
            return;
          }
          bytes += chunk.length;
          chunks.push(chunk);
        });
        response.on('error', (error) => {
          if (truncated) {
            return;
          }
          teardown();
          fail(error);
        });
        body.on('end', finish);
      },
    );

    if (options.timeoutMs) {
      // A deadline for the whole exchange, not for a quiet socket.
      // `setTimeout` on a request fires on *inactivity*, so a server that
      // sends one byte before each interval keeps a fetch alive forever —
      // which for a one-shot `stratus run` is a command that never returns.
      // Both are armed: the wall clock bounds the exchange, and the
      // inactivity timer still ends a connection that has simply stalled.
      deadline = setTimeout(() => {
        const error = new Error(`Timed out after ${options.timeoutMs}ms: ${url.href}`);
        // Rejected here, not left to the request's error: a response that
        // is already over no longer reports one, and its decoders would
        // run on.
        abandonBody?.();
        request.destroy(error);
        fail(error);
      }, options.timeoutMs);
      deadline.unref?.();
      request.setTimeout(options.timeoutMs, () => {
        request.destroy(new Error(`Timed out after ${options.timeoutMs}ms of silence: ${url.href}`));
      });
    }
    request.on('error', fail);
    request.end();
  });
};

export interface EgressProxy {
  /** `http://127.0.0.1:<port>` — what a browser is launched pointing at. */
  url: string;
  port: number;
  /**
   * Requests this proxy refused, newest last — the most recent hundred,
   * because a page refused something on every load must not grow the
   * daemon's memory for the life of the browser. Surfaced to the agent as
   * the reason a page is blank.
   */
  refusals: string[];
  /**
   * How many refusals there have ever been, so a consumer that reports
   * them can tell which entries are new since it last looked, whatever
   * `refusals` has since dropped.
   */
  readonly refusalCount: number;
  close(): Promise<void>;
}

/**
 * A proxy that owns every connection a browser makes, so the browser's own
 * resolver never decides where a request goes.
 *
 * Playwright can intercept requests, but interception happens in the
 * browser and the browser resolves the name itself afterwards — validating
 * there is the rebinding race again, one process further away. Routing
 * Chromium through a proxy that resolves, validates, and connects means the
 * socket the page gets is the socket this policy opened, for the address it
 * checked. Redirects and subresources come back through here too, because
 * every request does.
 */
/**
 * The `host:port` a CONNECT carries, which is not a plain split on colons.
 *
 * A literal IPv6 host arrives bracketed — `[2606:4700::1111]:443` — and
 * splitting that on every colon yields a host of `[`, which is then looked
 * up in DNS and fails. Every IPv6-literal HTTPS page a browser is pointed
 * at would be unreachable, and the failure would read as a policy refusal
 * rather than a parse bug.
 */
const parseAuthority = (authority: string): { host: string; port: number } | undefined => {
  const bracketed = /^\[(?<host>[^\]]+)\](?::(?<port>\d+))?$/.exec(authority);
  const plain = /^(?<host>[^:]+)(?::(?<port>\d+))?$/.exec(authority);
  const groups = (bracketed ?? plain)?.groups;
  if (!groups?.host) {
    return undefined;
  }
  const port = groups.port === undefined ? 443 : Number(groups.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    return undefined;
  }
  return { host: groups.host, port };
};

const MAX_RETAINED_REFUSALS = 100;

export const createEgressProxy = async (
  policy: EgressPolicy = {},
  options: {
    /**
     * The resolver behind CONNECT, every address of a name in the order
     * the system returns them. A seam for tests that need a resolution
     * to take time — the window a browser can close its end in.
     */
    lookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  } = {},
): Promise<EgressProxy> => {
  const refusals: string[] = [];
  let refusalCount = 0;
  const refuse = (reason: string): void => {
    refusals.push(reason);
    refusalCount += 1;
    if (refusals.length > MAX_RETAINED_REFUSALS) {
      refusals.splice(0, refusals.length - MAX_RETAINED_REFUSALS);
    }
  };
  const sockets = new Set<net.Socket>();
  const lookup = options.lookup ?? ((hostname: string) => dns.promises.lookup(hostname, { all: true, verbatim: true }));

  const dial = async (host: string, port: number): Promise<net.Socket> => {
    // Judged before the lookup, for the reason the pinned lookup gives.
    const reachable = checkHost(policy, host);
    if (!reachable.allowed) {
      throw new EgressPolicyError(`Refusing to connect to ${host}: ${reachable.reason}.`);
    }
    const addresses = await lookup(host);
    const permitted = addresses.find((entry) => checkAddress(policy, host, entry.address).allowed);
    if (!permitted) {
      const first = addresses[0];
      const verdict = first ? checkAddress(policy, host, first.address) : undefined;
      throw new EgressPolicyError(
        `Refusing to connect to ${host}: ${verdict?.reason ?? 'it resolves to no public address'}`,
      );
    }
    // Connected to the checked address itself, not to the name: a second
    // resolution is a second answer, and the attacker chooses when it
    // changes.
    return net.connect({ host: permitted.address, port });
  };

  const server = http.createServer();

  server.on('connect', (request, clientSocket: net.Socket, head: Buffer) => {
    sockets.add(clientSocket);
    // Recorded before the dial, which awaits a lookup: a browser that gives
    // up on the tunnel while the name resolves closes its end before there
    // is an upstream to couple it to, and a listener installed after that
    // close never fires. `close()` destroying this socket during the same
    // lookup is the same case, with the sweep already done.
    let clientClosed = false;
    clientSocket.on('close', () => {
      clientClosed = true;
      sockets.delete(clientSocket);
    });
    const target = parseAuthority(request.url ?? '');
    if (!target) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    const { host, port } = target;
    dial(host, port).then(
      (upstream) => {
        if (clientClosed) {
          // Dialed for nobody: the browser left, or the proxy closed.
          upstream.destroy();
          return;
        }
        sockets.add(upstream);
        upstream.on('close', () => sockets.delete(upstream));
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) {
          upstream.write(head);
        }
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
        upstream.on('error', () => clientSocket.destroy());
        clientSocket.on('error', () => upstream.destroy());
        // Either end going away takes the other with it. `pipe` alone does
        // not: a browser that abandons a page mid-transfer destroys its
        // socket without ending it, and the upstream half stayed open for
        // as long as the server kept talking — which for a server that
        // never stops is forever, and an open socket is what kept a
        // stopped daemon's process alive.
        clientSocket.on('close', () => upstream.destroy());
        upstream.on('close', () => clientSocket.destroy());
      },
      (error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error);
        refuse(reason);
        // 403 rather than a dropped socket: the page sees a refusal it can
        // render, and the reason reaches the agent through `refusals`.
        clientSocket.end(`HTTP/1.1 403 Forbidden\r\n\r\n${reason}`);
      },
    );
  });

  server.on('request', (request, response) => {
    // Plain HTTP arrives as an absolute-URI request rather than a CONNECT.
    let target: URL;
    try {
      target = assertRequestAllowed(request.url ?? '', policy);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      refuse(reason);
      response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      response.end(reason);
      return;
    }

    const upstream = http.request(
      {
        host: target.hostname,
        port: target.port ? Number(target.port) : 80,
        path: `${target.pathname}${target.search}`,
        method: request.method ?? 'GET',
        headers: request.headers,
        ...pinnedConnection(policy),
      },
      (upstreamResponse) => {
        response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
        upstreamResponse.pipe(response);
      },
    );
    upstream.on('error', (error) => {
      refuse(error.message);
      if (!response.headersSent) {
        response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      }
      response.end(error.message);
    });
    // The same coupling as the CONNECT path, for plain HTTP: the browser's
    // side closing — a page navigated away from, a tab closed — ends the
    // upstream exchange, and the upstream socket is tracked so `close()`
    // finds it. Without this, a never-ending response was read by a
    // request nobody would ever collect.
    upstream.on('socket', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    response.on('close', () => upstream.destroy());
    // And the other direction: an upstream that is destroyed — by `close()`,
    // or by the target going away — ends the browser's response rather
    // than leaving it waiting on a body that will never finish.
    upstream.on('close', () => response.destroy());
    request.pipe(upstream);
  });

  await new Promise<void>((resolve) => {
    // Loopback only: this proxy exists to narrow what one process may
    // reach, and a proxy on a shared interface is an open relay.
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    refusals,
    get refusalCount() {
      return refusalCount;
    },
    async close() {
      // Stop accepting first, then tear down: a connection accepted after
      // the sweep below would be one nothing here ever destroys, and
      // `server.close()` would wait on it — the hang this is meant to end.
      const closed = new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      for (const socket of sockets) {
        socket.destroy();
      }
      // The browser's own connections to this proxy too: `server.close()`
      // waits for every keep-alive connection to end on its own, and a
      // browser mid-page has no reason to end one.
      server.closeAllConnections();
      await closed;
    },
  };
};

/**
 * What a Chromium launch needs to be actually pinned to a proxy.
 *
 * `--proxy-bypass-list=<-loopback>` is not optional: Chromium bypasses the
 * proxy for loopback and `localhost` by default, so a browser pointed at
 * this proxy would still reach `http://127.0.0.1:8080` directly — which is
 * one of the exact destinations the proxy exists to refuse.
 */
export const chromiumProxyOptions = (proxy: Pick<EgressProxy, 'url'>): { server: string; bypass: string } => ({
  server: proxy.url,
  // Same reason as the flag below, in the form Playwright takes.
  bypass: '<-loopback>',
});

export const chromiumProxyArgs = (proxy: Pick<EgressProxy, 'url'>): string[] => [
  `--proxy-server=${proxy.url}`,
  '--proxy-bypass-list=<-loopback>',
];
