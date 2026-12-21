import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import path from 'node:path';

import type { Gateway, GatewayChannelAdapter } from '@stratusagent/gateway';
import type { AgentGrantStore } from '@stratusagent/permissions';
import { gatewayInfoPath, normalizePublicUrl, withoutTrailingSlashes, type StateEnvironment } from '@stratusagent/state';
import { WebSocketServer } from 'ws';

import {
  allowedHostNames,
  allowedOrigins,
  createAuthenticator,
  ensureGatewayToken,
  hostAllowed,
  hostName,
  originAllowed,
  type Authenticator,
  type DashboardSession,
} from './auth.ts';
import { createCredentialLinkStore } from './credential-links.ts';
import { createApiDispatches } from './dispatches.ts';
import { createEventStream, type EventFilter } from './events.ts';
import { API_PREFIX, ApiError, MAX_BODY_BYTES, isStateChanging, requestTarget, sendError, sendJson } from './http.ts';
import { allowedMethodsFor, resolveRoute, type DaemonStartup, type RouteContext } from './routes.ts';
import { authority } from './authority.ts';

export { API_PREFIX } from './http.ts';
export { tokenFingerprint } from './auth.ts';
export type { DashboardSession } from './auth.ts';
export type { EventEnvelope, EventFilter } from './events.ts';
export type { DaemonStartup } from './routes.ts';
export { authority } from './authority.ts';
export {
  createEventListener,
  DEFAULT_EVENTS_HOST,
  DEFAULT_EVENTS_PORT,
  type EventListener,
  type EventListenerOptions,
} from './event-listener.ts';

/** Kept in step with package.json, the way the CLI keeps its own version. */
export const CONTROL_API_VERSION = '0.15.10';

/** The default port `stratusd` serves its API on. Loopback only. */
/** How long stop() lets an answer already being written finish before it closes the socket anyway. */
const IN_FLIGHT_RESPONSE_GRACE_MS = 2_000;

export const DEFAULT_CONTROL_API_PORT = 4123;
export const DEFAULT_CONTROL_API_HOST = '127.0.0.1';

/**
 * The web dashboard, when it is installed.
 *
 * The UI is a separate optional package because the two other consumers of
 * this API — the macOS app and a headless VM deployment — want the API and
 * not a web page. This package therefore serves `/api/v1` and nothing else
 * on its own; assets are something handed to it. The package releases from
 * `stratuslabs/plugins` on its own versions, so this repository holds no
 * copy of it: `createDashboardAssets()` returning this is the contract.
 */
export interface DashboardAssets {
  /** Serve this path, or report that there is no asset for it. */
  serve(pathname: string, response: ServerResponse): Promise<boolean>;
}

const DASHBOARD_PACKAGE = '@stratusagent/dashboard';

/**
 * Load the optional dashboard package, or undefined when it is absent.
 *
 * The same two-step the CLI uses for channels, for the same reason: only the
 * package failing to *resolve* means "not installed". A package that is
 * installed but broken throws ERR_MODULE_NOT_FOUND naming its own missing
 * dependency, and reading that as absence would silently serve no UI to
 * someone who installed one.
 */
const loadDashboardAssets = async (): Promise<DashboardAssets | undefined> => {
  try {
    import.meta.resolve(DASHBOARD_PACKAGE);
  } catch {
    return undefined;
  }
  // Through a variable: nothing here depends on the package, so there are
  // no types to check the import against, and its shape is checked instead.
  const loaded = await import(DASHBOARD_PACKAGE) as { createDashboardAssets?: unknown };
  if (typeof loaded.createDashboardAssets !== 'function') {
    throw new Error(`${DASHBOARD_PACKAGE} is installed but exports no createDashboardAssets(); reinstall it with \`npm install -g ${DASHBOARD_PACKAGE}@latest\`.`);
  }
  return (loaded.createDashboardAssets as () => DashboardAssets)();
};

export interface ControlApiOptions {
  env?: StateEnvironment;
  /**
   * Interface to bind. Loopback is the posture: remote access is an
   * operator's tunnel decision, not a default this daemon makes for them.
   */
  host?: string;
  /** Port to bind. 0 picks a free one, which is what tests want. */
  port?: number;
  /** The config file the daemon was pinned to, if any. */
  configPath?: string;
  /**
   * What the host met while starting, reported by `GET /health` as
   * `startup`. A function, because the API is created partway through the
   * start and later warnings still belong to it.
   */
  startup?: () => DaemonStartup;
  /**
   * The web UI. Left unset, the package is auto-loaded when installed —
   * installing it is the whole opt-in. Pass `false` to serve the API alone on
   * a headless deployment that has it present anyway.
   */
  ui?: DashboardAssets | false;
  /**
   * The daemon's own grant store — the instance its permission policy
   * reads, never a second one over the same files. The store caches each
   * agent's file for the life of the process, so a revoke through any
   * other instance would write the file and change nothing the policy
   * sees until a restart. Omitted, the grants routes answer
   * `501 grants_unavailable`: a daemon with no store has nothing to list
   * and nothing a revoke could reach.
   */
  grants?: AgentGrantStore;
  /**
   * The commands this daemon's config lets an agent run without asking
   * (`approvals.commands`), listed beside its grants. From the daemon,
   * because a client reading its own config may be reading a different one.
   */
  configCommands?: (agentId: string) => string[];
  /**
   * The address people reach this daemon on from elsewhere (a Tailscale
   * name, a tunnel), from `api.publicUrl`. Credential links are built on
   * it; without it they use the bound address, which works only on the
   * machine itself. Nothing else reads it: requests are still judged by
   * the origin they actually arrive on.
   */
  publicUrl?: string;
  log?: (line: string) => void;
  warn?: (line: string) => void;
}

export interface ControlApi extends GatewayChannelAdapter {
  /** Where it is listening, once started. */
  readonly url: string | undefined;
  /** The bearer token clients authenticate with, once started. */
  readonly token: string | undefined;
  /**
   * Take on a predecessor's dashboard sessions — at once if this API is
   * serving, at start otherwise. How an announced restart keeps a browser
   * signed in; see `createAuthenticator` for why nothing here reaches disk.
   */
  adoptSessions(sessions: DashboardSession[]): void;
  /**
   * The dashboard sessions that were live when stop() ran — what a daemon
   * stopping for a restart hands to the one replacing it. Empty until then.
   */
  sessionsAtStop(): DashboardSession[];
}


/** Refuse an upgrade without pretending it was ever a WebSocket. */
const refuseUpgrade = (socket: Duplex, status: number, reason: string): void => {
  socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
};

/**
 * The HTTP + WebSocket face of a running gateway.
 *
 * Shaped as a channel adapter because that is exactly what it is: something
 * started after the roster loads and stopped before the store drains, which
 * turns inbound requests into dispatches. `stratus serve` runs it through the
 * same list it runs Slack through, so it needs no lifecycle of its own.
 */
export const createControlApi = (options: ControlApiOptions = {}): ControlApi => {
  const env = options.env ?? {};
  const log = options.log ?? (() => {});
  const warn = options.warn ?? (() => {});
  const host = options.host ?? DEFAULT_CONTROL_API_HOST;
  // The config loader's rule, applied again for a host passing the option
  // directly: a sign-in or a query here would ride every link to the agent.
  let publicUrl: string | undefined;
  if (options.publicUrl !== undefined) {
    try {
      publicUrl = normalizePublicUrl(options.publicUrl);
    } catch (error) {
      throw new Error(`Invalid publicUrl for the control API: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // On a loopback bind, the names a request may address it by; see
  // `allowedHostNames` for why, and why a tunnel needs `publicUrl` for it.
  // Set once `listen` has bound, from the address it bound: no request can
  // arrive before that.
  let hostNames: Set<string> | undefined;
  const refuseForeignHost = (request: IncomingMessage): void => {
    if (hostNames === undefined || hostAllowed(hostNames, request.headers.host)) {
      return;
    }
    const asked = hostName(request.headers.host ?? '');
    throw new ApiError(
      403,
      'host_not_allowed',
      `This control API answers only to ${[...hostNames].join(', ')}, not to ${asked ?? 'the address this request named'}. `
        + 'Reaching it through a tunnel or a proxy? Set api.publicUrl in the config to the address you use'
        + `${asked !== undefined ? ` (like https://${asked})` : ''}, then run \`stratus restart\`.`,
    );
  };

  let server: Server | undefined;
  let wss: WebSocketServer | undefined;
  let auth: Authenticator | undefined;
  let stream: ReturnType<typeof createEventStream> | undefined;
  let url: string | undefined;
  let token: string | undefined;
  let origins = new Set<string>();
  // The address a browser reaches this daemon on is routinely not the one it
  // bound to — a wildcard bind, or a tunnel terminating TLS in front of a
  // loopback one — so the request's own Host answers for it. See
  // `originAllowed`, which is where that is safe rather than permissive.
  const sameOriginHost = (request: IncomingMessage): string | undefined => request.headers.host;
  let startedAt = Date.now();
  let ui: DashboardAssets | undefined;
  const inflightResponses = new Set<ServerResponse>();
  /** Set while stop() waits for the last in-flight answer to finish. */
  let responsesIdle: (() => void) | undefined;
  /** Sessions handed over before start() made an authenticator to hold them. */
  let pendingSessions: DashboardSession[] = [];
  /** What the last stop() found live, for the replacement. */
  let sessionsWhenStopped: DashboardSession[] = [];
  const credentialLinks = createCredentialLinkStore();
  const dispatches = createApiDispatches();

  const handleApiRequest = async (
    gateway: Gateway,
    request: IncomingMessage,
    response: ServerResponse,
    requestUrl: URL,
  ): Promise<void> => {
    const method = request.method ?? 'GET';
    const resolved = resolveRoute(method, requestUrl.pathname);
    if (!resolved) {
      const allowed = allowedMethodsFor(requestUrl.pathname);
      if (allowed.length > 0) {
        response.setHeader('allow', allowed.join(', '));
        throw new ApiError(405, 'method_not_allowed', `${method} is not supported here. Try: ${allowed.join(', ')}.`);
      }
      throw new ApiError(404, 'not_found', `No route for ${method} ${requestUrl.pathname}.`);
    }

    const principal = auth?.authenticate(request);
    if (!resolved.route.selfAuthenticating) {
      if (!principal) {
        response.setHeader('www-authenticate', 'Bearer realm="stratus"');
        throw new ApiError(
          401,
          'unauthorized',
          'Send the token from ~/.stratus/gateway-token as an Authorization header, or open the dashboard with `stratus dashboard`.',
        );
      }
      if (resolved.route.bearerOnly && principal.kind !== 'bearer') {
        throw new ApiError(
          403,
          'bearer_required',
          'This endpoint needs the gateway token itself. A browser session cannot mint another session.',
        );
      }
      if (!originAllowed(principal, request.headers.origin, isStateChanging(method), origins, sameOriginHost(request))) {
        throw new ApiError(
          403,
          'origin_not_allowed',
          'A cookie-authenticated request must come from this gateway\'s own origin.',
        );
      }
    }

    const context: RouteContext = {
      gateway,
      env,
      configPath: options.configPath,
      grants: options.grants,
      configCommands: options.configCommands,
      principal,
      params: resolved.params,
      url: requestUrl,
      request,
      response,
      startedAt,
      startup: options.startup,
      mintOneTimeToken: () => {
        if (!auth) {
          throw new ApiError(503, 'not_ready', 'The control API is not serving yet.');
        }
        return auth.mintOneTimeToken();
      },
      redeemOneTimeToken: (ott) => auth?.redeemOneTimeToken(ott),
      sessionCookie: (sessionId, secure) => auth?.sessionCookie(sessionId, secure) ?? '',
      withTurn: (sessionId, turnId, work) => stream?.withTurn(sessionId, turnId, work) ?? work(),
      watchTurn: (sessionId, turnId) => stream?.watchTurn(sessionId, turnId)
        ?? { reported: () => false, release: () => {} },
      credentialLinks,
      dispatches,
      version: CONTROL_API_VERSION,
    };

    const payload = await resolved.route.handler(context);
    if (payload === null) {
      // The handler wrote its own response (a redirect).
      return;
    }
    sendJson(response, response.statusCode, payload);
  };

  const handleRequest = async (
    gateway: Gateway,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    // Before anything is answered, the route that needs no credential
    // included: a rebinding page reaches every route a tunnel does.
    refuseForeignHost(request);
    const requestUrl = requestTarget(request, url ?? `http://${authority(host, 0)}`);
    if (requestUrl === undefined) {
      throw new ApiError(400, 'invalid_url', "This request's target is not a valid URL path.");
    }

    if (requestUrl.pathname.startsWith('/api/')) {
      await handleApiRequest(gateway, request, response, requestUrl);
      return;
    }

    // Everything outside /api is the dashboard's, and it is authenticated
    // too: the shell carries no data, but serving it to an unauthenticated
    // caller only invites confusion about what this port is.
    if (!auth?.authenticate(request)) {
      response.statusCode = 401;
      response.setHeader('content-type', 'text/html; charset=utf-8');
      response.setHeader('cache-control', 'no-store');
      response.end(
        '<!doctype html><meta charset="utf-8"><title>Not signed in · Stratus Agent</title>'
        + '<body style="font-family:system-ui;background:#05070f;color:#f3f7ff;padding:3rem">'
        + '<h1>Not signed in</h1><p>Run <code>stratus dashboard</code> to open an authenticated session.</p>',
      );
      return;
    }
    if (ui && (await ui.serve(requestUrl.pathname, response))) {
      return;
    }
    throw new ApiError(
      404,
      'no_dashboard',
      'This gateway serves the control API only. Install @stratusagent/dashboard for the web UI.',
    );
  };

  const handleUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    if (!hostAllowed(hostNames, request.headers.host)) {
      refuseUpgrade(socket, 403, 'Forbidden');
      return;
    }
    const requestUrl = requestTarget(request, url ?? `http://${authority(host, 0)}`);
    if (requestUrl === undefined) {
      refuseUpgrade(socket, 400, 'Bad Request');
      return;
    }
    if (requestUrl.pathname !== `${API_PREFIX}/events`) {
      refuseUpgrade(socket, 404, 'Not Found');
      return;
    }
    const principal = auth?.authenticate(request);
    if (!principal) {
      refuseUpgrade(socket, 401, 'Unauthorized');
      return;
    }
    // Treated as state-changing so a cookie upgrade with no Origin is
    // refused: WebSockets get no CORS protection at all, and every browser
    // sends an Origin on the handshake — so the only callers a missing one
    // can represent here are programmatic, and those use a bearer token.
    if (!originAllowed(principal, request.headers.origin, true, origins, sameOriginHost(request))) {
      refuseUpgrade(socket, 403, 'Forbidden');
      return;
    }

    const filter: EventFilter = {
      ...(requestUrl.searchParams.get('session') ? { sessionId: requestUrl.searchParams.get('session') as string } : {}),
      ...(requestUrl.searchParams.get('agent') ? { agentId: requestUrl.searchParams.get('agent') as string } : {}),
    };
    wss?.handleUpgrade(request, socket, head, (socket_) => {
      stream?.attach(socket_, filter);
    });
  };

  const writeGatewayInfo = async (): Promise<void> => {
    const infoPath = gatewayInfoPath(env);
    await mkdir(path.dirname(infoPath), { recursive: true, mode: 0o700 });
    await writeFile(
      infoPath,
      `${JSON.stringify({
        url,
        host,
        port: server ? (server.address() as { port: number }).port : undefined,
        pid: process.pid,
        version: CONTROL_API_VERSION,
        startedAt: new Date(startedAt).toISOString(),
      }, null, 2)}\n`,
      { mode: 0o600 },
    );
    // As with the token: writeFile's mode only applies on create, so an
    // existing file from a looser umask would keep its permissions.
    await chmod(infoPath, 0o600);
  };

  const removeGatewayInfo = async (): Promise<void> => {
    const infoPath = gatewayInfoPath(env);
    try {
      // Only ours. A second daemon that took the file over owns it now, and
      // deleting it would leave every client unable to find the live one.
      const existing = JSON.parse(await readFile(infoPath, 'utf8')) as { pid?: number };
      if (existing.pid !== process.pid) {
        return;
      }
    } catch {
      return;
    }
    await rm(infoPath, { force: true });
  };

  return {
    name: 'control-api',
    // A daemon whose API did not come up is one no `stratus` command and
    // no dashboard can reach, running on a home whose discovery file still
    // names whoever holds the port. The gateway would otherwise log the
    // bind failure and serve on without it — which is how a second
    // `stratus serve` on a home became a second daemon on its database.
    required: true,
    // The operator's surface: up while the gateway is held, so health can
    // be asked and the promotion sent.
    servesWhileHeld: true,

    get url() {
      return url;
    },

    get token() {
      return token;
    },

    adoptSessions(sessions) {
      if (auth) {
        auth.adoptSessions(sessions);
      } else {
        pendingSessions.push(...sessions);
      }
    },

    sessionsAtStop() {
      return sessionsWhenStopped;
    },

    async requestCredentialLink(request) {
      if (!url) {
        throw new Error('The control API is not serving yet.');
      }
      const { token, expiresAt } = credentialLinks.mint({
        requestId: request.requestId,
        agentId: request.agentId,
        agentName: request.agentName,
        name: request.name,
        scope: request.scope,
        ...(request.reason !== undefined ? { reason: request.reason } : {}),
        ...(request.env !== undefined ? { env: request.env } : {}),
      });
      const base = withoutTrailingSlashes(publicUrl ?? url);
      return {
        url: `${base}${API_PREFIX}/credential-links/${token}`,
        expiresAt: new Date(expiresAt).toISOString(),
        // Said so the agent can say it: a bound address handed to someone
        // on their phone is a link that silently fails to open.
        ...(publicUrl === undefined ? { localOnly: true } : {}),
      };
    },

    async start(gateway: Gateway) {
      startedAt = Date.now();
      ui = options.ui === false
        ? undefined
        : options.ui ?? await loadDashboardAssets();
      token = await ensureGatewayToken(env);
      auth = createAuthenticator({ token });
      auth.adoptSessions(pendingSessions);
      pendingSessions = [];
      stream = createEventStream(gateway);
      wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY_BYTES });

      server = createServer((request, response) => {
        // Tracked so stop() can let an answer already being written reach
        // its client before the sockets go — the 202 for the restart that
        // is stopping this server, above all.
        inflightResponses.add(response);
        const settled = (): void => {
          inflightResponses.delete(response);
          if (inflightResponses.size === 0) {
            responsesIdle?.();
          }
        };
        response.once('finish', settled);
        response.once('close', settled);
        void handleRequest(gateway, request, response).catch((error: unknown) => {
          if (!response.headersSent) {
            sendError(response, error);
            return;
          }
          warn(`control API failed after responding: ${error instanceof Error ? error.message : String(error)}`);
          response.end();
        });
      });
      server.on('upgrade', handleUpgrade);

      const listening = server;
      const asked = authority(host, options.port ?? DEFAULT_CONTROL_API_PORT);
      await new Promise<void>((resolve, reject) => {
        // The bind failing is the one start failure with a story worth
        // telling: another stratusd on this home, or another program on
        // the port. Node's own message names the address; this names what
        // to do about it.
        const onError = (error: Error): void => reject(new Error(
          `The control API could not listen on ${asked} (${error.message}). Another stratusd may be `
            + 'serving this address, or another program holds the port: pick a different one with `api.port` '
            + 'in the config or `stratus serve --api-port <port>`, or start with `--no-api`.',
        ));
        listening.once('error', onError);
        listening.listen(options.port ?? DEFAULT_CONTROL_API_PORT, host, () => {
          listening.off('error', onError);
          resolve();
        });
      });

      const address = listening.address();
      if (!address || typeof address === 'string') {
        throw new Error('The control API could not determine the address it bound.');
      }
      hostNames = allowedHostNames(address.address, host, publicUrl);
      url = `http://${authority(host, address.port)}`;
      origins = allowedOrigins(host, address.port);
      await writeGatewayInfo();
      log(ui
        ? `control API on ${url} — dashboard served there; token in ~/.stratus/gateway-token`
        : `control API on ${url} — token in ~/.stratus/gateway-token`);
    },

    async stop() {
      stream?.close();
      stream = undefined;
      // Sockets first: an open WebSocket keeps `server.close()` waiting
      // forever, and a drain that never finishes is a daemon that will not
      // shut down.
      wss?.clients.forEach((socket) => socket.terminate());
      wss?.close();
      wss = undefined;
      const closing = server;
      server = undefined;
      if (closing) {
        // Answers in flight first, bounded: every handler here answers in
        // milliseconds, and one that did not must not hold the drain.
        // `closeAllConnections` below would otherwise cut a response the
        // handler has already committed to — a "socket hang up" for the
        // caller whose request was the last thing this daemon did.
        if (inflightResponses.size > 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, IN_FLIGHT_RESPONSE_GRACE_MS);
            responsesIdle = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          responsesIdle = undefined;
        }
        await new Promise<void>((resolve) => {
          closing.close(() => resolve());
          closing.closeAllConnections?.();
        });
      }
      await removeGatewayInfo().catch(() => undefined);
      ui = undefined;
      // Kept for the process that replaces this one, in memory only. A
      // second stop() has no authenticator and keeps the first one's answer.
      if (auth) {
        sessionsWhenStopped = auth.exportSessions();
      }
      auth = undefined;
      url = undefined;
      token = undefined;
    },
  };
};
