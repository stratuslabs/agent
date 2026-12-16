/**
 * How a model request rides out a transient failure: the policy the
 * official Anthropic and OpenAI SDKs apply to every request, so the
 * chat-completions adapter, which calls `fetch` itself, behaves like the
 * Anthropic adapter, whose SDK already does this before the call ever fails.
 *
 * It matters more than a lost second suggests. A call that fails is the
 * fallback wrapper's cue to switch the conversation to the fallback model,
 * and that switch is for good. Without this, one 503 from a proxy or one
 * dropped connection cost an OpenAI-compatible conversation its model, while
 * the same blip on Anthropic went unnoticed.
 *
 * The Responses adapter does not use it. Its one user is the ChatGPT plan,
 * and OpenAI asks that the plan's errors (a usage limit is a 429, an
 * unavailable usage check a 503) stop the request, which a status alone
 * cannot tell from a blip.
 *
 * Retried, at most {@link MAX_TRANSIENT_RETRIES} times: a request whose
 * `fetch` failed on the network (the `TypeError` fetch throws for a refused
 * or dropped connection) while the signal had not aborted, and a response
 * with status 408, 409, 429 or 5xx. An `x-should-retry` header overrules
 * the status either way, as in the SDKs. Nothing else is: any other error
 * is something deciding on purpose (a host's own fetch refusing), and any
 * other status is the request being wrong, so sending it again changes
 * nothing.
 *
 * The wait is the endpoint's `retry-after-ms` or `retry-after` (seconds or
 * a date) when it is at most {@link LONGEST_RETRY_AFTER_MS}, else the SDKs'
 * backoff: 0.5 s, then 1 s, each less up to a quarter for jitter. An
 * endpoint that asks for longer is not waited out. The call fails now, with
 * the endpoint's own answer, so a fallback answers instead of the turn
 * sitting silent for minutes. The wait ends when the signal aborts, with
 * its reason, as `fetch` would have.
 *
 * Only the response's status is looked at. Its body is left for the caller
 * when the response is the one returned, and cancelled when it is not, so
 * nothing a caller has read or streamed is ever sent twice.
 */
export const MAX_TRANSIENT_RETRIES = 2;

/** The longest `retry-after` a request waits out instead of failing now. */
export const LONGEST_RETRY_AFTER_MS = 60_000;

/** What {@link sendRidingOutBlips} needs beyond the request itself. */
export interface RideOutOptions {
  /** The request's signal: an abort stops the retries and the wait. */
  readonly signal?: AbortSignal | undefined;
  /** Called before each wait, so a watchdog sees a busy provider, not a stalled one. */
  readonly onWait?: (() => unknown) | undefined;
}

/**
 * `send()` once, and again up to {@link MAX_TRANSIENT_RETRIES} times while
 * it fails transiently. Returns the last response, which may still be a
 * failure for the caller to read, or throws what the last `send` threw.
 */
export const sendRidingOutBlips = async (
  send: () => Promise<Response>,
  { signal, onWait }: RideOutOptions = {},
): Promise<Response> => {
  for (let retry = 0; ; retry += 1) {
    let response: Response;
    try {
      response = await send();
    } catch (error) {
      if (signal?.aborted || retry >= MAX_TRANSIENT_RETRIES || !isNetworkFailure(error)) {
        throw error;
      }
      await waitOut(backoffMs(retry), signal, onWait);
      continue;
    }
    if (response.ok || retry >= MAX_TRANSIENT_RETRIES || !isTransient(response)) {
      return response;
    }
    const asked = retryAfterMs(response);
    if (asked !== undefined && asked > LONGEST_RETRY_AFTER_MS) {
      return response;
    }
    discardBody(response);
    await waitOut(asked ?? backoffMs(retry), signal, onWait);
  }
};

// By name: a fetch from another realm throws another realm's TypeError.
const isNetworkFailure = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'TypeError';

const isTransient = (response: Response): boolean => {
  const told = headerOf(response, 'x-should-retry');
  if (told === 'true') {
    return true;
  }
  if (told === 'false') {
    return false;
  }
  const { status } = response;
  return status === 408 || status === 409 || status === 429 || status >= 500;
};

/**
 * The wait the endpoint asked for, in milliseconds, or undefined when it
 * named none it could mean: absent, unparseable, zero or less, or a date
 * already past. A value too large for one timer counts as too long.
 */
const retryAfterMs = (response: Response): number | undefined => {
  const exact = headerOf(response, 'retry-after-ms');
  if (exact !== undefined) {
    const ms = Number.parseFloat(exact);
    if (ms > 0) {
      return ms;
    }
  }
  const after = headerOf(response, 'retry-after');
  if (after === undefined) {
    return undefined;
  }
  const seconds = Number.parseFloat(after);
  const ms = Number.isNaN(seconds) ? Date.parse(after) - Date.now() : seconds * 1000;
  return ms > 0 ? ms : undefined;
};

/** The SDKs' backoff: 0.5 s doubling to at most 8 s, up to a quarter off. */
const backoffMs = (retry: number): number =>
  Math.min(500 * 2 ** retry, 8_000) * (1 - Math.random() * 0.25);

// A fake response in a test may carry no headers or body at all.
const headerOf = (response: Response, name: string): string | undefined =>
  (response.headers as Headers | undefined)?.get(name)?.trim() || undefined;

const discardBody = (response: Response): void => {
  const body = response.body as ReadableStream | null | undefined;
  body?.cancel().catch(() => undefined);
};

const waitOut = async (ms: number, signal: AbortSignal | undefined, onWait: (() => unknown) | undefined): Promise<void> => {
  signal?.throwIfAborted();
  await onWait?.();
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const done = (): void => {
      signal?.removeEventListener('abort', aborted);
      resolve();
    };
    const timer = setTimeout(done, ms);
    const aborted = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', aborted, { once: true });
  });
};
