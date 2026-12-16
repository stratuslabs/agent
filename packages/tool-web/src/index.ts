import { MAX_TIMER_DELAY_MS, originOf, type JsonObject, type Plugin, type Session, type Tool } from '@stratusagent/core';
import {
  assertRequestAllowed,
  egressPolicyFrom,
  requestThroughPolicy,
  type EgressPolicy,
} from '@stratusagent/egress';
import { resolvePluginAgentConfig } from '@stratusagent/plugins';

import { extractTitle, htmlToText } from './readability.ts';

export { decodeEntities, extractTitle, htmlToText } from './readability.ts';

const DEFAULT_MAX_BYTES = 400_000;
/**
 * The most text one call returns. Separate from `maxBytes`, which bounds
 * the download: a page is read whole up to that and handed back in slices
 * of this, so a long document is read in full over several calls rather
 * than cut off. Sized to stay inside what a model host will put in front
 * of the model as one tool result: Claude Code's harness swaps a larger
 * result for a file in its own directory, outside every root an agent can
 * read, and the agent sees only that the text existed.
 */
const DEFAULT_MAX_CHARS = 40_000;
/**
 * The most UTF-8 one page may weigh, whatever `maxChars` says. Characters
 * are a poor measure of tokens for dense text: 40,000 CJK characters are
 * well past Claude Code's ~25,000-token cap, while 40,000 characters of
 * English are about 10,000 tokens. Bytes track dense text better, so this
 * leaves an English page as it was and holds a CJK one to about 16,000.
 */
const PAGE_MAX_BYTES = 48 * 1024;
/** The most of a page's `<title>` returned; it is outside the page budget. */
const TITLE_MAX_CHARS = 300;
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_USER_AGENT = 'StratusAgent/0.5 (+https://github.com/stratuslabs/agent)';

export interface WebPluginConfig extends JsonObject {
  /** Reach addresses that are not globally routable. See the README. */
  allowPrivateAddresses?: boolean;
  /** Hosts exempt from the address check, by name or literal address. */
  allowedHosts?: string[];
  /** The only hosts reachable at all, when set. See the README. */
  onlyHosts?: string[];
  maxBytes?: number;
  /** The most text one call returns; the rest is read with `offset`. */
  maxChars?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  userAgent?: string;
}

/**
 * A limit under one counts as not set, as zero does. The manifest holds
 * the operator's limits to whole numbers, but a call's own `maxBytes` is
 * any number, and 0.5 used to return an empty body marked truncated.
 */
const asNumber = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 1 ? value : fallback;

/**
 * `maxRedirects` is the one limit where zero means something: follow none,
 * so the first redirect is refused. It used to count as not set, and the
 * default five applied to an operator who had turned redirects off.
 */
const asRedirectLimit = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;

/**
 * A per-call `maxBytes` may narrow the operator's cap, never raise it. A
 * cap the model can lift is not one: a fetch of a 300 MB body asked for
 * `maxBytes: 50000000`, got 50 MB of it, and took the daemon from 278 MB to
 * 1.1 GB resident on the way.
 */
const narrowed = (requested: unknown, cap: number): number => Math.min(asNumber(requested, cap), cap);

const settingsFor = (config: JsonObject, session: Session) => {
  // Per call, from the session: an agent allowed to reach an internal host
  // is a decision about that agent, and closing over it at setup would
  // give the exemption to everyone.
  const resolved = resolvePluginAgentConfig(config, session.agent.id);
  const policy: EgressPolicy = egressPolicyFrom(resolved);
  return {
    policy,
    maxBytes: asNumber(resolved.maxBytes, DEFAULT_MAX_BYTES),
    maxChars: asNumber(resolved.maxChars, DEFAULT_MAX_CHARS),
    // Held to Node's longest timer: past it, a timeout fires at once instead of later.
    timeoutMs: Math.min(asNumber(resolved.timeoutMs, DEFAULT_TIMEOUT_MS), MAX_TIMER_DELAY_MS),
    maxRedirects: asRedirectLimit(resolved.maxRedirects, DEFAULT_MAX_REDIRECTS),
    userAgent: typeof resolved.userAgent === 'string' ? resolved.userAgent : DEFAULT_USER_AGENT,
  };
};

const isRedirect = (status: number): boolean => status >= 300 && status < 400;

/**
 * Whether a hop stays on the site a call was judged on: the same origin, or
 * the same host moved from `http:` to `https:` on default ports. The upgrade
 * is allowed because it is what nearly every `http://` URL answers with, and
 * it reaches the same host over a strictly safer channel. Nothing else is:
 * `example.com` to `www.example.com` is another origin, and so is a
 * downgrade, because a grant names an origin and means exactly that one.
 */
const staysOnSite = (judged: string, next: string): boolean => {
  if (originOf(judged) === originOf(next)) {
    return true;
  }
  const from = new URL(judged);
  const to = new URL(next);
  return from.protocol === 'http:' && to.protocol === 'https:'
    && from.hostname === to.hostname && from.port === '' && to.port === '';
};

const contentTypeOf = (headers: Record<string, unknown>): string =>
  String(headers['content-type'] ?? '').toLowerCase();

/**
 * Fetch a URL, following redirects **one validated hop at a time**.
 *
 * The loop is here rather than in the HTTP client for one reason: every hop
 * is a new request to a new host, and a client that followed redirects for
 * us would resolve and connect to hosts nothing checked. An approved public
 * URL that answers `302 Location: http://169.254.169.254/` is exactly the
 * attack, and it is defeated by the second hop facing the policy the same
 * way the first one did.
 */
export const fetchThroughPolicy = async (
  rawUrl: string,
  options: {
    policy?: EgressPolicy;
    maxBytes?: number;
    timeoutMs?: number;
    maxRedirects?: number;
    userAgent?: string;
    signal?: AbortSignal;
    /**
     * Stop at a redirect to another site instead of following it, and
     * report where it pointed as `leftSite`. `web.fetch` sets this: it is
     * judged by the origin of the URL it was given, so following a
     * redirect elsewhere would carry a call approved for one site to
     * another (an open redirect on a granted site would reach anywhere).
     */
    stayOnSite?: boolean;
  } = {},
): Promise<{
  url: string;
  status: number;
  contentType: string;
  body: string;
  truncated: boolean;
  hops: string[];
  leftSite?: string;
}> => {
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const hops: string[] = [];
  let current = assertRequestAllowed(rawUrl, options.policy ?? {}).href;
  // One budget for the whole exchange, not one per hop. Each hop is its own
  // request with its own timer, and a fresh timer per hop let a chain of
  // slow redirects multiply the configured timeout by the redirect limit:
  // four hops at three seconds each answered after twelve seconds under a
  // five-second timeout, which is not what "give up on the whole exchange"
  // promises.
  const deadline = options.timeoutMs === undefined ? undefined : Date.now() + options.timeoutMs;
  const timedOut = (): Error =>
    new Error(`Timed out after ${options.timeoutMs}ms across ${hops.length - 1} redirect(s) starting at ${rawUrl}`);

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    hops.push(current);
    const remainingMs = deadline === undefined ? undefined : deadline - Date.now();
    if (remainingMs !== undefined && remainingMs <= 0) {
      throw timedOut();
    }
    let response;
    try {
      response = await requestThroughPolicy(current, {
        ...(options.policy ? { policy: options.policy } : {}),
        headers: { 'user-agent': options.userAgent ?? DEFAULT_USER_AGENT, accept: 'text/html,text/plain;q=0.9,*/*;q=0.5' },
        ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
        ...(remainingMs === undefined ? {} : { timeoutMs: remainingMs }),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      // A hop that ran out the shared budget reports the budget, not the
      // sliver of it that this hop was left.
      if (deadline !== undefined && hops.length > 1 && Date.now() >= deadline) {
        throw timedOut();
      }
      throw error;
    }

    const location = response.headers.location;
    if (isRedirect(response.status) && typeof location === 'string' && location.length > 0) {
      // Resolved against the current URL, then checked from scratch — a
      // relative redirect is still a new destination.
      // The address policy first: a hop it refuses is refused with its own
      // reason, whether or not the hop also leaves the site.
      const next = assertRequestAllowed(new URL(location, current).href, options.policy ?? {}).href;
      if (options.stayOnSite === true && !staysOnSite(hops[0] ?? current, next)) {
        return {
          url: current,
          status: response.status,
          contentType: contentTypeOf(response.headers as Record<string, unknown>),
          body: '',
          truncated: false,
          hops,
          leftSite: next,
        };
      }
      current = next;
      continue;
    }

    return {
      url: current,
      status: response.status,
      contentType: contentTypeOf(response.headers as Record<string, unknown>),
      body: response.body,
      truncated: response.truncated,
      hops,
    };
  }

  throw new Error(`Too many redirects (${maxRedirects}) starting at ${rawUrl}`);
};

/**
 * One call's slice of a page's text, at most `maxChars` UTF-16 units and
 * `PAGE_MAX_BYTES` of UTF-8 as it will be sent (inside a JSON string, so a
 * quote or a control character weighs its escape), and always at least one
 * whole character. Cut
 * at code-point boundaries on both ends: a lone half of a surrogate pair
 * on either side would mean the pages no longer join back into the text.
 */
const pageOf = (whole: string, requested: unknown, maxChars: number): {
  text: string;
  offset: number;
  nextOffset?: number;
  paged: boolean;
} => {
  const asked = typeof requested === 'number' && Number.isFinite(requested) && requested > 0
    ? Math.min(Math.floor(requested), whole.length)
    : 0;
  let offset = asked;
  // An offset the caller chose can land on a pair's second half; start at
  // the whole character instead (the answer's offset says where).
  if (offset > 0 && offset < whole.length) {
    const first = whole.charCodeAt(offset);
    const before = whole.charCodeAt(offset - 1);
    if (first >= 0xdc00 && first <= 0xdfff && before >= 0xd800 && before <= 0xdbff) {
      offset -= 1;
    }
  }
  let end = offset;
  let bytes = 0;
  while (end < whole.length) {
    const point = whole.codePointAt(end)!;
    const units = point > 0xffff ? 2 : 1;
    const weight = point === 0x22 || point === 0x5c || point === 0x0a || point === 0x0d || point === 0x09 || point === 0x08 || point === 0x0c
      ? 2
      : point < 0x20 ? 6 : point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
    if (end > offset && (end + units - offset > maxChars || bytes + weight > PAGE_MAX_BYTES)) {
      break;
    }
    end += units;
    bytes += weight;
  }
  const nextOffset = end < whole.length ? end : undefined;
  return {
    text: whole.slice(offset, end),
    offset,
    ...(nextOffset === undefined ? {} : { nextOffset }),
    // A caller who asked for an offset is told where the page started,
    // even when that turned out to be the beginning.
    paged: asked > 0 || nextOffset !== undefined,
  };
};

/** Media types that are never text, whatever their first bytes hold. */
const NEVER_TEXT = /^(?:application\/pdf|(?:image|audio|video|font)\/.+)$/;
/** Media types a server declares as text: any `text/`, and any `+xml` or `+json` (an SVG is an image). */
const DECLARED_TEXT = /^text\/|\+(?:xml|json)$/;

/**
 * The media type of a response that is not text (empty when the server
 * sent none), or `undefined` when it is text.
 *
 * Every body arrives decoded as text, so a PDF or an image read that way is
 * a page of replacement characters. Handed to a model with a `nextOffset`
 * to read on, it costs a page of tokens a call, and the model may describe
 * what it never read. Judged by the type of a document that is never text,
 * even when no NUL happens to show (a small PDF), and otherwise as `fs.read`
 * judges a file, by a NUL in it. Servers label plenty of text files
 * `application/octet-stream` or send no type, so those go by the bytes. A
 * type the server declares as text is taken at its word, as it always has
 * been: a page with a stray NUL is still a page.
 */
const binaryMediaType = (contentType: string, body: string): string | undefined => {
  const mediaType = contentType.split(';')[0]!.trim();
  if (DECLARED_TEXT.test(mediaType)) {
    return undefined;
  }
  return NEVER_TEXT.test(mediaType) || body.includes('\u0000') ? mediaType : undefined;
};

const createFetchTool = (config: JsonObject): Tool => ({
  name: 'web.fetch',
  activity: 'reading a web page',
  description: 'Retrieve a URL and return its readable text. No browser, no JavaScript. A binary response (a PDF, an image) is named, not returned.',
  // Gated: it reaches a service outside Stratus, on an address an agent
  // chose. The address policy decides *where*; approval decides *whether*.
  risk: 'gated',
  // Every result is a document somebody else wrote — the body, and the
  // page-supplied title with it. Declared once rather than marked per call
  // because there is no call for which it is not true.
  outputTrust: 'external',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string' },
      maxBytes: { type: 'number' },
      raw: { type: 'boolean', description: 'Return the body as received, without text extraction.' },
      offset: { type: 'number', description: 'Start this many characters into the text. A long page returns nextOffset; pass it here to read on.' },
    },
    required: ['url'],
  },
  /**
   * Judged by the site it is pointed at, so "always allow" can mean one
   * site rather than every URL. Read from the input, which for this tool is
   * the action itself rather than a claim about it: `execute` requests
   * exactly this origin and stops at any redirect that leaves it
   * (`stayOnSite`). See `Tool.originFor`.
   */
  originFor(_session, input) {
    return typeof input.url === 'string' ? originOf(input.url) : undefined;
  },
  async execute(input, session, context) {
    const url = typeof input.url === 'string' ? input.url : '';
    if (!url) {
      throw new Error('url is required.');
    }
    const settings = settingsFor(config, session);
    const response = await fetchThroughPolicy(url, {
      policy: settings.policy,
      maxBytes: narrowed(input.maxBytes, settings.maxBytes),
      timeoutMs: settings.timeoutMs,
      maxRedirects: settings.maxRedirects,
      userAgent: settings.userAgent,
      stayOnSite: true,
      ...(context?.signal ? { signal: context.signal } : {}),
    });

    if (response.leftSite !== undefined) {
      // Not an error: the request worked, and the agent decides whether
      // the other site is worth a call of its own, which is judged (and
      // asked about, when it needs to be) like any other.
      return {
        url: response.url,
        status: response.status,
        redirectedTo: response.leftSite,
        ...(response.hops.length > 1 ? { redirects: response.hops } : {}),
        text: `Redirected to ${response.leftSite}, a different site from the one this call was approved for, `
          + 'so it was not followed. Call web.fetch on that URL to fetch it.',
        truncated: false,
      };
    }

    // Before `raw` and before paging: a JSON string cannot carry the bytes
    // as received, so raw has nothing truer to give, and there is no page
    // of them worth reading on to.
    const binary = binaryMediaType(response.contentType, response.body);
    if (binary !== undefined) {
      return {
        url: response.url,
        status: response.status,
        contentType: response.contentType,
        ...(response.hops.length > 1 ? { redirects: response.hops } : {}),
        binary: true,
        text: `${binary ? `The response is ${binary}, which is not text.` : 'The response is binary and has no content type.'} `
          + 'web.fetch returns text only, so none of it is shown.',
        truncated: response.truncated,
      };
    }

    const html = response.contentType.includes('html');
    const whole = input.raw === true || !html ? response.body : htmlToText(response.body);
    const fullTitle = html ? extractTitle(response.body) : undefined;
    // A title is page-supplied too, and not paged: cut a long one at a
    // code-point boundary so it cannot carry the result past the budget.
    const titlePoints = fullTitle === undefined ? [] : Array.from(fullTitle);
    const title = titlePoints.length > TITLE_MAX_CHARS
      ? `${titlePoints.slice(0, TITLE_MAX_CHARS).join('')}…`
      : fullTitle;
    const page = pageOf(whole, input.offset, settings.maxChars);

    return {
      url: response.url,
      status: response.status,
      contentType: response.contentType,
      ...(title ? { title } : {}),
      // Named `redirects` rather than left implicit: an agent that followed
      // a link somewhere else should be able to say where it ended up.
      ...(response.hops.length > 1 ? { redirects: response.hops } : {}),
      text: page.text,
      // Paging fields only when the text did not fit in one call, so a
      // short page reads exactly as it always has. `truncated` stays the
      // download's own: true means the body was cut at `maxBytes` and no
      // offset will reach past that.
      ...(page.paged ? { offset: page.offset, totalChars: whole.length } : {}),
      ...(page.nextOffset === undefined ? {} : { nextOffset: page.nextOffset }),
      truncated: response.truncated,
    };
  },
});

/**
 * The `web` toolset: one tool, deliberately.
 *
 * This is the capability an agent reaches for twenty times for every once
 * it needs a browser, and paying Chromium's startup and memory for it is
 * the wrong trade. Search is not here and is not coming: every backend
 * needs a vendor key and a commercial relationship, so `web.search` belongs
 * to the ecosystem.
 */
export const createWebPlugin = (config: JsonObject = {}): Plugin => ({
  name: '@stratusagent/tool-web',
  setup(context) {
    context.tools.register(createFetchTool(config));
  },
});

/** The loader's ABI. See `docs/architecture/plugins.md`. */
export const createPlugin = createWebPlugin;
