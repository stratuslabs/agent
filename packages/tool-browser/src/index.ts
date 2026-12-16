import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import {
  originOf,
  IMAGE_ATTACHMENT_MAX_BYTES,
  MAX_TIMER_DELAY_MS,
  type AgentWorkspaces,
  type JsonObject,
  type JsonValue,
  type Plugin,
  type Session,
  type Tool,
} from '@stratusagent/core';
import { assertRequestAllowed, egressPolicyFrom, type EgressPolicy } from '@stratusagent/egress';
import { resolvePluginAgentConfig, workspacePreparer, type OptionalModuleHost } from '@stratusagent/plugins';

import { createPlaywrightDriver, type BrowserDriver, type PageLike, type RouteLike } from './driver.ts';
import { BrowserSessionPool } from './sessions.ts';

export {
  createPlaywrightDriver,
  type BrowserContextLike,
  type BrowserDriver,
  type BrowserLike,
  type LaunchOptions,
  type PageLike,
  type PlaywrightDriverOptions,
  type RouteLike,
} from './driver.ts';
export { BrowserSessionPool, type SessionPoolOptions } from './sessions.ts';

const DEFAULT_NAVIGATION_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_TEXT_BYTES = 100_000;

export interface BrowserPluginConfig extends JsonObject {
  allowPrivateAddresses?: boolean;
  allowedHosts?: string[];
  onlyHosts?: string[];
  headless?: boolean;
  /**
   * Chromium's own sandbox, on by default. `false` is for a host that
   * cannot start it (a daemon inside sandbox-exec, a container without
   * user namespaces), and runs pages without it. Unset, the default comes
   * from `STRATUS_BROWSER_CHROMIUM_SANDBOX`, which the Docker `browser`
   * image sets to `false`.
   */
  chromiumSandbox?: boolean;
  executablePath?: string;
  channel?: string;
  idleMs?: number;
  maxContexts?: number;
  maxTextBytes?: number;
  navigationTimeoutMs?: number;
  /**
   * A root this plugin appends the agent id to. Only an operator sets it
   * now — the host answers per agent through the `workspaces` seam — and
   * setting it still relocates where screenshots land.
   */
  workspaceRoot?: string;
}

const asNumber = (value: JsonValue | undefined, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;

// A per-call `maxBytes` may narrow the operator's `maxTextBytes`, never
// raise it — a cap the model can lift by naming a bigger number is not one.
// It counts whole bytes: a fraction is rounded down, and one under 1 counts
// as not set, so `maxBytes: 0.5` gets the operator's cap, not an empty page.
const narrowed = (requested: JsonValue | undefined, cap: number): number =>
  typeof requested === 'number' && requested >= 1 ? Math.min(Math.floor(requested), cap) : cap;

const settingsFor = (config: JsonObject, session: Session, workspaces: AgentWorkspaces | undefined) => {
  const resolved = resolvePluginAgentConfig(config, session.agent.id);
  const policy = egressPolicyFrom(resolved);
  const workspaceRoot = typeof resolved.workspaceRoot === 'string' ? resolved.workspaceRoot : undefined;
  return {
    policy,
    maxTextBytes: asNumber(resolved.maxTextBytes, DEFAULT_MAX_TEXT_BYTES),
    // Held to Node's longest timer: past it, a timeout fires at once instead of later.
    navigationTimeoutMs: Math.min(asNumber(resolved.navigationTimeoutMs, DEFAULT_NAVIGATION_TIMEOUT_MS), MAX_TIMER_DELAY_MS),
    // The resolver, not its answer, and every tool here takes these
    // settings: asking creates the workspace and settles its permissions,
    // so resolving eagerly would let a workspace that cannot be made stop
    // `browser.goto`, `browser.read`, a click or a keystroke — none of
    // which writes a file. Only `browser.screenshot` asks.
    //
    // Resolved per call and through the shared rule: appending the agent id
    // here is what made this plugin one of five copies of a layout that
    // then moved. See `workspaceResolver`, whose preparing twin this is.
    workspace: (): string | undefined => workspacePreparer(workspaces, workspaceRoot)?.(session.agent.id),
  };
};

/**
 * Text as a reader would see it, extracted in the page.
 *
 * `innerText` respects what is visible only on an element that is being
 * rendered — on anything else it is the raw text content. This used to
 * remove the furniture from a *clone*, which is never rendered, so every
 * `hidden` element and every `display: none` class came back as text, the
 * paragraphs run together. Checked in Chromium, not assumed: the clone read
 * `visibleHIDDEN_ATTRINLINE_NONECLASS_NONE…` where the live page read
 * `visible`.
 *
 * So the furniture is hidden in the live page instead, through each
 * element's own `style` object, all inside this one synchronous call — no
 * page script runs in between, and the layout `innerText` forces is the
 * page's own minus the furniture. Not by an inserted `<style>`: a page
 * whose Content-Security-Policy forbids inline styles ignores that
 * element, and the furniture would come back as text. Setting a property
 * through the CSSOM is not governed by that policy.
 *
 * Put back in two steps, because touching one property re-serializes the
 * whole attribute (`COLOR : red;;` comes back `color: red;`) and a read
 * must not change what a page compares or selects on. The property first,
 * through the CSSOM, since under that same policy a re-set attribute is
 * not applied and would leave the element hidden; then the attribute
 * string itself, only where it now differs, so a page whose styles never
 * needed it sees no write it would report as a violation.
 *
 * The container is the first `article` or `main` that is rendered and
 * shows some text, else the body. "Rendered" is the one thing checked on
 * the element itself, because it is the one case `innerText` gets wrong:
 * on an element with no box — `display: none`, or inside one — it hands
 * back the raw text, which makes an invisible `<article>` the easiest
 * place on a page to put words for the agent alone. `display: contents`
 * has no box either and is rendered all the same. Everything else is left
 * to `innerText`, which already reads `visibility` per node: an article
 * that is `visibility: hidden` reads empty and is passed over, and a
 * hidden body with a visible child reads as that child. Checked in
 * Chromium for each, not assumed.
 *
 * This matches what a reader sees; it is not an injection filter, and text
 * a page shows only to a model (white on white, off-screen) still arrives.
 */
const READABLE_TEXT_SCRIPT = `(() => {
  const hidden = [];
  for (const element of document.querySelectorAll('script, style, noscript, svg, nav, header, footer, aside, form')) {
    if (!(element.style instanceof CSSStyleDeclaration)) continue;
    hidden.push({
      element,
      attribute: element.getAttribute('style'),
      value: element.style.getPropertyValue('display'),
      priority: element.style.getPropertyPriority('display'),
    });
    element.style.setProperty('display', 'none', 'important');
  }
  try {
    const unrendered = (element) => !element.checkVisibility() && getComputedStyle(element).display !== 'contents';
    const main = [...document.querySelectorAll('article, main')]
      .find((element) => !unrendered(element) && element.innerText.trim() !== '') ?? document.body;
    return main && !unrendered(main) ? main.innerText : '';
  } finally {
    for (const { element, attribute, value, priority } of hidden) {
      if (value === '') {
        element.style.removeProperty('display');
      } else {
        element.style.setProperty('display', value, priority);
      }
      if (element.getAttribute('style') !== attribute) {
        if (attribute === null) {
          element.removeAttribute('style');
        } else {
          element.setAttribute('style', attribute);
        }
      }
    }
  }
})()`;

/**
 * The request-level half of the address policy, inside the browser.
 *
 * The proxy the browser is launched through owns every connection it makes,
 * which is what defeats rebinding — but a `file:` or `data:` URL never
 * reaches a proxy, and Chromium runs as the daemon user. So schemes are
 * refused here, on every request the page makes: the navigation itself,
 * each redirect, and every subresource.
 */
const guardRequests = async (
  page: PageLike,
  policy: EgressPolicy,
  record: (entry: string) => void,
): Promise<void> => {
  await page.route('**/*', async (route: RouteLike) => {
    const url = route.request().url();
    try {
      assertRequestAllowed(url, policy);
      await route.continue();
    } catch (error) {
      record(`${url} — ${error instanceof Error ? error.message : String(error)}`);
      await route.abort('blockedbyclient');
    }
  });
};

interface BrowserRuntime {
  pool: BrowserSessionPool;
  /** `title`, `evaluate`, and their like on a page, bounded by the session's navigation timeout. */
  ask<T>(session: Session, page: PageLike, what: string, work: () => Promise<T>, timeoutMs: number): Promise<T>;
  /**
   * What each conversation's own page was refused, keyed by session.
   *
   * Per session because these are URLs the *page* asked for, and a
   * `file:` path or a query string from one agent's browsing is not
   * another agent's to read — the contexts are isolated, and a report
   * assembled from a process-wide list would hand back what that
   * isolation exists to prevent.
   */
  blocked: Map<string, string[]>;
  /**
   * The origin each conversation was last *reported* to be on, written by
   * `browser.act`'s `originFor` and consumed by its `execute`.
   *
   * The kernel reads `originFor` immediately before it dispatches, so this
   * holds the origin the call was judged on — which is what lets `execute`
   * check the page it opens without the tool knowing anything about
   * grants. A call that arrives with nothing recorded (a host whose runner
   * never asks) is executed as before rather than refused.
   *
   * `null` is a *judgement*, and distinct from an absent key. A
   * conversation judged while it had no origin at all — never navigated,
   * or its context swept — records `null`, so a page that acquires one
   * before the action runs is caught like any other move. An absent key
   * means nobody asked, which is a host whose runner does not call this
   * hook, and those execute as before rather than being refused. Letting
   * absence stand for both, as this first did, silently skipped the check
   * for exactly the originless case.
   *
   * A getter with a side effect is not the house style, and it is
   * deliberate here: the alternative is `execute` reading the origin
   * itself, which would compare a value taken *after* the kernel's check
   * rather than the one the kernel used. What it keeps is bounded — an
   * entry is consumed by the `execute` it was written for, dropped when
   * its page is evicted, and the map is capped so that calls which are
   * judged and then denied cannot accumulate one per session for the life
   * of a daemon.
   */
  reportedOrigins: Map<string, string | null>;
  pageFor(session: Session): Promise<PageLike>;
}

/**
 * What was refused while this session's page was loading, from both halves
 * of the policy: the scheme guard inside the browser, and the proxy that
 * owns the connections. Reported to the agent because a page that renders
 * empty because its requests were blocked is otherwise a mystery it retries.
 *
 * Each refusal is reported once — this drains what it reports — so a
 * result names what happened since the last one, not everything that ever
 * did. Called once per result, for the same reason.
 */
const refusalsFor = (runtime: BrowserRuntime, session: Session): string[] => {
  const inBrowser = runtime.blocked.get(session.id) ?? [];
  runtime.blocked.delete(session.id);
  return [...inBrowser, ...runtime.pool.refusalsFor(session.id)].slice(-10);
};

/**
 * Bound a page operation Playwright does not bound itself. `evaluate` and
 * `title` run on the page's main thread, and a page whose script is
 * spinning never answers either — `browser.read` on one hung until the idle
 * sweep happened to close the context under it: forty seconds in a probe,
 * five minutes at the default `idleMs`, on a call a human had approved.
 * The page will not come back, so its context is closed and the error says
 * the next call opens a fresh one.
 */
const answeredWithin = async <T>(
  work: Promise<T>,
  timeoutMs: number,
  describe: () => string,
  giveUp: () => Promise<void>,
): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(describe())), timeoutMs);
  });
  try {
    return await Promise.race([work, expired]);
  } catch (error) {
    if (timer !== undefined && error instanceof Error && error.message === describe()) {
      // The abandoned operation settles later, when the context goes;
      // nobody is listening for that, and it must not surface as unhandled.
      work.catch(() => {});
      // The teardown is bounded too: closing a context on a transport this
      // wedged can hang the way the page did, and waiting on it would make
      // the timeout a promise this call still broke. Past the bound the
      // close carries on unwaited — the pool forgot the context the moment
      // the release began, so the next call opens a fresh one either way.
      await within(giveUp().catch(() => undefined), timeoutMs);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
};

/** Resolves when `work` settles or `ms` pass, whichever is first. */
const within = (work: Promise<void>, ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    void work.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });

/**
 * How long closing a stopped action's context is waited for. Well inside
 * the 2 seconds a stopped turn gives a tool to answer for itself, so the
 * agent reads what happened here instead of "left behind". A close that
 * takes longer carries on unwaited; the pool has already forgotten the
 * context, so the next call opens a fresh one either way.
 */
const STOPPED_TEARDOWN_MS = 1_000;

/**
 * Waits for an action on the page unless the turn is stopped first.
 *
 * Playwright's click and fill wait for their element, up to the navigation
 * timeout, and take no abort signal. Left running after a stop, the action
 * lands whenever the element shows up: after the person said stop, and
 * after the kernel has reported the call as left behind. Closing the
 * conversation's context is the one thing that ends that wait, so a stop
 * does that (bounded, like the busy-page teardown) and the call fails at
 * once with `describe()`.
 */
const unlessStopped = async (
  work: Promise<void>,
  signal: AbortSignal | undefined,
  giveUp: () => Promise<void>,
  describe: () => string,
): Promise<void> => {
  if (signal === undefined) {
    return work;
  }
  let onAbort = (): void => undefined;
  const stopped = new Promise<'stopped'>((resolve) => {
    onAbort = () => resolve('stopped');
  });
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) {
    onAbort();
  }
  try {
    if (await Promise.race([work, stopped]) !== 'stopped') {
      return;
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  // The abandoned action rejects when its context goes; nobody is
  // listening for that, and it must not surface as unhandled.
  work.catch(() => {});
  await within(giveUp().catch(() => undefined), STOPPED_TEARDOWN_MS);
  throw new Error(describe());
};

/**
 * How many judgements are kept at once. Generous next to `maxContexts`,
 * because a call that is judged and then *denied* never reaches the
 * `execute` that would consume its entry, and only the next call for that
 * conversation replaces it. Insertion-ordered, so the oldest goes first;
 * an entry that far back describes a call long since finished, and losing
 * it costs a check nothing was waiting on.
 */
const REPORTED_ORIGIN_LIMIT = 64;

/** Record a judgement, oldest evicted once the cap is reached. */
const rememberReportedOrigin = (
  reported: Map<string, string | null>,
  sessionId: string,
  origin: string | null,
): void => {
  // Deleted first so a repeat becomes the newest again rather than keeping
  // the position it was first inserted at.
  reported.delete(sessionId);
  reported.set(sessionId, origin);
  if (reported.size > REPORTED_ORIGIN_LIMIT) {
    const oldest = reported.keys().next().value;
    if (oldest !== undefined) {
      reported.delete(oldest);
    }
  }
};

// The cap is in UTF-8 bytes, as its name says, not UTF-16 units: cutting
// the string itself kept up to three times the cap of a non-Latin page and
// could end on half an emoji. The decoder returns only whole characters, so
// one the cap would split is left off.
const truncate = (value: string, maxBytes: number): { text: string; truncated: boolean } => {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) {
    return { text: value, truncated: false };
  }
  const kept = new StringDecoder('utf8').write(Buffer.from(value, 'utf8').subarray(0, maxBytes));
  return { text: `${kept}\n… truncated at ${maxBytes} bytes`, truncated: true };
};

const navigate = async (
  page: PageLike,
  rawUrl: string,
  policy: EgressPolicy,
  timeoutMs: number,
): Promise<number | undefined> => {
  // Before navigation, not after: a `file:///…/credentials.json` must never
  // be handed to the browser at all, because by the time an interception
  // handler sees it the read has a chance to have happened.
  const url = assertRequestAllowed(rawUrl, policy);
  const response = await page.goto(url.href, { timeout: timeoutMs, waitUntil: 'load' });
  return response?.status();
};

const screenshotDirectoryFor = async (workspace: string | undefined): Promise<string> => {
  if (!workspace) {
    throw new Error(
      'browser.screenshot has nowhere to write. Set workspaceRoot for @stratusagent/tool-browser, '
      + 'or run through a daemon that supplies it.',
    );
  }
  // Inside the agent's own workspace, which the host resolved: an agent's
  // output is that agent's, and a shared scratch directory is two agents
  // reading each other's screenshots.
  const directory = path.join(workspace, 'screenshots');
  await mkdir(directory, { recursive: true });
  return directory;
};

/** How many names one moment's screenshot tries before it gives up. */
const SCREENSHOT_NAME_ATTEMPTS = 20;

/**
 * Save `data` as a new file in `directory`, named for `now`, and return
 * its path. Only ever a new file (`wx`): the daemon writes it, and no
 * sandbox holds the daemon, while the workspace is the agent's shell's to
 * put links in. A write through a link at the name would put these bytes
 * over whatever it reached, so a name already taken, link or file, is
 * passed over for the next.
 */
const saveScreenshot = async (directory: string, now: number, data: Buffer): Promise<string> => {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  for (let attempt = 1; attempt <= SCREENSHOT_NAME_ATTEMPTS; attempt += 1) {
    const target = path.join(directory, attempt === 1 ? `${stamp}.png` : `${stamp}-${attempt}.png`);
    try {
      await writeFile(target, data, { flag: 'wx' });
      return target;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }
    }
  }
  throw new Error(
    `browser.screenshot found ${SCREENSHOT_NAME_ATTEMPTS} names for ${stamp} already taken in ${directory}, so the screenshot was not saved. Try again.`,
  );
};

const createTools = (
  config: JsonObject,
  runtime: BrowserRuntime,
  workspaces: AgentWorkspaces | undefined,
  now: () => number,
): Tool[] => {
  const goto: Tool = {
    name: 'browser.goto',
    activity: 'opening a web page',
    description: 'Open a URL in this conversation’s browser page.',
    risk: 'gated',
    // Every one of these four returns a page-supplied `title`, and `read`
    // returns the page's text: the most attacker-controlled surface in the
    // repository, reached by a page the agent was merely pointed at. All
    // four declare it, not only the one that obviously reads.
    outputTrust: 'external',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string' } },
      required: ['url'],
    },
    async execute(input, session) {
      const settings = settingsFor(config, session, workspaces);
      const page = await runtime.pageFor(session);
      const status = await navigate(page, String(input.url ?? ''), settings.policy, settings.navigationTimeoutMs);
      // Everything that can still fail first, and the drain last: the
      // refusal list is emptied by reading it, so a `title()` that throws
      // after the drain would take the refusals with it and no result
      // would ever carry them.
      const title = await runtime.ask(session, page, 'its title', () => page.title(), settings.navigationTimeoutMs);
      const blockedRequests = refusalsFor(runtime, session);
      return {
        url: page.url(),
        ...(status === undefined ? {} : { status }),
        title,
        ...(blockedRequests.length > 0 ? { blockedRequests } : {}),
      };
    },
  };

  const read: Tool = {
    name: 'browser.read',
    activity: 'reading a web page',
    description: 'Read the current page as text, optionally navigating first.',
    risk: 'gated',
    outputTrust: 'external',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string' }, maxBytes: { type: 'number' } },
    },
    async execute(input, session) {
      const settings = settingsFor(config, session, workspaces);
      const page = await runtime.pageFor(session);
      if (typeof input.url === 'string' && input.url.length > 0) {
        await navigate(page, input.url, settings.policy, settings.navigationTimeoutMs);
      }
      const extracted = await runtime.ask(session, page, 'its text', () => page.evaluate(READABLE_TEXT_SCRIPT), settings.navigationTimeoutMs);
      const { text, truncated } = truncate(
        typeof extracted === 'string' ? extracted : '',
        narrowed(input.maxBytes, settings.maxTextBytes),
      );
      const title = await runtime.ask(session, page, 'its title', () => page.title(), settings.navigationTimeoutMs);
      const blockedRequests = refusalsFor(runtime, session);
      return {
        url: page.url(),
        title,
        text,
        truncated,
        ...(blockedRequests.length > 0 ? { blockedRequests } : {}),
      };
    },
  };

  const screenshot: Tool = {
    name: 'browser.screenshot',
    activity: 'taking a screenshot',
    description: 'Save a screenshot of the current page, return its path, and show it to you as an image.',
    risk: 'gated',
    outputTrust: 'external',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string' }, fullPage: { type: 'boolean' } },
    },
    async execute(input, session, context) {
      const settings = settingsFor(config, session, workspaces);
      const page = await runtime.pageFor(session);
      if (typeof input.url === 'string' && input.url.length > 0) {
        await navigate(page, input.url, settings.policy, settings.navigationTimeoutMs);
      }
      const directory = await screenshotDirectoryFor(settings.workspace());
      // Taken as bytes and saved here, never handed a path: Playwright
      // writes through a link at the path it is given.
      const data = await page.screenshot({ fullPage: input.fullPage === true });
      const target = await saveScreenshot(directory, now(), data);
      // Shown, not only saved: an agent asked whether a page looks right
      // has to see it. Said either way, so a screenshot the model was not
      // shown is never answered as if it had been.
      let shown: JsonObject = { shown: false, reason: 'This runtime cannot show images to the model.' };
      if (context?.attachImage) {
        try {
          // From the bytes taken, not the file: by now the name could be a
          // link to something else. Sized before it is encoded: a
          // full-page capture of a long page can run to tens of megabytes,
          // and encoding that only to refuse it is a memory spike for
          // nothing.
          if (data.length > IMAGE_ATTACHMENT_MAX_BYTES) {
            throw new Error(`The screenshot is ${data.length} bytes, over the ${IMAGE_ATTACHMENT_MAX_BYTES}-byte limit for one image; try without fullPage.`);
          }
          context.attachImage({ mediaType: 'image/png', data: data.toString('base64'), name: path.basename(target) });
          shown = { shown: true };
        } catch (error) {
          shown = { shown: false, reason: error instanceof Error ? error.message : String(error) };
        }
      }
      // `file`, because that is the key a channel already acts on: an ok
      // result carrying `file` (or `files`) is delivered as an attachment,
      // which is how "screenshot example.com and show me" ends with a
      // picture in Slack rather than a path nobody can open. One key rather
      // than a `path` alias beside it — two words for one thing is how a
      // convention stops being one.
      const title = await runtime.ask(session, page, 'its title', () => page.title(), settings.navigationTimeoutMs);
      const blockedRequests = refusalsFor(runtime, session);
      return {
        file: target,
        url: page.url(),
        title,
        image: shown,
        ...(blockedRequests.length > 0 ? { blockedRequests } : {}),
      };
    },
  };

  const act: Tool = {
    name: 'browser.act',
    activity: 'working in the browser',
    description: 'Click or type on the current page.',
    // `gated`, and judged per site — see `originFor` below. It was
    // `dangerous` (a human every time, in every mode, so an installed
    // service could never click anything at all), and that was standing in
    // for "no scope model exists for this" rather than for "worse than a
    // shell": a shell command can be far more destructive than a click and
    // runs unattended inside command scopes, because a command string
    // describes its own effect and a CSS selector does not.
    risk: 'gated',
    outputTrust: 'external',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['click', 'type'] },
        selector: { type: 'string' },
        value: { type: 'string' },
      },
      required: ['action', 'selector'],
    },
    /**
     * Where this click would land: the origin of the page this conversation
     * is already on, which is what the permission engine scopes the call by.
     *
     * From the page and never from the call, and that is the security
     * property rather than a convenience. The input names a selector, and
     * `#submit` is equally "load more results" and "confirm purchase" — a
     * scope written over selectors would mean nothing. An origin *parameter*
     * would be no better: it would be the model's claim about where it is,
     * which is precisely the thing a grant must not take on trust.
     *
     * It opens no page. A conversation that has not navigated yet, or whose
     * context the idle sweep has closed, has no origin — so no scope covers
     * the call and it asks, which is the right way to fail.
     */
    originFor(session) {
      const origin = runtime.pool.originFor(session.id);
      // Kept for `execute` below. The kernel asks this immediately before
      // it dispatches, so what is stored is the origin the call was judged
      // on — the one thing `execute` needs, and the one thing it cannot
      // work out for itself.
      //
      // Recorded even when there is no origin, as `null`: "judged on no
      // page" is a fact about this call, and a page that acquires an
      // origin before the action runs has moved just as surely as one that
      // changed from a site to another.
      rememberReportedOrigin(runtime.reportedOrigins, session.id, origin ?? null);
      return origin;
    },
    async execute(input, session, context) {
      const settings = settingsFor(config, session, workspaces);
      const judgedOn = runtime.reportedOrigins.get(session.id);
      runtime.reportedOrigins.delete(session.id);
      // Opening the page is not free: this may launch Chromium and build a
      // context, which is seconds, and it happens *after* the kernel's
      // check. So the page is checked once more here, against where the
      // call was judged — the last point anything in this process can look
      // before Playwright takes over.
      const page = await runtime.pageFor(session);
      if (judgedOn !== undefined) {
        const now = originOf(page.url()) ?? null;
        if (now !== judgedOn) {
          throw new Error(
            `This conversation was on ${judgedOn ?? 'a page with no origin'} when the call was approved and is on `
            + `${now ?? 'a page with no origin'} now, so nothing was clicked. `
            + 'Check where the page is and call again.',
          );
        }
      }
      const selector = String(input.selector ?? '');
      if (!selector) {
        throw new Error('selector is required.');
      }
      if (input.action !== 'type' && input.action !== 'click') {
        throw new Error(`Unsupported action: ${String(input.action)}. Use click or type.`);
      }
      const [doing, done] = input.action === 'type' ? [`type into ${selector}`, 'typed'] : [`click ${selector}`, 'clicked'];
      // Opening the page can take seconds, and the turn may have been
      // stopped in them. Nothing has been asked of the page yet, so the
      // action just doesn't start.
      if (context?.signal?.aborted) {
        throw new Error(`The turn was stopped before browser.act could ${doing}, so nothing was ${done}.`);
      }
      await unlessStopped(
        input.action === 'type'
          ? page.fill(selector, String(input.value ?? ''), { timeout: settings.navigationTimeoutMs })
          : page.click(selector, { timeout: settings.navigationTimeoutMs }),
        context?.signal,
        () => runtime.pool.release(session.id, page, 'stopped').then(() => undefined),
        () => `The turn was stopped while browser.act was waiting to ${doing}, so this conversation's page was closed `
          + `and the action can't land later. Unless it went through just as the stop arrived, nothing was ${done}. `
          + 'The next browser call opens a fresh page.',
      );
      const title = await runtime.ask(session, page, 'its title', () => page.title(), settings.navigationTimeoutMs);
      const blockedRequests = refusalsFor(runtime, session);
      return {
        action: input.action,
        selector,
        url: page.url(),
        title,
        ...(blockedRequests.length > 0 ? { blockedRequests } : {}),
      };
    },
  };

  return [goto, read, screenshot, act];
};

export interface BrowserPluginOptions {
  /** Overrides the Playwright driver. Tests use it; nothing else should. */
  driver?: BrowserDriver;
  /** How this host resolves and imports optional packages. */
  moduleHost?: OptionalModuleHost;
  /**
   * Where `STRATUS_BROWSER_CHROMIUM_SANDBOX` is read from. Defaults to
   * `process.env`; tests replace it.
   */
  env?: Readonly<Record<string, string | undefined>>;
  /** The clock screenshot file names are read from. Tests use it; nothing else should. */
  now?: () => number;
}

const CHROMIUM_SANDBOX_ENV = 'STRATUS_BROWSER_CHROMIUM_SANDBOX';

/**
 * The default for `chromiumSandbox` when the config doesn't set it.
 *
 * An image can't write the config: it lives in the home, which is a volume.
 * So the Docker `browser` image, where Docker's seccomp profile refuses the
 * sandbox, says `false` here instead, and a config that names the key wins
 * over it (on a VM that runs the image, `"chromiumSandbox": true` turns it
 * back on). A value that isn't one of the four refuses the plugin rather than
 * being guessed at: read as on, the opt-out would look applied when it
 * wasn't; read as off, a typo would drop the sandbox.
 */
const chromiumSandboxDefault = (env: Readonly<Record<string, string | undefined>>): boolean => {
  const value = env[CHROMIUM_SANDBOX_ENV];
  if (value === undefined || value === '' || value === 'true' || value === '1') {
    return true;
  }
  if (value === 'false' || value === '0') {
    return false;
  }
  throw new Error(
    `${CHROMIUM_SANDBOX_ENV}=${JSON.stringify(value)} is not true, false, 1 or 0. `
    + 'Set it to false (or 0) to start Chromium without its own sandbox, or unset it.',
  );
};

/**
 * The `browser` toolset.
 *
 * One browser per plugin, a context per conversation, and an idle sweep
 * that closes both — see `BrowserSessionPool`. Every request the browser
 * makes goes through a proxy this plugin owns, which resolves and validates
 * each address itself, because Chromium resolves names for itself no matter
 * what an interception handler decided.
 */
export const createBrowserPlugin = (
  config: JsonObject = {},
  options: BrowserPluginOptions = {},
): Plugin & { dispose(): Promise<void>; sweepIdle(now: number): Promise<string[]> } => {
  const blocked = new Map<string, string[]>();
  const reportedOrigins = new Map<string, string | null>();
  const resolved = config;
  const chromiumSandbox = typeof resolved.chromiumSandbox === 'boolean'
    ? resolved.chromiumSandbox
    : chromiumSandboxDefault(options.env ?? process.env);
  const pool = new BrowserSessionPool({
    driver: options.driver ?? createPlaywrightDriver(
      options.moduleHost ?? {
        resolve: (specifier) => import.meta.resolve(specifier),
        import: (specifier) => import(specifier),
      },
    ),
    ...(resolved.headless === false ? { headless: false } : {}),
    ...(chromiumSandbox ? {} : { chromiumSandbox: false }),
    ...(typeof resolved.executablePath === 'string' ? { executablePath: resolved.executablePath } : {}),
    ...(typeof resolved.channel === 'string' ? { channel: resolved.channel } : {}),
    ...(typeof resolved.idleMs === 'number' ? { idleMs: resolved.idleMs } : {}),
    ...(typeof resolved.maxContexts === 'number' ? { maxContexts: resolved.maxContexts } : {}),
    onEvicted: ({ sessionId }) => {
      // The page that recorded them is gone, so its refusals go with it —
      // and so does the origin it was last reported to be on, which
      // describes a context that no longer exists.
      blocked.delete(sessionId);
      reportedOrigins.delete(sessionId);
    },
  });

  const runtime: BrowserRuntime = {
    pool,
    blocked,
    reportedOrigins,
    ask(session, page, what, work, timeoutMs) {
      return answeredWithin(
        work(),
        timeoutMs,
        () => `The page at ${page.url()} did not answer for ${what} within ${timeoutMs}ms — its script is busy. `
          + 'Its browser context was closed; the next call opens a fresh page.',
        () => pool.release(session.id, page).then(() => undefined),
      );
    },
    async pageFor(session) {
      // No workspaces seam here on purpose: this path wants the agent's
      // egress policy, and nothing under it writes a file.
      const settings = settingsFor(config, session, undefined);
      // The agent's own policy decides which browser serves it: a proxy is
      // chosen when Chromium launches, so an agent whose config narrows the
      // address policy needs a browser launched under that policy rather
      // than a context inside somebody else's.
      // Opening the page is bounded like everything else the page is asked:
      // a browser that never opens one is closed, and the call says so,
      // rather than holding this call and every call queued behind it.
      const page = await pool.pageFor(session.id, Date.now(), settings.policy, settings.navigationTimeoutMs);
      // Routed once per page. A page created for this session gets the
      // scheme guard before anything is asked of it.
      if (!(page as PageLike & { __stratusGuarded?: boolean }).__stratusGuarded) {
        await guardRequests(page, settings.policy, (entry) => {
          blocked.set(session.id, [...(blocked.get(session.id) ?? []), entry].slice(-20));
        });
        (page as PageLike & { __stratusGuarded?: boolean }).__stratusGuarded = true;
      }
      return page;
    },
  };

  return {
    name: '@stratusagent/tool-browser',
    setup(context) {
      for (const tool of createTools(config, runtime, context.workspaces, options.now ?? Date.now)) {
        context.tools.register(tool);
      }
    },
    /**
     * The kernel's teardown hook, which is what a host actually calls.
     * Named anything else, a browser and a listening proxy survive both
     * `stratus run` and a daemon shutdown — the second of which is the
     * whole reason `Plugin.dispose` exists.
     */
    dispose: () => pool.close(),
    /**
     * The sweep, for a caller that wants it at a chosen instant. The pool
     * also runs it on its own timer; this is what makes the behaviour
     * testable without a test that sleeps.
     */
    sweepIdle: (now: number) => pool.sweepIdle(now),
  };
};

/** The loader's ABI. See `docs/architecture/plugins.md`. */
export const createPlugin = (config: JsonObject = {}): Plugin => createBrowserPlugin(config);
