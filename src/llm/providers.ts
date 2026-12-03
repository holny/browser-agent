// Provider factories, ported from the current Nanobrowser's src/background/llm/providers.ts and reduced to the
// providers of the first release. The loop runs tools itself, so a model handle is only a model, its call settings and
// its provider options.
import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogle } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import type { LanguageModel } from 'ai';
import { isContextOverflow, statedContextLimit } from './overflow';

export type ProviderKind =
  'anthropic' | 'openai' | 'gemini' | 'openai-compatible' | 'ollama' | 'lmstudio' | 'openrouter' | 'bedrock';

/** Everything needed to call one model. The key is passed in; src/llm never reads storage. */
export interface ModelSpec {
  kind: ProviderKind;
  modelName: string;
  apiKey?: string;
  baseUrl?: string;
  maxOutputTokens?: number;
  /** For a local server: at most this many requests at once to it. */
  maxConcurrent?: number;
}

export type ProviderOptions = Record<string, Record<string, unknown>>;

export interface ChatModel {
  spec: ModelSpec;
  model: LanguageModel;
  providerOptions?: ProviderOptions;
  /** The cost of the latest response, when the provider reports one the SDK does not pass on (OpenRouter). */
  takeCost?: () => Promise<number | undefined>;
  formatError?: (text: string) => string;
}

export interface CreateModelOptions {
  /** Custom fetch, used by tests to inspect requests. */
  fetch?: typeof fetch;
}

export const DEFAULT_BASE_URLS: Partial<Record<ProviderKind, string>> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
  ollama: 'http://localhost:11434/v1',
  lmstudio: 'http://localhost:1234/v1',
  openrouter: 'https://openrouter.ai/api/v1',
};

/**
 * The kinds that speak chat completions at a base URL. Their servers may refuse `reasoning_effort`, which the run's
 * fallback handles, and Test models probes them for reasoning.
 */
export const CHAT_COMPLETIONS_KINDS: readonly ProviderKind[] = [
  'openai-compatible',
  'ollama',
  'lmstudio',
  'openrouter',
];

/**
 * An AWS region name, such as us-east-1 or ap-southeast-2: the only text a Bedrock host name is built from. Only the
 * regions under amazonaws.com: China's and the isolated and sovereign clouds' have other domains.
 */
const AWS_REGION = /^(?!cn-|us-iso|eu-isoe-)[a-z]{2}(-[a-z]+)+-\d+$/;

/** The Bedrock endpoint of a region: `bedrock` lists the models, `bedrock-runtime` runs them. */
export function bedrockEndpoint(service: 'bedrock' | 'bedrock-runtime', region: string): string {
  return `https://${service}.${region}.amazonaws.com`;
}

/**
 * AWS region for Bedrock: a bare region, or a Bedrock URL that contains one. Undefined when the text names no region,
 * so the key is never sent to a host other than AWS's.
 */
export function bedrockRegion(baseUrl?: string): string | undefined {
  const text = baseUrl?.trim().toLowerCase() || 'us-east-1';
  const fromHost = /^(?:https?:\/\/)?bedrock(?:-runtime)?\.([a-z0-9-]+)\.amazonaws\.com\/?$/.exec(text)?.[1];
  const region = fromHost ?? text;
  return AWS_REGION.test(region) ? region : undefined;
}

/**
 * A Bedrock API key is used as a bearer token. An access key ID and secret, and an optional
 * session token, are written in one field separated by colons.
 */
export function parseBedrockKey(apiKey?: string): {
  apiKey?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
} {
  const raw = apiKey?.trim() ?? '';
  if (!raw) return {};
  const first = raw.indexOf(':');
  if (first === -1) return { apiKey: raw };
  const accessKeyId = raw.slice(0, first).trim();
  const rest = raw.slice(first + 1);
  const second = rest.indexOf(':');
  if (second === -1) return { accessKeyId, secretAccessKey: rest.trim() };
  const sessionToken = rest.slice(second + 1).trim();
  return { accessKeyId, secretAccessKey: rest.slice(0, second).trim(), ...(sessionToken ? { sessionToken } : {}) };
}

export function providerCredentialTarget(provider: Pick<ModelSpec, 'kind' | 'baseUrl'>): string | undefined {
  try {
    const url = new URL(provider.baseUrl || DEFAULT_BASE_URLS[provider.kind] || '');
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
      return undefined;
    if (provider.kind === 'openrouter' && url.href !== new URL(DEFAULT_BASE_URLS.openrouter!).href) return undefined;
    return JSON.stringify([provider.kind, url.href]);
  } catch {
    return undefined;
  }
}

export function resolveRequestApiKey<T extends Pick<ModelSpec, 'kind' | 'baseUrl' | 'apiKey'>>(spec: T): T {
  if (!spec.apiKey?.startsWith('provider-key:')) return spec;
  try {
    const entry: unknown = JSON.parse(spec.apiKey.slice('provider-key:'.length));
    const target = providerCredentialTarget(spec);
    if (entry && typeof entry === 'object') {
      const envelope = entry as Record<string, unknown>;
      if (target && envelope.version === 1 && envelope.target === target && typeof envelope.apiKey === 'string')
        return {
          ...spec,
          apiKey: envelope.apiKey,
        };
    }
  } catch {
    throw new Error('Imported provider credential is not trusted for this endpoint.');
  }
  throw new Error('Imported provider credential is not trusted for this endpoint.');
}

export function safeProviderError(text: string): string {
  if (isContextOverflow(new Error(text))) return 'context length exceeded';
  const hints = [
    [
      /fetch failed|failed to fetch|network|ECONNREFUSED|ECONNRESET|ENOTFOUND|connection.{0,20}(?:failed|refused)/i,
      'The provider endpoint could not be reached.',
    ],
    [/timeout|timed out/i, 'The provider request timed out.'],
    [/signature.{0,40}(?:does not match|invalid)/i, 'The request signature we calculated does not match. [redacted]'],
    [/reasoning|thinking|effort/i, 'reasoning effort refused'],
    [/max[_ ]?(?:output|completion)?[_ ]?tokens|output.{0,20}(?:limit|tokens)/i, 'max_output_tokens refused'],
    [/image|vision|multimodal/i, 'image input refused'],
  ] as const;
  return hints.find(([pattern]) => pattern.test(text))?.[1] ?? 'The model provider rejected the request.';
}

export function redactingFetch(_apiKey: string | undefined, base?: typeof fetch): typeof fetch {
  const send: typeof fetch = base ?? ((input, init) => globalThis.fetch(input, init));
  return async (input, init) => {
    const response = await send(input, { ...init, redirect: 'error' });
    if (response.ok) return response;
    const body = await response.text();
    const headers = new Headers({ 'content-type': 'application/json' });
    for (const name of ['retry-after', 'retry-after-ms']) {
      const value = response.headers.get(name);
      if (value && /^\d{1,8}(?:\.\d{1,3})?$/.test(value)) headers.set(name, value);
    }
    const limit = statedContextLimit(body);
    const message = limit ? `maximum context length is ${limit}; context length exceeded` : safeProviderError(body);
    return new Response(JSON.stringify({ message, Message: message, error: { message } }), {
      status: response.status,
      statusText:
        (
          { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 429: 'Too Many Requests' } as Record<
            number,
            string
          >
        )[response.status] ?? '',
      headers,
    });
  };
}

/**
 * Why a Bedrock card cannot be used as it stands, or undefined when it can. A key with a part missing is refused: the
 * AWS SDK would fill the gap from the environment's AWS credentials.
 */
export function bedrockProblem(baseUrl?: string, apiKey?: string): string | undefined {
  if (!bedrockRegion(baseUrl)) return 'The Bedrock region must be an AWS region, such as us-east-1.';
  const creds = parseBedrockKey(apiKey);
  if (creds.apiKey || (creds.accessKeyId && creds.secretAccessKey)) return undefined;
  return 'Bedrock needs an API key, or an access key ID and secret separated by a colon.';
}

/**
 * The OpenAI-compatible endpoint of an Ollama or LM Studio server: `/v1` is added unless the address ends with it,
 * so the user can type the server's address (ported).
 */
export function openAICompatibleBaseUrl(kind: ProviderKind, baseUrl?: string): string | undefined {
  const fallback = DEFAULT_BASE_URLS[kind];
  // OpenRouter's address is fixed: the card has no field for it.
  if (kind === 'openrouter') return fallback;
  const url = (baseUrl?.trim() || fallback)?.replace(/\/+$/, '');
  if (!url) return undefined;
  if (kind === 'ollama' || kind === 'lmstudio') return url.endsWith('/v1') ? url : `${url}/v1`;
  return url;
}

export function createModel(spec: ModelSpec, options: CreateModelOptions = {}): ChatModel {
  spec = resolveRequestApiKey(spec);
  return {
    ...providerModel(spec, options),
    formatError: text => {
      const problem = spec.kind === 'bedrock' ? bedrockProblem(spec.baseUrl, spec.apiKey) : undefined;
      return problem ?? `${spec.kind}: ${safeProviderError(text)}`;
    },
  };
}

function providerModel(spec: ModelSpec, options: CreateModelOptions): ChatModel {
  const { kind, modelName, apiKey } = spec;
  const fetch = redactingFetch(apiKey, options.fetch);
  switch (kind) {
    case 'anthropic': {
      const anthropic = createAnthropic({
        apiKey,
        ...(spec.baseUrl ? { baseURL: spec.baseUrl } : {}),
        // The service worker sends an Origin header, so Anthropic requires this opt-in for browser access.
        headers: { 'anthropic-dangerous-direct-browser-access': 'true' },
        fetch,
      });
      // The prompt cache, switched on for the whole request: the API places the breakpoint itself.
      return {
        spec,
        model: anthropic(modelName),
        providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
      };
    }
    case 'gemini': {
      const google = createGoogle({ apiKey, ...(spec.baseUrl ? { baseURL: spec.baseUrl } : {}), fetch });
      return { spec, model: google(modelName) };
    }
    case 'openai': {
      // The Responses API: GPT-6 models refuse function tools with reasoning on chat completions. Nothing is stored
      // at OpenAI; each turn sends the whole history, and tool calls go back without item ids. The SDK detects the
      // reasoning models itself.
      const openai = createOpenAI({ apiKey, ...(spec.baseUrl ? { baseURL: spec.baseUrl } : {}), fetch });
      return {
        spec,
        model: openai.responses(modelName),
        providerOptions: { openai: { strictJsonSchema: false, store: false } },
      };
    }
    case 'bedrock': {
      const problem = bedrockProblem(spec.baseUrl, apiKey);
      if (problem) {
        // Refused at the first request rather than here, so the user sees it as a failed test or turn. The placeholder
        // key and the endpoint keep the SDK from reading AWS settings from the environment.
        const refused = createAmazonBedrock({
          region: 'us-east-1',
          baseURL: bedrockEndpoint('bedrock-runtime', 'us-east-1'),
          apiKey: 'none',
          fetch: () => Promise.reject(new Error(problem)),
        });
        return { spec, model: refused(modelName) };
      }
      const region = bedrockRegion(spec.baseUrl)!;
      const creds = parseBedrockKey(apiKey);
      // The endpoint and the auth are both given, so the SDK reads neither from the environment (AWS_ENDPOINT_URL,
      // AWS_BEARER_TOKEN_BEDROCK): an empty apiKey means SigV4 with the access key entered.
      const bedrock = createAmazonBedrock({
        region,
        baseURL: bedrockEndpoint('bedrock-runtime', region),
        ...creds,
        apiKey: creds.apiKey ?? '',
        fetch: redactingFetch(apiKey, fetch),
      });
      return { spec, model: bedrock(modelName) };
    }
    default: {
      // Ollama, LM Studio, OpenRouter and any other OpenAI-compatible server: chat completions at the base URL.
      const accounting = kind === 'openrouter' ? usageAccounting(fetch ?? globalThis.fetch) : null;
      const openai = createOpenAI({
        apiKey: apiKey || kind,
        baseURL: openAICompatibleBaseUrl(kind, spec.baseUrl),
        ...(kind === 'openrouter'
          ? { headers: { 'HTTP-Referer': 'https://nanobrowser.ai', 'X-Title': "BrowserAgent" } }
          : {}),
        // OpenRouter reports a request's cost in its usage when asked.
        fetch: accounting?.fetch ?? fetch,
      });
      return {
        spec,
        model: openai.chat(modelName),
        providerOptions: { openai: { strictJsonSchema: false } },
        ...(accounting ? { takeCost: accounting.takeCost } : {}),
      };
    }
  }
}

/**
 * OpenRouter's usage accounting: each request asks for it, and the cost in the final usage chunk is read from a copy of
 * the stream, because the SDK's schema does not keep it.
 */
export function usageAccounting(base: typeof fetch): {
  fetch: typeof fetch;
  takeCost: () => Promise<number | undefined>;
} {
  let latest: Promise<number | undefined> = Promise.resolve(undefined);
  const wrapped: typeof fetch = async (input, init) => {
    if (typeof init?.body === 'string') {
      try {
        const body = JSON.parse(init.body) as Record<string, unknown>;
        init = { ...init, body: JSON.stringify({ ...body, usage: { include: true } }) };
      } catch {
        // Not JSON: sent as it is.
      }
    }
    const response = await base(input, init);
    if (!response.body) return response;
    const [forSdk, forCost] = response.body.tee();
    latest = (async () => {
      const reader = forCost.getReader();
      const decoder = new TextDecoder();
      let text = '';
      let cost: number | undefined;
      for (;;) {
        const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
        if (done) break;
        text += decoder.decode(value, { stream: true });
        const lines = text.split('\n');
        text = lines.pop() ?? '';
        for (const line of lines) {
          const found = /"usage"\s*:\s*\{[^}]*"cost"\s*:\s*([0-9.eE+-]+)/.exec(line)?.[1];
          if (found !== undefined && Number.isFinite(Number(found))) cost = Number(found);
        }
      }
      return cost;
    })();
    return new Response(forSdk, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
  return {
    fetch: wrapped,
    takeCost: async () => {
      const cost = await latest;
      latest = Promise.resolve(undefined);
      return cost;
    },
  };
}
