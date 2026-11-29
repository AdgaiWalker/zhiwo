import { isLocalEndpoint } from './llmClient.js';

/**
 * embedClient — text embeddings over any OpenAI-compatible `/embeddings`
 * endpoint (OpenAI, 阿里云百炼 DashScope, SiliconFlow, a local Ollama, …).
 * One `fetch` per batch, no SDK.
 *
 * Configuration is read lazily from the environment (the vault's
 * `.zhiwo/.env` is loaded into it on open):
 *   ZHIWO_EMBED_API_KEY     key (falls back to OPENAI_API_KEY)
 *   ZHIWO_EMBED_BASE_URL    default https://api.openai.com/v1
 *   ZHIWO_EMBED_MODEL       default text-embedding-3-small
 *   ZHIWO_EMBED_DIMENSIONS  optional, for models that support shortening
 *   ZHIWO_EMBED_BATCH       texts per request, default 10 (DashScope's limit)
 *   ZHIWO_EMBED_OFF=1       disable even when a key is present
 */

export interface Embedder {
  /** Identifies the vector space: vectors from different ids are never compared. */
  id: string;
  /** True when requests stay on loopback (safe for local-only sources). */
  readonly local?: boolean;
  embed(texts: string[]): Promise<Float32Array[]>;
}

export class EmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EmbeddingError';
  }
}

const env = (name: string): string => process.env[name]?.trim() ?? '';

/** Scale to unit length so a dot product is a cosine. */
export function normalize(v: ArrayLike<number>): Float32Array {
  const out = new Float32Array(v.length);
  let sum = 0;
  for (let i = 0; i < v.length; i += 1) sum += v[i]! * v[i]!;
  const norm = Math.sqrt(sum) || 1;
  for (let i = 0; i < v.length; i += 1) out[i] = v[i]! / norm;
  return out;
}

export interface EmbedConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  dimensions?: number;
  batch: number;
}

export function embedConfigFromEnv(): EmbedConfig | null {
  if (env('ZHIWO_EMBED_OFF') === '1') return null;
  const baseUrl = (env('ZHIWO_EMBED_BASE_URL') || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const local = isLocalEndpoint(baseUrl);
  // OPENAI_API_KEY is only a fallback for OpenAI itself — never send it to another host.
  const apiKey = env('ZHIWO_EMBED_API_KEY') || (env('ZHIWO_EMBED_BASE_URL') ? '' : env('OPENAI_API_KEY'));
  if (!apiKey && !local) return null;
  const dims = Number.parseInt(env('ZHIWO_EMBED_DIMENSIONS'), 10);
  const batch = Number.parseInt(env('ZHIWO_EMBED_BATCH'), 10);
  return {
    apiKey,
    baseUrl,
    model: env('ZHIWO_EMBED_MODEL') || 'text-embedding-3-small',
    dimensions: Number.isFinite(dims) && dims > 0 ? dims : undefined,
    batch: Number.isFinite(batch) && batch > 0 ? Math.min(batch, 256) : 10,
  };
}

export function createEmbedder(cfg: EmbedConfig, fetchImpl: typeof fetch = fetch): Embedder {
  const host = (() => { try { return new URL(cfg.baseUrl).host; } catch { return cfg.baseUrl; } })();
  return {
    id: `${host}/${cfg.model}${cfg.dimensions ? `@${cfg.dimensions}` : ''}`,
    local: isLocalEndpoint(cfg.baseUrl),
    async embed(texts: string[]): Promise<Float32Array[]> {
      const out: Float32Array[] = [];
      for (let i = 0; i < texts.length; i += cfg.batch) {
        const input = texts.slice(i, i + cfg.batch).map((t) => t.slice(0, 8000) || ' ');
        let res: Response;
        try {
          res = await fetchImpl(`${cfg.baseUrl}/embeddings`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}),
            },
            body: JSON.stringify({
              model: cfg.model, input, encoding_format: 'float',
              ...(cfg.dimensions ? { dimensions: cfg.dimensions } : {}),
            }),
            signal: AbortSignal.timeout(20_000),
          });
        } catch (err) {
          throw new EmbeddingError(`embedding request failed: ${(err as Error).message}`);
        }
        if (!res.ok) {
          // A short prefix only: an error body can echo the input text.
          const detail = (await res.text().catch(() => '')).slice(0, 160);
          throw new EmbeddingError(`embedding request failed: ${res.status} ${res.statusText}${detail ? ` — ${detail}` : ''}`);
        }
        const json = await res.json() as { data?: { index?: number; embedding?: number[] }[] };
        const rows = [...(json.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
        if (rows.length !== input.length || rows.some((r) => !Array.isArray(r.embedding) || !r.embedding.length)) {
          throw new EmbeddingError('embedding response did not match the request');
        }
        for (const r of rows) out.push(normalize(r.embedding!));
      }
      return out;
    },
  };
}

/** The embedder configured in the environment, or null when there is none. */
export function embedderFromEnv(): Embedder | null {
  const cfg = embedConfigFromEnv();
  return cfg ? createEmbedder(cfg) : null;
}
