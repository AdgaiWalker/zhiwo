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
  /** Floor for the output budget. Reasoning models spend it on thinking before they answer. */
  get minMaxTokens(): number {
    const n = Number.parseInt(env('ZHIWO_LLM_MAX_TOKENS'), 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  },
  /** Extra JSON merged into the request body, e.g. `{"reasoning_effort":"low"}` — a per-provider escape hatch. */
  get extraBody(): Record<string, unknown> {
    try {
      const v = JSON.parse(env('ZHIWO_LLM_EXTRA_BODY') || '{}');
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch { return {}; }
  },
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

/** True when `url` points at loopback (`localhost`, `*.localhost`, `127.x.x.x`, `::1`). */
export function isLocalEndpoint(url: string): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '[::1]'
      || /^127\.\d+\.\d+\.\d+$/.test(host);
  } catch {
    return false;
  }
}

/** A local OpenAI-compatible server (Ollama etc.) needs no key. */
function keyOptional(): boolean {
  return isLocalEndpoint(LLM_CONFIG.baseUrl);
}

export function isLlmConfigured(): boolean {
  const { provider } = LLM_CONFIG;
  if (!provider) return false;
  return !!LLM_CONFIG.apiKey(provider) || (provider === 'openai' && keyOptional());
}

/** True when the configured LLM talks only to a local endpoint on this machine. */
export function isLlmLocal(): boolean {
  return isLlmConfigured() && Boolean(LLM_CONFIG.baseUrl) && isLocalEndpoint(LLM_CONFIG.baseUrl);
}

/** The model answered, but not with usable output (cut off, or empty). */
export class LlmOutputError extends Error {
  constructor(message: string, readonly truncated: boolean) {
    super(message);
    this.name = 'LlmOutputError';
  }
}

/**
 * Parse a model text response into JSON. Tolerates what real models wrap
 * around it: `<think>` blocks, ```json fences, and prose before or after.
 */
export function parseJson(text: string): unknown {
  const cleaned = String(text ?? '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  if (!cleaned) throw new LlmOutputError('the model returned no content', false);
  try {
    return JSON.parse(cleaned);
  } catch (err) {
    // Last resort: the outermost JSON value inside surrounding prose.
    const start = cleaned.search(/[{[]/);
    const end = Math.max(cleaned.lastIndexOf('}'), cleaned.lastIndexOf(']'));
    if (start >= 0 && end > start) {
      try { return JSON.parse(cleaned.slice(start, end + 1)); } catch { /* fall through */ }
    }
    throw new LlmOutputError(`the model did not return valid JSON (${(err as Error).message})`, false);
  }
}

/** Empty or cut-off output: say which, so the caller can retry with more room. */
function usable(text: string, truncated: boolean): string {
  if (truncated) {
    throw new LlmOutputError('the model ran out of output tokens before finishing (reasoning models think first; raise ZHIWO_LLM_MAX_TOKENS)', true);
  }
  if (!String(text ?? '').trim()) throw new LlmOutputError('the model returned no content', true);
  return text;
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
 *
 * Reasoning models spend the output budget on thinking before the answer, and
 * how much varies run to run (measured: 2,000–4,100 tokens for one prompt). If
 * the answer comes back cut off or empty, the call is retried once with double
 * the budget before giving up.
 */
export async function completeJSON(prompt: string, options: CompleteOptions = {}): Promise<unknown> {
  options.signal?.throwIfAborted();
  const { provider } = LLM_CONFIG;
  if (!provider || !isLlmConfigured()) {
    throw new LlmNotConfiguredError('No LLM configured. Set ZHIWO_LLM_PROVIDER and ZHIWO_LLM_API_KEY (or ZHIWO_LLM_BASE_URL for a local model).');
  }
  const budget = Math.max(options.maxTokens ?? 2000, LLM_CONFIG.minMaxTokens);
  try {
    return await completeOnce(provider, prompt, budget, options);
  } catch (err) {
    if (!(err instanceof LlmOutputError) || !err.truncated) throw err;
    return completeOnce(provider, prompt, Math.min(budget * 2, 32_000), options);
  }
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

async function readSse(res: Response, onData: (payload: unknown) => void): Promise<void> {
  const ctype = (res.headers.get('content-type') ?? '').toLowerCase();
  if (!res.body || ctype.includes('application/json')) {
    const raw = await res.text();
    if (raw.trim()) {
      try { onData(JSON.parse(raw)); } catch { /* ignore */ }
    }
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    for (;;) {
      const idx = buf.indexOf('\n');
      if (idx === -1) break;
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try { onData(JSON.parse(payload)); } catch { /* ignore partial keepalive */ }
    }
  }
  if (buf.trim().startsWith('data:')) {
    const payload = buf.trim().slice(5).trim();
    if (payload && payload !== '[DONE]') {
      try { onData(JSON.parse(payload)); } catch { /* ignore */ }
    }
  }
}

/**
 * Stream a multi-turn chat reply across Anthropic / OpenAI-compatible / Gemini endpoints.
 * Falls back gracefully when a compatible provider answers with non-streaming JSON.
 */
export async function streamChat(
  messages: ChatMessage[],
  onDelta: (delta: string) => void,
  options: CompleteOptions = {},
): Promise<{ text: string; provider: LlmProvider; model: string }> {
  options.signal?.throwIfAborted();
  const { provider } = LLM_CONFIG;
  if (!provider || !isLlmConfigured()) {
    throw new LlmNotConfiguredError('No LLM configured. Set ZHIWO_LLM_PROVIDER and ZHIWO_LLM_API_KEY (or ZHIWO_LLM_BASE_URL for a local model).');
  }
  const key = LLM_CONFIG.apiKey(provider);
  const model = LLM_CONFIG.model || DEFAULT_MODEL[provider];
  const maxTokens = Math.max(options.maxTokens ?? 2000, LLM_CONFIG.minMaxTokens);
  const extra = LLM_CONFIG.extraBody;
  const signals = [options.signal, options.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined]
    .filter((s): s is AbortSignal => !!s);
  const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
  const fetchFn = options.fetchImpl ?? fetch;

  let text = '';
  const push = (chunk: unknown) => {
    if (typeof chunk === 'string' && chunk) {
      text += chunk;
      onDelta(chunk);
    }
  };

  if (provider === 'anthropic') {
    const sys = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const chat = messages.filter((m) => m.role !== 'system').map((m) => ({ role: m.role, content: m.content }));
    const res = await fetchFn(`${LLM_CONFIG.baseUrl || 'https://api.anthropic.com'}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: maxTokens, ...(sys ? { system: sys } : {}), messages: chat, stream: true, ...extra }),
      signal,
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 200);
      throw new Error(`LLM request failed: ${res.status} ${res.statusText}${detail ? ` — ${detail}` : ''}`);
    }
    await readSse(res, (ev: any) => {
      if (ev?.type === 'content_block_delta' && ev?.delta?.type === 'text_delta') push(ev.delta.text);
      else if (Array.isArray(ev?.content)) push(ev.content.filter((b: any) => b?.type === 'text').map((b: any) => b.text).join(''));
    });
    return { text, provider, model };
  }

  if (provider === 'gemini') {
    const base = LLM_CONFIG.baseUrl || 'https://generativelanguage.googleapis.com';
    const sys = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const contents = messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));
    const res = await fetchFn(`${base}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        ...(sys ? { systemInstruction: { parts: [{ text: sys }] } } : {}),
        contents,
        generationConfig: { maxOutputTokens: maxTokens },
        ...extra,
      }),
      signal,
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 200);
      throw new Error(`LLM request failed: ${res.status} ${res.statusText}${detail ? ` — ${detail}` : ''}`);
    }
    await readSse(res, (ev: any) => {
      const delta = (ev?.candidates?.[0]?.content?.parts ?? []).map((p: any) => p?.text ?? '').join('');
      push(delta);
    });
    return { text, provider, model };
  }

  const res = await fetchFn(`${LLM_CONFIG.baseUrl || 'https://api.openai.com/v1'}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ model, max_tokens: maxTokens, messages, stream: true, ...extra }),
    signal,
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(`LLM request failed: ${res.status} ${res.statusText}${detail ? ` — ${detail}` : ''}`);
  }
  await readSse(res, (ev: any) => {
    const ch = ev?.choices?.[0];
    push(ch?.delta?.content ?? ch?.message?.content);
  });
  return { text, provider, model };
}

async function completeOnce(
  provider: LlmProvider,
  prompt: string,
  maxTokens: number,
  options: CompleteOptions,
): Promise<unknown> {
  const key = LLM_CONFIG.apiKey(provider);
  const model = LLM_CONFIG.model || DEFAULT_MODEL[provider];
  const extra = LLM_CONFIG.extraBody;

  if (provider === 'anthropic') {
    const json = await post(`${LLM_CONFIG.baseUrl || 'https://api.anthropic.com'}/v1/messages`, {
      'x-api-key': key, 'anthropic-version': '2023-06-01',
    }, { model, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }], ...extra }, options);
    const text = (json?.content ?? []).filter((b: any) => b?.type === 'text').map((b: any) => b.text).join('');
    return parseJson(usable(text, json?.stop_reason === 'max_tokens'));
  }

  if (provider === 'gemini') {
    const base = LLM_CONFIG.baseUrl || 'https://generativelanguage.googleapis.com';
    const json = await post(`${base}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      'x-goog-api-key': key,
    }, {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', maxOutputTokens: maxTokens },
      ...extra,
    }, options);
    const cand = json?.candidates?.[0];
    const text = (cand?.content?.parts ?? []).map((p: any) => p?.text ?? '').join('');
    return parseJson(usable(text, cand?.finishReason === 'MAX_TOKENS'));
  }

  const json = await post(`${LLM_CONFIG.baseUrl || 'https://api.openai.com/v1'}/chat/completions`, (
    key ? { authorization: `Bearer ${key}` } : {}
  ), {
    model,
    max_tokens: maxTokens,
    ...(LLM_CONFIG.noJsonMode ? {} : { response_format: { type: 'json_object' } }),
    messages: [{ role: 'user', content: prompt }],
    ...extra,
  }, options);
  const choice = json?.choices?.[0];
  // `reasoning_content` (thinking) is deliberately ignored: only the answer is parsed.
  return parseJson(usable(choice?.message?.content ?? '', choice?.finish_reason === 'length'));
}
