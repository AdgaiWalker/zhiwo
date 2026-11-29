import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { openDatabase, type DatabaseSync } from './sqlite.js';
import type { Hit, SearchFilter } from './index-db.js';
import type { Embedder } from './lib/embedClient.js';
import type { Item } from './types.js';
import type { RememberInput, RememberResult, Vault } from './vault.js';
import { statePath } from './layout.js';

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
 * - Nearest-neighbour search runs inside SQLite through the `sqlite-vec`
 *   extension when it is installed (an optional dependency with prebuilt
 *   binaries; roadmap A8). Without it — or with ZHIWO_VEC=off — vectors are
 *   compared in JS, as before. Same results up to 4,096 candidates; beyond
 *   that only the 4,096 nearest are considered.
 */

const require = createRequire(import.meta.url);
/** Up to this many neighbours per query (sqlite-vec's own limit). */
const VEC_MAX_K = 4096;

/** Load sqlite-vec into a database if it is installed and allowed. Never throws. */
function loadVec(db: DatabaseSync): boolean {
  if (process.env.ZHIWO_VEC === 'off') return false;
  try {
    const vec = require('sqlite-vec') as { load(db: unknown): void };
    vec.load(db);
    return true;
  } catch { return false; }
}

export function embedText(item: Pick<Item, 'title' | 'body' | 'tags'>): string {
  const body = item.body.trim() === item.title.trim() ? '' : item.body.trim();
  return [item.title.trim(), body, item.tags.join(' ')].filter(Boolean).join('\n');
}

const hashOf = (embedderId: string, text: string): string => (
  createHash('sha256').update(`${embedderId}\n${text}`).digest('hex'));

export class VectorCache {
  private readonly db: DatabaseSync;
  /** sqlite-vec is loaded: records are indexed for nearest-neighbour search in SQLite. */
  readonly indexed: boolean;

  constructor(path: string) {
    this.db = openDatabase(path, { busyTimeoutMs: 3000, allowExtension: true });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS vectors (key TEXT PRIMARY KEY, dim INTEGER NOT NULL, vec BLOB NOT NULL);`);
    this.indexed = loadVec(this.db);
    this.db.enableLoadExtension(false);
    if (this.indexed) {
      // Which record holds which row of which vector table, and for which text (an edit changes the key).
      this.db.exec(`CREATE TABLE IF NOT EXISTS vec_rows (
        n INTEGER PRIMARY KEY, rid TEXT NOT NULL, tbl TEXT NOT NULL, key TEXT NOT NULL, UNIQUE (rid, tbl));`);
    }
  }

  /** One vec0 table per (embedder, dimension): switching model never mixes vector spaces. */
  private table(embedderId: string, dim: number): string {
    const name = `vec_${createHash('sha256').update(embedderId).digest('hex').slice(0, 10)}_${dim}`;
    this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${name} USING vec0(embedding float[${dim}] distance_metric=cosine)`);
    return name;
  }

  /** Put a record's vector into the nearest-neighbour index (no-op without sqlite-vec). */
  index(embedderId: string, rid: string, text: string, vec: Float32Array): void {
    if (!this.indexed) return;
    const tbl = this.table(embedderId, vec.length);
    const key = hashOf(embedderId, text);
    const row = this.db.prepare('SELECT n, key FROM vec_rows WHERE rid = ? AND tbl = ?').get(rid, tbl) as { n: number | bigint; key: string } | undefined;
    if (row?.key === key) return;
    const blob = new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
    if (row) {
      this.db.prepare(`UPDATE ${tbl} SET embedding = ? WHERE rowid = ?`).run(blob, BigInt(row.n));
      this.db.prepare('UPDATE vec_rows SET key = ? WHERE n = ?').run(key, BigInt(row.n));
      return;
    }
    const n = BigInt(this.db.prepare('INSERT INTO vec_rows (rid, tbl, key) VALUES (?, ?, ?)').run(rid, tbl, key).lastInsertRowid);
    // node:sqlite binds JS numbers as REAL; vec0 rowids must be integers, hence BigInt.
    this.db.prepare(`INSERT INTO ${tbl} (rowid, embedding) VALUES (?, ?)`).run(n, blob);
  }

  /** Whether `rid` is indexed with the vector of exactly this text. */
  isIndexed(embedderId: string, rid: string, text: string, dim: number): boolean {
    if (!this.indexed) return false;
    const tbl = this.table(embedderId, dim);
    const row = this.db.prepare('SELECT key FROM vec_rows WHERE rid = ? AND tbl = ?').get(rid, tbl) as { key: string } | undefined;
    return row?.key === hashOf(embedderId, text);
  }

  /** rid → text key of every record indexed for this embedder (one query, for a whole recall). */
  indexedKeys(embedderId: string): Map<string, string> {
    if (!this.indexed) return new Map();
    const prefix = `vec_${createHash('sha256').update(embedderId).digest('hex').slice(0, 10)}_%`;
    const rows = this.db.prepare('SELECT rid, key FROM vec_rows WHERE tbl LIKE ?').all(prefix) as { rid: string; key: string }[];
    return new Map(rows.map((r) => [r.rid, r.key]));
  }

  /** Rows in this embedder's table (every record ever indexed, whatever its status now). */
  size(embedderId: string, dim: number): number {
    if (!this.indexed) return 0;
    const tbl = this.table(embedderId, dim);
    return Number((this.db.prepare('SELECT count(*) AS n FROM vec_rows WHERE tbl = ?').get(tbl) as { n: number | bigint }).n);
  }

  /**
   * Drop rows of records that are no longer live (forgotten, retracted,
   * superseded, deleted): they only crowd the neighbour search. Returns how many.
   */
  prune(embedderId: string, live: ReadonlySet<string>): number {
    if (!this.indexed) return 0;
    const prefix = `vec_${createHash('sha256').update(embedderId).digest('hex').slice(0, 10)}_%`;
    const dead = (this.db.prepare('SELECT n, rid, tbl FROM vec_rows WHERE tbl LIKE ?').all(prefix) as { n: number | bigint; rid: string; tbl: string }[])
      .filter((r) => !live.has(r.rid));
    for (const r of dead) {
      this.db.prepare(`DELETE FROM ${r.tbl} WHERE rowid = ?`).run(BigInt(r.n));
      this.db.prepare('DELETE FROM vec_rows WHERE n = ?').run(BigInt(r.n));
    }
    return dead.length;
  }

  /** The `k` nearest records to `q`, with cosine similarity. */
  nearest(embedderId: string, q: Float32Array, k: number): { rid: string; sim: number }[] {
    if (!this.indexed) return [];
    const tbl = this.table(embedderId, q.length);
    const rows = this.db.prepare(`SELECT r.rid AS rid, v.distance AS distance FROM ${tbl} v JOIN vec_rows r ON r.n = v.rowid
      WHERE v.embedding MATCH ? AND k = ? ORDER BY v.distance`)
      .all(new Uint8Array(q.buffer, q.byteOffset, q.byteLength), Math.max(1, Math.min(VEC_MAX_K, k))) as { rid: string; distance: number }[];
    return rows.map((r) => ({ rid: r.rid, sim: 1 - r.distance }));
  }

  static for(vault: Vault): VectorCache {
    return new VectorCache(statePath(vault.root, 'vectors.sqlite'));
  }

  close(): void { this.db.close(); }

  get(embedderId: string, text: string): Float32Array | null {
    const row = this.db.prepare('SELECT vec FROM vectors WHERE key = ?').get(hashOf(embedderId, text)) as
      { vec: Uint8Array } | undefined;
    if (!row) return null;
    // Copy: the BLOB's buffer is not guaranteed to be aligned for a Float32Array view.
    return new Float32Array(new Uint8Array(row.vec).buffer);
  }

  /** Fetch cached vectors for many texts in bounded IN chunks, eliminating N+1 queries. */
  getMany(embedderId: string, texts: string[]): Map<string, Float32Array> {
    const out = new Map<string, Float32Array>();
    const byKey = new Map<string, string[]>();
    for (const t of texts) {
      const key = hashOf(embedderId, t);
      const list = byKey.get(key) ?? [];
      if (!list.includes(t)) list.push(t);
      byKey.set(key, list);
    }
    const keys = [...byKey.keys()];
    for (let i = 0; i < keys.length; i += 400) {
      const chunk = keys.slice(i, i + 400);
      const rows = this.db.prepare(`SELECT key, vec FROM vectors WHERE key IN (${chunk.map(() => '?').join(',')})`)
        .all(...chunk) as { key: string; vec: Uint8Array }[];
      for (const r of rows) {
        const vec = new Float32Array(new Uint8Array(r.vec).buffer);
        for (const t of byKey.get(r.key) ?? []) out.set(t, vec);
      }
    }
    return out;
  }

  put(embedderId: string, text: string, vec: Float32Array): void {
    this.db.prepare('INSERT OR REPLACE INTO vectors (key, dim, vec) VALUES (?,?,?)')
      .run(hashOf(embedderId, text), vec.length, new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength));
  }

  count(): number {
    return (this.db.prepare('SELECT count(*) AS n FROM vectors').get() as { n: number }).n;
  }
}

const dot = (a: Float32Array, b: Float32Array): number => {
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
  const missing: Item[] = [];
  // Records already in the neighbour index with this very text need no lookup at all.
  const indexed = cache.indexedKeys(embedder.id);
  for (const i of allowed) {
    const text = embedText(i);
    if (indexed.size && indexed.get(i.id) === hashOf(embedder.id, text)) continue;
    const v = cache.get(embedder.id, text);
    if (!v) { missing.push(i); continue; }
    // Cached but not yet in the neighbour index (index added later, or the record was edited back).
    if (cache.indexed && !cache.isIndexed(embedder.id, i.id, text, v.length)) cache.index(embedder.id, i.id, text, v);
  }
  const batch = missing.slice(0, max);
  if (batch.length) {
    const vecs = await embedder.embed(batch.map(embedText));
    batch.forEach((item, i) => {
      cache.put(embedder.id, embedText(item), vecs[i]!);
      cache.index(embedder.id, item.id, embedText(item), vecs[i]!);
    });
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

/**
 * Which vector candidates are worth returning.
 *
 * Measured on a real model (bge-m3, 2026-11-29): cosines are compressed into
 * roughly 0.33–0.66, so "at least 75% of the best match" let nearly every
 * record through, and an unrelated question came back with the whole vault.
 * The cut is therefore taken from the DISTRIBUTION of this query's scores:
 *
 *  - no signal: when the scores are flat (spread under 6% of their mean) the
 *    model sees nothing in particular and the lane returns nothing;
 *  - otherwise keep what stands out — at least one standard deviation above
 *    the mean, and never below 75% of the best.
 *
 * Still no absolute constant (the score-space lesson): both tests are relative
 * to the scores the same model gave the same query. With fewer than
 * MIN_FOR_STATS candidates the statistics mean little, so only the relative
 * floor applies. ZHIWO_EMBED_MIN_SIM remains as an opt-in absolute floor.
 */
const RELATIVE_FLOOR = 0.75;
const MIN_FOR_STATS = 6;
const FLAT_SPREAD = 0.06;

export function vectorCut(scores: number[]): number {
  if (!scores.length) return Infinity;
  const best = Math.max(...scores);
  if (best <= 0) return Infinity;
  let cut = best * RELATIVE_FLOOR;
  if (scores.length >= MIN_FOR_STATS) {
    const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
    const sd = Math.sqrt(scores.reduce((a, b) => a + (b - mean) ** 2, 0) / scores.length);
    if (mean > 0 && sd / mean < FLAT_SPREAD) return Infinity;
    cut = Math.max(cut, mean + sd);
  }
  const minSim = Number(process.env.ZHIWO_EMBED_MIN_SIM);
  return Math.max(cut, Number.isFinite(minSim) && minSim > 0 ? minSim : 0);
}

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
  /**
   * Pass the same object to several calls for one query: the query is embedded once and kept here.
   * Optional `accepts` pre-filters hits and embedding candidates so inaccessible items are never embedded.
   */
  memo?: { queryVector?: Float32Array; accepts?: (hit: Hit) => boolean },
): Promise<RecallResult> {
  const accepts = memo?.accepts ?? (() => true);
  const limit = filter.limit ?? 10;
  const wide = { ...filter, limit: limit * 3 };
  const keyword = vault.search(query, wide).filter(accepts);
  if (!embedder) return { hits: keyword.slice(0, limit), lanes: { keyword: true, vector: false }, pending: 0 };

  let vector: Hit[] = [];
  let pending = 0;
  let degraded: string | undefined;
  const cache = VectorCache.for(vault);
  try {
    const candidates = vault.list({ ...filter, limit: 5000 }).filter((h) => accepts(h) && embeddable(h.item));
    const rawOnRead = process.env.ZHIWO_EMBED_ON_READ?.trim();
    const parsedOnRead = rawOnRead ? Number.parseInt(rawOnRead, 10) : 10;
    const maxOnRead = Number.isFinite(parsedOnRead) && parsedOnRead >= 0 ? parsedOnRead : 10;
    pending = (await ensureEmbedded(cache, embedder, candidates.map((h) => h.item), maxOnRead)).pending;
    const [q] = memo?.queryVector ? [memo.queryVector] : await embedder.embed([query]);
    if (memo && q) memo.queryVector = q;
    const scoreCandidates = (vec: Float32Array) => {
      const vecs = cache.getMany(embedder.id, candidates.map((h) => embedText(h.item)));
      return candidates
        .map((h) => ({ h, v: vecs.get(embedText(h.item)) }))
        .filter((x): x is { h: Hit; v: Float32Array } => !!x.v)
        .map(({ h, v }) => ({ ...h, score: dot(vec, v) }))
        .sort((a, b) => b.score - a.score);
    };
    let scored: Hit[];
    if (cache.indexed) {
      // Nearest neighbours inside SQLite, then only those this filter allows.
      const allowedIds = new Map(candidates.map((h) => [h.item.id, h]));
      // Dead rows (no longer live records) count against the k limit: clear them out once the table nears it.
      if (cache.size(embedder.id, q!.length) > VEC_MAX_K * 0.8) {
        const live = new Set(vault.list({ statuses: ['active', 'hypothesis'], limit: 1_000_000 }).map((h) => h.item.id));
        if (cache.size(embedder.id, q!.length) > live.size) cache.prune(embedder.id, live);
      }
      const totalVecs = cache.size(embedder.id, q!.length);
      if (totalVecs > VEC_MAX_K && candidates.length < VEC_MAX_K) {
        // Global top-k could crowd out a smaller filtered subspace (e.g. a single project): score candidates directly.
        scored = scoreCandidates(q!);
      } else {
        // The table holds every record ever indexed — other spaces, forgotten ones — so asking for only as many
        // neighbours as there are candidates could let disallowed records crowd allowed ones out. Ask for all
        // rows (up to sqlite-vec's limit), then keep what this filter allows.
        scored = cache.nearest(embedder.id, q!, Math.min(VEC_MAX_K, Math.max(totalVecs, limit)))
          .flatMap(({ rid, sim }) => { const h = allowedIds.get(rid); return h ? [{ ...h, score: sim }] : []; });
      }
    } else {
      scored = scoreCandidates(q!);
    }
    const cut = vectorCut(scored.map((x) => x.score));
    vector = scored.filter((x) => x.score >= cut).slice(0, limit);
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
