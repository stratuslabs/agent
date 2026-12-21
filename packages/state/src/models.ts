import { messageWithCause, wholeCharactersUpTo } from '@stratusagent/core';

import type { CredentialsFile } from './credentials.ts';
import { type StateEnvironment, readProcessEnv, readNonEmptyString } from './environment.ts';
import {
  type StratusProviderName,
  CREDENTIAL_PROVIDER_NAMES,
  type CredentialProviderName,
  DEFAULT_ANTHROPIC_BASE_URL,
  DEFAULT_OPENAI_BASE_URL,
  defaultApiKeyEnvName,
  withoutTrailingSlashes,
} from './provider-names.ts';

/**
 * Shown when live model listing is unavailable: a Claude subscription token
 * cannot call the models endpoint, and neither can an offline machine.
 * The current models on Claude's models overview come first (the default
 * leads), then the earlier ones still served. Limited-access models are
 * left out: most accounts can't run them. Any other id can still be typed.
 */
export const KNOWN_CLAUDE_MODELS = [
  'claude-opus-5-5',
  'claude-opus-5-6',
  'claude-fable-5-2',
  'claude-sonnet-5-6',
  'claude-haiku-5-5',
  'claude-sonnet-5-5',
  'claude-fable-5-1',
  'claude-opus-5',
  'claude-sonnet-5',
  'claude-haiku-4-5',
  'claude-opus-4-6',
  'claude-sonnet-4-6',
];

/**
 * The codex harness serves its own model lineup, and no endpoint Stratus
 * can call lists it — a ChatGPT sign-in lives inside codex's own auth
 * store, and even an API key's /models listing answers for the platform,
 * not the harness. So codex model discovery is this list, the same way a
 * Claude subscription falls back to the known Claude lineup. It is the
 * bundled codex CLI's own catalog: the entries it lists (not the hidden
 * ones), in its priority order. Recheck it when the codex SDK is bumped.
 */
export const KNOWN_CODEX_MODELS = [
  'gpt-6.3-astra',
  'gpt-6.2-sol',
  'gpt-6.2-astra',
  'gpt-6.1-terra',
  'gpt-6.1-sol',
  'gpt-6-astra',
  'gpt-6-sol',
  'gpt-6-luna',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
  'gpt-5.5',
];

// Model ids that cannot serve /chat/completions and must not become the
// default: embeddings, audio, images, moderation, and legacy completions.
const NON_CHAT_MODEL_PATTERN = /embed|whisper|tts|audio|dall-e|image|moderation|realtime|transcribe|davinci|babbage|curie|(^|[-_])ada([-_]|$)/i;

/**
 * What a live key check concluded. `unreachable` is deliberately distinct
 * from `rejected`: only an explicit auth failure condemns a key.
 */
export interface ProviderKeyVerdict {
  status: 'ok' | 'rejected' | 'unreachable';
  detail?: string;
}

/**
 * Live check that a key actually works, so the user finds out while they are
 * entering it instead of on their first run.
 */
export const verifyProviderKey = async (
  provider: CredentialProviderName,
  key: string,
  baseUrl: string | undefined,
  fetchImpl: typeof fetch | undefined,
): Promise<ProviderKeyVerdict> => {
  if (typeof fetchImpl !== 'function') {
    return { status: 'unreachable', detail: 'fetch is unavailable' };
  }

  // A codex API key is an OpenAI platform key under a different env name,
  // so it verifies against the platform's models endpoint like any other
  // OpenAI key. (A ChatGPT subscription sign-in never reaches this
  // function — it has no key to check; callers short-circuit it the same
  // way they do a Claude subscription token.)
  const root = withoutTrailingSlashes(baseUrl ?? (provider === 'anthropic' ? DEFAULT_ANTHROPIC_BASE_URL : DEFAULT_OPENAI_BASE_URL));
  const url = provider === 'anthropic' ? `${root}/v1/models` : `${root}/models`;
  const headers = provider === 'anthropic'
    ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
    : { authorization: `Bearer ${key}` };

  try {
    const response = await fetchImpl(url, { headers });
    if (response.ok) {
      return { status: 'ok' };
    }
    // Only an explicit auth failure condemns the key. Compatible endpoints
    // (local models, proxies) often lack GET /models entirely — a 404/405
    // there says nothing about the key, so it stays saveable.
    if (response.status === 401 || response.status === 403) {
      return { status: 'rejected', detail: `HTTP ${response.status}` };
    }
    return { status: 'unreachable', detail: `the endpoint did not support a key check (HTTP ${response.status})` };
  } catch (error) {
    // Why fetch failed (refused, unknown host, bad certificate) is on its cause.
    return { status: 'unreachable', detail: messageWithCause(error) };
  }
};

/**
 * What a one-token call to a model concluded. `refused` is the provider
 * answering and declining the request (unknown model, no credit, a model the
 * key may not use); `no answer` is offline, rate-limited or overloaded, which
 * says nothing about the model.
 */
export interface ProviderModelVerdict {
  status: 'answered' | 'refused' | 'no answer';
  detail?: string;
}

/** Long enough to read the cause, short enough for one doctor line. */
const MODEL_ERROR_DETAIL_LIMIT = 200;

/**
 * The status and the provider's own message, cut to one line, plus the error
 * code or type it gave (`insufficient_quota`, `rate_limit_error`), if any.
 */
const readError = async (response: Response): Promise<{ detail: string; message?: string; code?: string }> => {
  let message: string | undefined;
  let code: string | undefined;
  try {
    const body = await response.json() as { error?: { message?: unknown; code?: unknown; type?: unknown } | string; message?: unknown };
    const raw = typeof body.error === 'string' ? body.error : body.error?.message ?? body.message;
    message = typeof raw === 'string' && raw.trim() ? raw.trim().replace(/\s+/g, ' ') : undefined;
    if (typeof body.error === 'object' && body.error) {
      const named = typeof body.error.code === 'string' ? body.error.code : body.error.type;
      code = typeof named === 'string' ? named : undefined;
    }
  } catch {
    // Not JSON: the status alone is the answer.
  }
  const full = message;
  if (message && message.length > MODEL_ERROR_DETAIL_LIMIT) {
    message = `${wholeCharactersUpTo(message, MODEL_ERROR_DETAIL_LIMIT - 1)}…`;
  }
  return {
    detail: message ? `HTTP ${response.status}: ${message}` : `HTTP ${response.status}`,
    ...(full ? { message: full } : {}),
    ...(code ? { code } : {}),
  };
};

/**
 * A 429 that is the account having nothing to spend, not a busy minute:
 * OpenAI says `insufficient_quota`, and a message about the credit balance,
 * billing or payment means the same. Every run would fail the same way.
 * A bare "quota" or "credits" is not enough: compatible endpoints use those
 * words for per-minute and daily limits that clear on their own.
 */
const isOutOfCredit = (error: { message?: string; code?: string }): boolean =>
  error.code === 'insufficient_quota'
  || /\b(credit balance|insufficient (credits?|funds|balance)|billing|payment)\b/i.test(error.message ?? '');

/**
 * Whether a 200 carries what a run needs: a message with a content array on
 * Anthropic, a first choice with a message on an OpenAI-compatible endpoint.
 * The adapter fails a run on an empty body, `{}` or no choices, so the probe
 * must not call those answered.
 */
const hasCompletion = async (provider: 'anthropic' | 'openai', response: Response): Promise<boolean> => {
  try {
    const body = await response.json() as { content?: unknown; choices?: Array<{ message?: unknown }> };
    return provider === 'anthropic'
      ? Array.isArray(body?.content)
      : Array.isArray(body?.choices) && body.choices[0]?.message !== undefined && body.choices[0]?.message !== null;
  } catch {
    return false;
  }
};

/**
 * Ask `model` for a reply as small as the provider allows, with the key a run
 * would send. A key check proves the key; only this proves the run's model
 * answers on that account. It is a billed call (one output token on
 * Anthropic), so callers make it only when asked.
 */
export const probeProviderModel = async (
  provider: 'anthropic' | 'openai',
  key: string,
  model: string,
  baseUrl: string | undefined,
  fetchImpl: typeof fetch | undefined,
): Promise<ProviderModelVerdict> => {
  if (typeof fetchImpl !== 'function') {
    return { status: 'no answer', detail: 'fetch is unavailable' };
  }
  const root = withoutTrailingSlashes(baseUrl ?? (provider === 'anthropic' ? DEFAULT_ANTHROPIC_BASE_URL : DEFAULT_OPENAI_BASE_URL));
  const messages = [{ role: 'user', content: 'ping' }];
  // The OpenAI-compatible adapter sends no output cap on a run, and some of
  // its models refuse `max_tokens`, so neither does this.
  const request = provider === 'anthropic'
    ? {
        url: `${root}/v1/messages`,
        headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: { model, max_tokens: 1, messages },
      }
    : {
        url: `${root}/chat/completions`,
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: { model, messages },
      };
  try {
    const response = await fetchImpl(request.url, { method: 'POST', headers: request.headers, body: JSON.stringify(request.body) });
    if (response.ok) {
      return await hasCompletion(provider, response)
        ? { status: 'answered' }
        : { status: 'refused', detail: `HTTP ${response.status} without a completion` };
    }
    const error = await readError(response);
    const { detail } = error;
    // Rate limits and server trouble pass; they say nothing about the model.
    // A 429 for an account with no credit is a refusal: no run would get through.
    if (response.status === 429 && isOutOfCredit(error)) {
      return { status: 'refused', detail };
    }
    if (response.status === 408 || response.status === 429 || response.status >= 500) {
      return { status: 'no answer', detail };
    }
    return { status: 'refused', detail };
  } catch (error) {
    return { status: 'no answer', detail: messageWithCause(error) };
  }
};

/** One model a stored sign-in can actually reach. */
export interface CatalogModel {
  provider: CredentialProviderName;
  id: string;
}

/**
 * The current default selection, as far as model discovery cares. Passed
 * explicitly rather than re-resolved because the caller may be holding an
 * unsaved edit — setup's in-progress state, or a config body being validated
 * before it is written.
 */
export interface ModelCatalogSelection {
  /**
   * The default provider. Only it may use the generic `STRATUS_API_KEY` and
   * the configured `apiKeyEnv`; a secondary provider relies on its own
   * variable or stored sign-in, never the default provider's secret.
   */
  provider?: StratusProviderName;
  baseUrl?: string;
  apiKeyEnv?: string;
  credentials: CredentialsFile;
}

/**
 * Every model the current sign-ins can actually reach, fetched live where
 * possible. Subscription tokens cannot call the models endpoint, so those
 * fall back to the known Claude lineup.
 */
export const collectAvailableModels = async (
  selection: ModelCatalogSelection,
  env: StateEnvironment = {},
): Promise<CatalogModel[]> => {
  const processEnv = readProcessEnv(env);
  const fetchImpl = env.fetch ?? globalThis.fetch;
  const models: CatalogModel[] = [];

  for (const provider of CREDENTIAL_PROVIDER_NAMES) {
    // Discovery uses the credential a real run would use. STRATUS_API_KEY
    // and a configured apiKeyEnv authenticate the DEFAULT provider only —
    // a secondary provider relies on its own env var or stored sign-in,
    // never the default provider's secret.
    const envKey = (provider === selection.provider
      ? readNonEmptyString(processEnv.STRATUS_API_KEY)
        ?? (selection.apiKeyEnv ? readNonEmptyString(processEnv[selection.apiKeyEnv]) : undefined)
      : undefined)
      ?? readNonEmptyString(processEnv[defaultApiKeyEnvName(provider)]);
    const credential = envKey ? undefined : selection.credentials[provider];
    const apiKey = envKey ?? (credential?.type === 'api_key' ? credential.value : undefined);
    if (!apiKey && !credential) {
      continue;
    }

    if (provider === 'codex') {
      // Nothing to fetch: the harness lineup has no listable endpoint
      // (see KNOWN_CODEX_MODELS), whichever way the sign-in bills.
      models.push(...KNOWN_CODEX_MODELS.map((id) => ({ provider, id })));
      continue;
    }

    if (provider === 'anthropic') {
      if (!apiKey || typeof fetchImpl !== 'function') {
        // Subscription tokens cannot call the models endpoint.
        models.push(...KNOWN_CLAUDE_MODELS.map((id) => ({ provider, id })));
        continue;
      }
      // The same endpoint a real run uses: the stored key's bound URL is
      // authoritative, then a configured anthropic base URL (a proxy) —
      // never the official endpoint by accident.
      const anthropicRoot = withoutTrailingSlashes((credential?.type === 'api_key' ? credential.baseUrl : undefined)
        ?? (selection.provider === 'anthropic' ? selection.baseUrl : undefined)
        ?? DEFAULT_ANTHROPIC_BASE_URL);
      try {
        const response = await fetchImpl(`${anthropicRoot}/v1/models?limit=100`, {
          headers: { 'x-api-key': String(apiKey), 'anthropic-version': '2023-06-01' },
        });
        // An explicit auth failure is the one answer that condemns the key —
        // the same rule `verifyProviderKey` applies. Falling back here would
        // offer a menu of Claude models to a revoked or mistyped key, every
        // one of which fails the moment it is used. Any other unhappy status
        // says the listing endpoint is unavailable, not that the key is bad,
        // so the known lineup still stands in for it.
        if (response.status === 401 || response.status === 403) {
          continue;
        }
        const payload = await response.json() as { data?: Array<{ id?: string }> };
        const ids = (payload.data ?? []).map((entry) => entry.id).filter((id): id is string => typeof id === 'string');
        models.push(...(ids.length > 0 ? ids : KNOWN_CLAUDE_MODELS).map((id) => ({ provider, id })));
      } catch {
        models.push(...KNOWN_CLAUDE_MODELS.map((id) => ({ provider, id })));
      }
      continue;
    }

    if (!apiKey || typeof fetchImpl !== 'function') {
      continue;
    }
    try {
      // A stored key's bound endpoint is authoritative, exactly as at run
      // time; only env-supplied keys follow the default provider's URL.
      const root = withoutTrailingSlashes((credential?.type === 'api_key' ? credential.baseUrl : undefined)
        ?? (selection.provider === 'openai' ? selection.baseUrl : undefined)
        ?? DEFAULT_OPENAI_BASE_URL);
      const response = await fetchImpl(`${root}/models`, {
        headers: { authorization: `Bearer ${String(apiKey)}` },
      });
      // Same rule on this side: a rejected key offers nothing.
      if (response.status === 401 || response.status === 403) {
        continue;
      }
      const payload = await response.json() as { data?: Array<{ id?: string }> };
      const allIds = (payload.data ?? [])
        .map((entry) => entry.id)
        .filter((id): id is string => typeof id === 'string');
      // Runs always call /chat/completions, so embedding, audio, image,
      // moderation, and legacy completion models would save a default
      // that cannot execute. If filtering leaves nothing (an exotic local
      // service), show everything rather than an empty menu.
      const chatIds = allIds.filter((id) => !NON_CHAT_MODEL_PATTERN.test(id));
      const ids = (chatIds.length > 0 ? chatIds : allIds).sort((a, b) => {
        const rank = (id: string): number => (/^gpt/i.test(id) ? 0 : /^o\d/i.test(id) ? 1 : 2);
        return rank(a) - rank(b) || a.localeCompare(b);
      });
      models.push(...ids.map((id) => ({ provider, id })));
    } catch {
      // No reachable model list for this provider; skip it.
    }
  }

  return models;
};
