import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Hit, SearchFilter } from './index-db.js';
import type { Embedder } from './lib/embedClient.js';
import type { Item } from './types.js';
import type { RememberInput, RememberResult, Vault } from './vault.js';

/**
 * The vector lane. Markdown stays the source of truth; vectors are a second
 * DERIVED index next to the full-text one, there to find a record when the
 * question is worded differently from it.
 *
 * - Vectors live in `.zhiwo/vectors.sqlite`, a cache keyed by (embedder, text
 *   hash). Editing a record or switching model simply misses the cache; the
 *   file can be deleted at any time (it costs API calls to refill).
 * - `vault`-visibility records are NEVER sent to the embedding API.
 * - Keyword and vector lanes each produce their own candidates and are merged
 *   by reciprocal rank. Rememly's "vector selects, keywords only re-score"
 *   lost exact names, ids and numbers; neither lane gates the other here.
 * - Every failure degrades to keyword search and SAYS SO in the result.
 */

export function embedText(item: Pick<Item, 'title' | 'body' | 'tags'>): string {
  const body = item.body.trim() === item.title.trim() ? '' : item.body.trim();
  return [item.title.trim(), body, item.tags.join(' ')].filter(Boolean).join('\n');
}

const hashOf = (embedderId: string, text: string): string => (
  createHash('sha256').update(`${embedderId}\n${text}`).digest('hex'));

export class VectorCache {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS vectors (key TEXT PRIMARY KEY, dim INTEGER NOT NULL, vec BLOB NOT NULL);`);
  }

  static for(vault: Vault): VectorCache {
    return new VectorCache(join(vault.root, '.zhiwo', 'vectors.sqlite'));
  }

  close(): void { this.db.close(); }

  get(embedderId: string, text: string): Float32Array | null {
    const row = this.db.prepare('SELECT vec FROM vectors WHERE key = ?').get(hashOf(embedderId, text)) as
      { vec: Uint8Array } | undefined;
    if (!row) return null;
    // Copy: the BLOB's buffer is not guaranteed to be aligned for a Float32Array view.
    return new Float32Array(new Uint8Array(row.vec).buffer);
  }

  put(embedderId: string, text: string, vec: Float32Array): void {
    this.db.prepare('INSERT OR REPLACE INTO vectors (key, dim, vec) VALUES (?,?,?)')
      .run(hashOf(embedderId, text), vec.length, new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength));
  }

  count(): number {
    return (this.db.prepare('SELECT count(*) AS n FROM vectors').get() as { n: number }).n;
  }
}

export const dot = (a: Float32Array, b: Float32Array): number => {
  if (a.length !== b.length) return -1;
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += a[i]! * b[i]!;
  return s;
};

const embeddable = (item: Item): boolean => item.visibility !== 'vault';

export interface EmbedProgress { embedded: number; pending: number; skipped: number }

/**
 * Make sure these records have vectors, embedding at most `max` missing ones.
 * Returns how many are still missing so callers can report it.
 */
export async function ensureEmbedded(
  cache: VectorCache,
  embedder: Embedder,
  items: Item[],
  max = 200,
): Promise<EmbedProgress> {
  const allowed = items.filter(embeddable);
  const missing = allowed.filter((i) => !cache.get(embedder.id, embedText(i)));
  const batch = missing.slice(0, max);
  if (batch.length) {
    const vecs = await embedder.embed(batch.map(embedText));
    batch.forEach((item, i) => cache.put(embedder.id, embedText(item), vecs[i]!));
  }
  return { embedded: batch.length, pending: missing.length - batch.length, skipped: items.length - allowed.length };
}

export interface RecallResult {
  hits: Hit[];
  /** Which lanes contributed. */
  lanes: { keyword: boolean; vector: boolean };
  /** Set when the vector lane was wanted but could not run. */
  degraded?: string;
  /** Records still waiting for a vector (run `zhiwo embed`). */
  pending: number;
}

/** A vector candidate must be at least this fraction of the best match's similarity. */
const RELATIVE_FLOOR = 0.75;
const RRF_K = 60;

/**
 * Hybrid recall: keyword ∪ vector, merged by reciprocal rank fusion.
 *
 * No absolute similarity threshold: cosine ranges differ per model, and a
 * constant tuned for one silently breaks on the next (Rememly's score-space
 * lesson). The floor is relative to the best match instead.
 */
export async function hybridRecall(
  vault: Vault,
  query: string,
  filter: SearchFilter,
  embedder: Embedder | null,
): Promise<RecallResult> {
  const limit = filter.limit ?? 10;
  const wide = { ...filter, limit: limit * 3 };
  const keyword = vault.search(query, wide);
  if (!embedder) return { hits: keyword.slice(0, limit), lanes: { keyword: true, vector: false }, pending: 0 };

  let vector: Hit[] = [];
  let pending = 0;
  let degraded: string | undefined;
  const cache = VectorCache.for(vault);
  try {
    const candidates = vault.list({ ...filter, limit: 5000 }).filter((h) => embeddable(h.item));
    pending = (await ensureEmbedded(cache, embedder, candidates.map((h) => h.item))).pending;
    const [q] = await embedder.embed([query]);
    const scored = candidates
      .map((h) => ({ h, v: cache.get(embedder.id, embedText(h.item)) }))
      .filter((x): x is { h: Hit; v: Float32Array } => !!x.v)
      .map(({ h, v }) => ({ ...h, score: dot(q!, v) }))
      .sort((a, b) => b.score - a.score);
    const best = scored[0]?.score ?? 0;
    // Optional absolute floor for users who have calibrated it for THEIR model; off by default.
    const minSim = Number(process.env.ZHIWO_EMBED_MIN_SIM);
    const floor = Math.max(best * RELATIVE_FLOOR, Number.isFinite(minSim) && minSim > 0 ? minSim : 0);
    vector = best > 0 ? scored.filter((s) => s.score >= floor).slice(0, limit * 3) : [];
  } catch (err) {
    degraded = (err as Error).message;
  } finally {
    cache.close();
  }

  const fused = new Map<string, { hit: Hit; score: number }>();
  for (const lane of [keyword, vector]) {
    lane.forEach((hit, rank) => {
      const prev = fused.get(hit.item.id);
      fused.set(hit.item.id, { hit, score: (prev?.score ?? 0) + 1 / (RRF_K + rank + 1) });
    });
  }
  const hits = [...fused.values()].sort((a, b) => b.score - a.score).slice(0, limit)
    .map(({ hit, score }) => ({ ...hit, score }));
  return { hits, lanes: { keyword: true, vector: !degraded }, degraded, pending };
}

/**
 * `vault.remember` with semantic neighbours: records that mean the same thing
 * in different words are surfaced as similar (and run through the
 * contradiction guards) even when they share no keywords. The new record's
 * vector is stored so it is searchable at once. Falls back to plain
 * `remember` if embedding fails — a write never depends on the network.
 */
export async function rememberSemantic(
  vault: Vault,
  input: RememberInput,
  embedder: Embedder | null,
): Promise<RememberResult & { degraded?: string }> {
  if (!embedder || input.visibility === 'vault') return vault.remember(input);
  let neighbours: Hit[] = [];
  let degraded: string | undefined;
  try {
    const probe = [input.title?.trim(), input.body.trim()].filter(Boolean).join('\n');
    const r = await hybridRecall(vault, probe, {
      spaces: [input.space], statuses: ['active', 'hypothesis'], limit: 4,
    }, embedder);
    neighbours = r.hits;
    degraded = r.degraded;
  } catch (err) {
    degraded = (err as Error).message;
  }
  const result = vault.remember(input, new Date(), { neighbours });
  if (!degraded) {
    const cache = VectorCache.for(vault);
    try { await ensureEmbedded(cache, embedder, [result.item]); } catch (err) { degraded = (err as Error).message; } finally { cache.close(); }
  }
  return { ...result, degraded };
}
