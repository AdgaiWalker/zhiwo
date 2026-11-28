/**
 * llmClient — a tiny single-call JSON completion client.
 *
 * Ported from Rememly's `services/llmClient.ts` and changed for Zhiwo:
 *  - no SDK dependencies: every provider is one `fetch` call;
 *  - adds Anthropic; "openai" covers any OpenAI-compatible endpoint (OpenAI,
 *    DashScope, DeepSeek, a local Ollama at http://localhost:11434/v1, …);
 *  - configuration is read lazily from `ZHIWO_LLM_*`, falling back to the
 *    providers' usual key variables.
 *
 * One job only — `completeJSON(prompt)` returns parsed JSON. No streaming, no
 * conversation state. When nothing is configured it throws a typed
 * `LlmNotConfiguredError`, which callers treat as "use the deterministic path".
 */

export type LlmProvider = 'anthropic' | 'openai' | 'gemini';

const env = (name: string): string => process.env[name]?.trim() ?? '';

/** Getters, not values: read late so a dotenv load order can never matter. */
export const LLM_CONFIG = {
  get provider(): LlmProvider | '' {
    const explicit = env('ZHIWO_LLM_PROVIDER').toLowerCase();
    if (explicit === 'anthropic' || explicit === 'openai' || explicit === 'gemini') return explicit;
    if (explicit === 'ollama') return 'openai';
    if (explicit) return '';
    if (env('ZHIWO_LLM_BASE_URL')) return 'openai';
    if (env('ANTHROPIC_API_KEY')) return 'anthropic';
    if (env('OPENAI_API_KEY')) return 'openai';
    if (env('GEMINI_API_KEY')) return 'gemini';
    return '';
  },
  get model(): string { return env('ZHIWO_LLM_MODEL'); },
  get baseUrl(): string { return env('ZHIWO_LLM_BASE_URL').replace(/\/+$/, ''); },
  get noJsonMode(): boolean { return env('ZHIWO_LLM_NO_JSON_MODE') === '1'; },
  apiKey(provider: LlmProvider): string {
    const own = env('ZHIWO_LLM_API_KEY');
    if (own) return own;
    if (provider === 'anthropic') return env('ANTHROPIC_API_KEY');
    if (provider === 'gemini') return env('GEMINI_API_KEY');
    return env('OPENAI_API_KEY');
  },
};

const DEFAULT_MODEL: Record<LlmProvider, string> = {
  anthropic: 'claude-haiku-5-5',
  openai: 'gpt-4o-mini',
  gemini: 'gemini-2.0-flash',
};

/** Raised when no provider/key is usable. */
export class LlmNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LlmNotConfiguredError';
  }
}

export interface CompleteOptions {
  maxTokens?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
}

/** A local OpenAI-compatible server (Ollama etc.) needs no key. */
function keyOptional(): boolean {
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(LLM_CONFIG.baseUrl);
}

export function isLlmConfigured(): boolean {
  const { provider } = LLM_CONFIG;
  if (!provider) return false;
  return !!LLM_CONFIG.apiKey(provider) || (provider === 'openai' && keyOptional());
}

/** Parse a model text response into JSON, tolerating ```json code fences. */
export function parseJson(text: string): unknown {
  const trimmed = String(text ?? '').trim();
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  return JSON.parse(unfenced);
}

async function post(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  options: CompleteOptions,
): Promise<any> {
  const signals = [options.signal, options.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined]
    .filter((s): s is AbortSignal => !!s);
  const res = await (options.fetchImpl ?? fetch)(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
  });
  if (!res.ok) {
    // Never echo the response body verbatim past a short prefix: it can contain the prompt.
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(`LLM request failed: ${res.status} ${res.statusText}${detail ? ` — ${detail}` : ''}`);
  }
  return res.json();
}

/**
 * Single completion call that returns parsed JSON. The prompt is expected to
 * instruct the model to emit JSON. Throws LlmNotConfiguredError when the
 * provider/key is missing, and lets JSON/transport errors propagate.
 */
export async function completeJSON(prompt: string, options: CompleteOptions = {}): Promise<unknown> {
  const maxTokens = options.maxTokens ?? 2000;
  options.signal?.throwIfAborted();
  const { provider } = LLM_CONFIG;
  if (!provider || !isLlmConfigured()) {
    throw new LlmNotConfiguredError('No LLM configured. Set ZHIWO_LLM_PROVIDER and ZHIWO_LLM_API_KEY (or ZHIWO_LLM_BASE_URL for a local model).');
  }
  const key = LLM_CONFIG.apiKey(provider);
  const model = LLM_CONFIG.model || DEFAULT_MODEL[provider];

  if (provider === 'anthropic') {
    const json = await post(`${LLM_CONFIG.baseUrl || 'https://api.anthropic.com'}/v1/messages`, {
      'x-api-key': key, 'anthropic-version': '2023-06-01',
    }, { model, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] }, options);
    const text = (json?.content ?? []).filter((b: any) => b?.type === 'text').map((b: any) => b.text).join('');
    return parseJson(text);
  }

  if (provider === 'gemini') {
    const base = LLM_CONFIG.baseUrl || 'https://generativelanguage.googleapis.com';
    const json = await post(`${base}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      'x-goog-api-key': key,
    }, {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', maxOutputTokens: maxTokens },
    }, options);
    return parseJson((json?.candidates?.[0]?.content?.parts ?? []).map((p: any) => p?.text ?? '').join(''));
  }

  const json = await post(`${LLM_CONFIG.baseUrl || 'https://api.openai.com/v1'}/chat/completions`, (
    key ? { authorization: `Bearer ${key}` } : {}
  ), {
    model,
    max_tokens: maxTokens,
    ...(LLM_CONFIG.noJsonMode ? {} : { response_format: { type: 'json_object' } }),
    messages: [{ role: 'user', content: prompt }],
  }, options);
  return parseJson(json?.choices?.[0]?.message?.content ?? '');
}
