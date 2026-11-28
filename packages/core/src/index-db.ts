import { mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseItem } from './markdown.js';
import type { Item } from './types.js';

/**
 * A derived, disposable SQLite index over the Markdown vault. The files are the
 * source of truth: deleting `.zhiwo/index.sqlite` loses nothing.
 */
const SCHEMA_VERSION = 1;

interface Row {
  id: string; path: string; space: string; facet: string; visibility: string; status: string;
  title: string; body: string; tags: string; source: string; confidence: number | null;
  created: string; updated: string; valid_from: string | null; valid_to: string | null;
  supersedes: string | null; superseded_by: string | null; mtime: number;
}

export interface SearchFilter {
  spaces?: string[];
  facets?: string[];
  statuses?: string[];
  visibilities?: string[];
  limit?: number;
}

export interface Hit { item: Item; path: string; score: number }

function rowToItem(r: Row): Item {
  return {
    id: r.id,
    title: r.title,
    body: r.body,
    facet: r.facet as Item['facet'],
    space: r.space,
    visibility: r.visibility as Item['visibility'],
    status: r.status as Item['status'],
    tags: r.tags ? r.tags.split('\u001f').filter(Boolean) : [],
    source: r.source,
    confidence: r.confidence ?? undefined,
    created: r.created,
    updated: r.updated,
    validFrom: r.valid_from ?? undefined,
    validTo: r.valid_to ?? undefined,
    supersedes: r.supersedes ?? undefined,
    supersededBy: r.superseded_by ?? undefined,
  };
}

/** Map `spaces/projects/acme-api/decision/x.md` → `projects/acme-api`. */
export function spaceOfPath(rel: string): string | null {
  const parts = rel.split(sep).join('/').split('/');
  if (parts[0] !== 'spaces') return null;
  if (parts[1] === 'personal' || parts[1] === 'work') return parts[1];
  if (parts[1] === 'projects' && parts[2] && parts.length > 3) return `projects/${parts[2]}`;
  return null;
}

const CJK = /[぀-ヿ㐀-鿿豈-﫿가-힯]/;

/**
 * Build an FTS5 trigram query. CJK runs have no word boundaries, so a long
 * phrase is broken into overlapping trigrams OR-ed together; bm25 then ranks
 * items that share more of them higher. Terms shorter than 3 characters cannot
 * use the trigram index and are returned separately for a LIKE fallback.
 */
export function buildQuery(q: string): { fts: string | null; short: string[] } {
  const terms = q.split(/[\s,，。.!！?？;；:：、"'“”‘’()（）[\]【】<>《》/\\|]+/).filter(Boolean);
  const grams = new Set<string>();
  const short: string[] = [];
  for (const raw of terms) {
    const t = raw.toLowerCase();
    const chars = [...t];
    if (chars.length < 3) { short.push(t); continue; }
    if (CJK.test(t) && chars.length > 3) {
      for (let i = 0; i + 3 <= chars.length; i += 1) grams.add(chars.slice(i, i + 3).join(''));
      // Bigrams catch near-misses trigrams can't ("最小版本" vs "最小可用版本").
      for (let i = 0; i + 2 <= chars.length && short.length < 24; i += 1) short.push(chars.slice(i, i + 2).join(''));
    } else {
      grams.add(t);
    }
  }
  const list = [...grams].slice(0, 48).map((g) => `"${g.replace(/"/g, '""')}"`);
  return { fts: list.length ? list.join(' OR ') : null, short };
}

export class VaultIndex {
  readonly db: DatabaseSync;

  constructor(private readonly root: string, dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;');
    const version = (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    if (version !== SCHEMA_VERSION) {
      this.db.exec(`
        DROP TABLE IF EXISTS items; DROP TABLE IF EXISTS items_fts;
        CREATE TABLE items (
          id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, space TEXT NOT NULL, facet TEXT NOT NULL,
          visibility TEXT NOT NULL, status TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
          tags TEXT NOT NULL, source TEXT NOT NULL, confidence REAL, created TEXT NOT NULL,
          updated TEXT NOT NULL, valid_from TEXT, valid_to TEXT, supersedes TEXT, superseded_by TEXT,
          mtime REAL NOT NULL
        );
        CREATE INDEX items_space_idx ON items(space, status);
        CREATE VIRTUAL TABLE items_fts USING fts5(id UNINDEXED, title, body, tags, tokenize='trigram');
        PRAGMA user_version = ${SCHEMA_VERSION};
      `);
    }
  }

  close(): void { this.db.close(); }

  private *walk(dir: string): Generator<string> {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) yield* this.walk(p);
      else if (e.isFile() && e.name.endsWith('.md')) yield p;
    }
  }

  /** Incrementally bring the index in line with the files. Returns change counts. */
  sync(): { added: number; updated: number; removed: number; skipped: string[] } {
    const known = new Map<string, number>();
    for (const r of this.db.prepare('SELECT path, mtime FROM items').all() as { path: string; mtime: number }[]) {
      known.set(r.path, r.mtime);
    }
    const seen = new Set<string>();
    let added = 0; let updated = 0; let removed = 0;
    const skipped: string[] = [];
    this.db.exec('BEGIN');
    try {
      for (const abs of this.walk(join(this.root, 'spaces'))) {
        const rel = relative(this.root, abs).split(sep).join('/');
        const space = spaceOfPath(rel);
        if (!space) continue;
        const mtime = statSync(abs).mtimeMs;
        seen.add(rel);
        if (known.get(rel) === mtime) continue;
        const item = parseItem(readFileSync(abs, 'utf8'), space);
        if (!item) { if (known.has(rel)) { this.removePath(rel); removed += 1; } continue; }
        const clash = this.db.prepare('SELECT path FROM items WHERE id = ? AND path != ?').get(item.id, rel) as { path: string } | undefined;
        if (clash) { skipped.push(`${rel} (duplicate id ${item.id}, kept ${clash.path})`); continue; }
        if (known.has(rel)) updated += 1; else added += 1;
        this.upsert(item, rel, mtime);
      }
      for (const path of known.keys()) {
        if (!seen.has(path)) { this.removePath(path); removed += 1; }
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return { added, updated, removed, skipped };
  }

  upsert(item: Item, rel: string, mtime: number): void {
    this.removePath(rel);
    this.db.prepare('DELETE FROM items_fts WHERE id = ?').run(item.id);
    this.db.prepare('DELETE FROM items WHERE id = ?').run(item.id);
    this.db.prepare(`INSERT INTO items VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      item.id, rel, item.space, item.facet, item.visibility, item.status, item.title, item.body,
      item.tags.join('\u001f'), item.source, item.confidence ?? null, item.created, item.updated,
      item.validFrom ?? null, item.validTo ?? null, item.supersedes ?? null, item.supersededBy ?? null, mtime,
    );
    this.db.prepare('INSERT INTO items_fts (id, title, body, tags) VALUES (?,?,?,?)')
      .run(item.id, item.title, item.body, item.tags.join(' '));
  }

  private removePath(rel: string): void {
    const row = this.db.prepare('SELECT id FROM items WHERE path = ?').get(rel) as { id: string } | undefined;
    if (!row) return;
    this.db.prepare('DELETE FROM items_fts WHERE id = ?').run(row.id);
    this.db.prepare('DELETE FROM items WHERE id = ?').run(row.id);
  }

  get(id: string): { item: Item; path: string } | null {
    const r = this.db.prepare('SELECT * FROM items WHERE id = ?').get(id) as Row | undefined;
    return r ? { item: rowToItem(r), path: r.path } : null;
  }

  private where(f: SearchFilter, alias = 'i'): { sql: string; params: string[] } {
    const clauses: string[] = [];
    const params: string[] = [];
    const inList = (col: string, values?: string[]) => {
      if (!values || values.includes('*')) return;
      if (!values.length) { clauses.push('0'); return; }
      clauses.push(`${alias}.${col} IN (${values.map(() => '?').join(',')})`);
      params.push(...values);
    };
    if (f.spaces && !f.spaces.includes('*')) {
      if (!f.spaces.length) clauses.push('0');
      else {
        clauses.push(`(${f.spaces.map((s) => (s.endsWith('/*') ? `${alias}.space LIKE ?` : `${alias}.space = ?`)).join(' OR ')})`);
        params.push(...f.spaces.map((s) => (s.endsWith('/*') ? `${s.slice(0, -1)}%` : s)));
      }
    }
    inList('facet', f.facets);
    inList('status', f.statuses ?? ['active']);
    inList('visibility', f.visibilities);
    return { sql: clauses.length ? clauses.join(' AND ') : '1', params };
  }

  /** Newest-first listing under a filter. */
  list(f: SearchFilter, orderBy = 'i.updated DESC'): Hit[] {
    const w = this.where(f);
    const rows = this.db.prepare(`SELECT * FROM items i WHERE ${w.sql} ORDER BY ${orderBy} LIMIT ?`)
      .all(...w.params, f.limit ?? 50) as unknown as Row[];
    return rows.map((r) => ({ item: rowToItem(r), path: r.path, score: 0 }));
  }

  search(query: string, f: SearchFilter): Hit[] {
    const limit = f.limit ?? 10;
    const { fts, short } = buildQuery(query);
    const w = this.where(f);
    const scores = new Map<string, { row: Row; score: number }>();
    if (fts) {
      const rows = this.db.prepare(`
        SELECT i.*, bm25(items_fts, 0, 3.0, 1.0, 2.0) AS rank FROM items_fts
        JOIN items i ON i.id = items_fts.id
        WHERE items_fts MATCH ? AND ${w.sql}
        ORDER BY rank LIMIT ?`).all(fts, ...w.params, limit * 4) as unknown as (Row & { rank: number })[];
      for (const r of rows) scores.set(r.id, { row: r, score: -r.rank });
    }
    // Each short-term hit adds 1; a lone bigram match is too weak to count when
    // the query had several, so require at least half of them to match.
    const likeHits = new Map<string, { row: Row; n: number }>();
    for (const term of [...new Set(short)]) {
      const like = `%${term.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
      const rows = this.db.prepare(`
        SELECT i.* FROM items i
        WHERE (lower(i.title) LIKE ? ESCAPE '\\' OR lower(i.body) LIKE ? ESCAPE '\\') AND ${w.sql}
        LIMIT ?`).all(like, like, ...w.params, limit * 4) as unknown as Row[];
      for (const r of rows) likeHits.set(r.id, { row: r, n: (likeHits.get(r.id)?.n ?? 0) + 1 });
    }
    const uniqueShort = new Set(short).size;
    const minHits = uniqueShort > 1 ? Math.ceil(uniqueShort / 2) : 1;
    for (const [id, { row, n }] of likeHits) {
      if (n < minHits) continue;
      const prev = scores.get(id);
      scores.set(id, { row, score: (prev?.score ?? 0) + n / uniqueShort });
    }
    return [...scores.values()]
      .sort((a, b) => b.score - a.score || b.row.updated.localeCompare(a.row.updated))
      .slice(0, limit)
      .map(({ row, score }) => ({ item: rowToItem(row), path: row.path, score }));
  }
}
