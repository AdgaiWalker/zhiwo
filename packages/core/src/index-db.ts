import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { openDatabase, type DatabaseSync } from './sqlite.js';
import { LockBusyError } from './lock.js';
import { parseItem } from './markdown.js';
import { parseSource, type Source, type TurnRole } from './sources.js';
import { SERVABLE, type Item } from './types.js';

/**
 * A derived, disposable SQLite index over the Markdown vault. The files are the
 * source of truth: deleting `.zhiwo/index.sqlite` loses nothing.
 */
/**
 * 5: index `sources/` turns in FTS5 (`source_files`, `source_turns`, `source_turns_fts`).
 * 4: store file byte size alongside mtime so same-millisecond updates never cache-hit.
 * 3: the full-text table is keyed by the items table's rowid. (2 deleted from it
 * by an unindexed `id` column: a full scan per write, 9 ms each at 10k records.)
 */
const SCHEMA_VERSION = 5;

interface Row {
  id: string; path: string; updated: string; data: string;
}

export interface SearchFilter {
  spaces?: string[];
  facets?: string[];
  kinds?: string[];
  /** Stored statuses to include; default `['active']`. */
  statuses?: string[];
  visibilities?: string[];
  limit?: number;
}

export interface Hit { item: Item; path: string; score: number }

export interface SourceTurnHit {
  source: string;
  client: string;
  id: string;
  title?: string;
  space: string;
  visibility: Source['visibility'];
  turn: number;
  role: TurnRole;
  at?: string;
  excerpt: string;
  score: number;
}

const rowToItem = (r: Row): Item => JSON.parse(r.data) as Item;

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

  /**
   * @param exclusive runs a function holding the vault's write lock (see lock.ts).
   */
  constructor(
    private readonly root: string,
    dbPath: string,
    private readonly exclusive: <T>(fn: () => T, opts?: { waitMs?: number }) => T = (fn) => fn(),
    /** Told about files changed or removed outside Zhiwo (hand edits), with the version the index last saw. */
    private readonly onExternalChange?: (previous: Item, rel: string, removed: boolean) => void,
  ) {
    this.db = openDatabase(dbPath, { busyTimeoutMs: 3000 });
    // Creating or rebuilding the schema is a write: do it under the vault lock, and re-check inside it.
    const versionOf = () => (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    if (versionOf() !== SCHEMA_VERSION) {
      this.exclusive(() => {
        if (versionOf() === SCHEMA_VERSION) return;
        this.db.exec(`
          DROP TABLE IF EXISTS items; DROP TABLE IF EXISTS items_fts; DROP TABLE IF EXISTS evidence;
          DROP TABLE IF EXISTS source_files; DROP TABLE IF EXISTS source_turns; DROP TABLE IF EXISTS source_turns_fts;
          CREATE TABLE items (
            id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, space TEXT NOT NULL, kind TEXT NOT NULL,
            facet TEXT NOT NULL, visibility TEXT NOT NULL, status TEXT NOT NULL, title TEXT NOT NULL,
            body TEXT NOT NULL, updated TEXT NOT NULL, mtime REAL NOT NULL, size INTEGER NOT NULL DEFAULT 0,
            data TEXT NOT NULL
          );
          CREATE INDEX items_space_idx ON items(space, status);
          CREATE TABLE evidence (item_id TEXT NOT NULL, ref TEXT NOT NULL);
          CREATE INDEX evidence_ref_idx ON evidence(ref);
          CREATE INDEX evidence_item_idx ON evidence(item_id);
          CREATE VIRTUAL TABLE items_fts USING fts5(title, body, tags, tokenize='trigram');
          CREATE TABLE source_files (
            path TEXT PRIMARY KEY, client TEXT NOT NULL, sid TEXT NOT NULL, title TEXT,
            space TEXT NOT NULL, visibility TEXT NOT NULL, mtime REAL NOT NULL, size INTEGER NOT NULL DEFAULT 0
          );
          CREATE INDEX source_files_client_idx ON source_files(client, space);
          CREATE TABLE source_turns (
            id INTEGER PRIMARY KEY, path TEXT NOT NULL, turn_idx INTEGER NOT NULL,
            role TEXT NOT NULL, at TEXT, text TEXT NOT NULL
          );
          CREATE INDEX source_turns_path_idx ON source_turns(path);
          CREATE VIRTUAL TABLE source_turns_fts USING fts5(text, tokenize='trigram');
          PRAGMA user_version = ${SCHEMA_VERSION};
        `);
      });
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

  /**
   * Incrementally bring the index in line with the files. Returns change counts.
   *
   * Two phases, because this runs on every read and from several processes at
   * once. Phase 1 only READS (files and index) and works out what would
   * change; almost always nothing does, and the call ends there without ever
   * taking a write lock. Phase 2 applies the changes under the vault's write
   * lock in one IMMEDIATE transaction — a deferred transaction that reads
   * first and writes later fails with SQLITE_BUSY_SNAPSHOT when another
   * process commits in between, and no busy timeout can rescue that.
   */
  sync(): { added: number; updated: number; removed: number; skipped: string[] } {
    const plan = this.plan();
    if (!plan.upserts.length && !plan.removals.length) {
      return { added: 0, updated: 0, removed: 0, skipped: plan.skipped };
    }
    try {
      return this.applyPlan();
    } catch (err) {
      // Another process is in the middle of a long write (an import, a backfill): read the index
      // as it is rather than stall — the next call picks the changes up.
      if (err instanceof LockBusyError) return { added: 0, updated: 0, removed: 0, skipped: plan.skipped };
      throw err;
    }
  }

  private applyPlan(): { added: number; updated: number; removed: number; skipped: string[] } {
    return this.exclusive(() => {
      // Re-plan inside the lock: another process may have applied the same changes meanwhile.
      const fresh = this.plan();
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const previous = (rel: string) => {
          const r = this.db.prepare('SELECT id, path, updated, data FROM items WHERE path = ?').get(rel) as Row | undefined;
          return r ? rowToItem(r) : null;
        };
        for (const path of fresh.removals) {
          const old = previous(path);
          if (old && this.onExternalChange) this.onExternalChange(old, path, true);
          this.removePath(path);
        }
        for (const u of fresh.upserts) {
          const old = u.isNew ? null : previous(u.rel);
          if (old && this.onExternalChange) this.onExternalChange(old, u.rel, false);
          this.upsert(u.item, u.rel, u.mtime, u.size);
        }
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
      return {
        added: fresh.upserts.filter((u) => u.isNew).length,
        updated: fresh.upserts.filter((u) => !u.isNew).length,
        removed: fresh.removals.length,
        skipped: fresh.skipped,
      };
    }, { waitMs: 0 });
  }

  /** Read-only: what the files say versus what the index holds. */
  private plan(): {
    upserts: { item: Item; rel: string; mtime: number; size: number; isNew: boolean }[];
    removals: string[];
    skipped: string[];
  } {
    const known = new Map<string, { mtime: number; size: number }>();
    for (const r of this.db.prepare('SELECT path, mtime, size FROM items').all() as { path: string; mtime: number; size: number }[]) {
      known.set(r.path, { mtime: r.mtime, size: r.size });
    }
    const seen = new Set<string>();
    const upserts: { item: Item; rel: string; mtime: number; size: number; isNew: boolean }[] = [];
    const removals: string[] = [];
    const skipped: string[] = [];
    const claimed = new Map<string, string>();
    for (const abs of this.walk(join(this.root, 'spaces'))) {
      const rel = relative(this.root, abs).split(sep).join('/');
      const space = spaceOfPath(rel);
      if (!space) continue;
      let mtime: number;
      let size: number;
      try {
        const st = statSync(abs);
        mtime = st.mtimeMs;
        size = st.size;
      } catch { continue; } // removed while we walked
      seen.add(rel);
      const k = known.get(rel);
      if (k && k.mtime === mtime && k.size === size) continue;
      let item: Item | null;
      try { item = parseItem(readFileSync(abs, 'utf8'), space); } catch { continue; }
      if (!item) { if (known.has(rel)) removals.push(rel); continue; }
      const clash = (this.db.prepare('SELECT path FROM items WHERE id = ? AND path != ?').get(item.id, rel) as { path: string } | undefined)?.path
        ?? (claimed.get(item.id) !== rel ? claimed.get(item.id) : undefined);
      if (clash && existsSync(join(this.root, clash))) { skipped.push(`${rel} (duplicate id ${item.id}, kept ${clash})`); continue; }
      claimed.set(item.id, rel);
      upserts.push({ item, rel, mtime, size, isNew: !k });
    }
    for (const path of known.keys()) if (!seen.has(path)) removals.push(path);
    return { upserts, removals, skipped };
  }

  upsert(item: Item, rel: string, mtime: number, size = 0): void {
    this.removePath(rel);
    this.removeId(item.id);
    const { lastInsertRowid } = this.db.prepare('INSERT INTO items VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
      item.id, rel, item.space, item.kind, item.facet, item.visibility, item.status, item.title, item.body,
      item.updated, mtime, size, JSON.stringify(item),
    );
    this.db.prepare('INSERT INTO items_fts (rowid, title, body, tags) VALUES (?,?,?,?)')
      .run(lastInsertRowid, item.title, item.body, [...item.tags, ...item.appliesTo].join(' '));
    const ins = this.db.prepare('INSERT INTO evidence (item_id, ref) VALUES (?,?)');
    for (const ref of new Set(item.evidence.map((e) => e.ref))) ins.run(item.id, ref);
  }

  private txOpen = false;

  /** Group many index writes into one transaction (batch mode); `commit` closes it. */
  begin(): void {
    if (this.txOpen) return;
    this.db.exec('BEGIN IMMEDIATE');
    this.txOpen = true;
  }

  commit(): void {
    if (!this.txOpen) return;
    this.txOpen = false;
    this.db.exec('COMMIT');
  }

  /** Drop a record from the index after its file was deleted by Zhiwo itself. */
  removeById(id: string): void { this.removeId(id); }

  private removeId(id: string): void {
    const row = this.db.prepare('SELECT rowid FROM items WHERE id = ?').get(id) as { rowid: number } | undefined;
    if (row) this.db.prepare('DELETE FROM items_fts WHERE rowid = ?').run(row.rowid);
    this.db.prepare('DELETE FROM evidence WHERE item_id = ?').run(id);
    this.db.prepare('DELETE FROM items WHERE id = ?').run(id);
  }

  private removePath(rel: string): void {
    const row = this.db.prepare('SELECT id FROM items WHERE path = ?').get(rel) as { id: string } | undefined;
    if (row) this.removeId(row.id);
  }

  get(id: string): { item: Item; path: string } | null {
    const r = this.db.prepare('SELECT id, path, updated, data FROM items WHERE id = ?').get(id) as Row | undefined;
    return r ? { item: rowToItem(r), path: r.path } : null;
  }

  /** Records that cite `ref` (e.g. `item:<id>`) as evidence. */
  dependents(ref: string): { item: Item; path: string }[] {
    const rows = this.db.prepare(`SELECT i.id, i.path, i.updated, i.data FROM evidence e
      JOIN items i ON i.id = e.item_id WHERE e.ref = ?`).all(ref) as unknown as Row[];
    return rows.map((r) => ({ item: rowToItem(r), path: r.path }));
  }

  /** Drop all derived index tables so sync / syncSources rebuild cleanly. */
  reset(): void {
    this.exclusive(() => {
      this.db.exec(`
        DELETE FROM items; DELETE FROM items_fts; DELETE FROM evidence;
        DELETE FROM source_turns_fts; DELETE FROM source_turns; DELETE FROM source_files;
      `);
    });
  }

  private removeSourcePath(rel: string): void {
    this.db.prepare('DELETE FROM source_turns_fts WHERE rowid IN (SELECT id FROM source_turns WHERE path = ?)').run(rel);
    this.db.prepare('DELETE FROM source_turns WHERE path = ?').run(rel);
    this.db.prepare('DELETE FROM source_files WHERE path = ?').run(rel);
  }

  private upsertSource(s: Source, rel: string, mtime: number, size: number): void {
    this.removeSourcePath(rel);
    this.db.prepare('INSERT INTO source_files (path, client, sid, title, space, visibility, mtime, size) VALUES (?,?,?,?,?,?,?,?)')
      .run(rel, s.client, s.id, s.title ?? null, s.space, s.visibility, mtime, size);
    const insTurn = this.db.prepare('INSERT INTO source_turns (path, turn_idx, role, at, text) VALUES (?,?,?,?,?)');
    const insFts = this.db.prepare('INSERT INTO source_turns_fts (rowid, text) VALUES (?,?)');
    for (let i = 0; i < s.turns.length; i += 1) {
      const t = s.turns[i]!;
      const { lastInsertRowid } = insTurn.run(rel, i, t.role, t.at ?? null, t.text);
      insFts.run(lastInsertRowid, t.text);
    }
  }

  private planSources(): {
    upserts: { source: Source; rel: string; mtime: number; size: number; isNew: boolean }[];
    removals: string[];
  } {
    const known = new Map<string, { mtime: number; size: number }>();
    for (const r of this.db.prepare('SELECT path, mtime, size FROM source_files').all() as { path: string; mtime: number; size: number }[]) {
      known.set(r.path, { mtime: r.mtime, size: r.size });
    }
    const seen = new Set<string>();
    const upserts: { source: Source; rel: string; mtime: number; size: number; isNew: boolean }[] = [];
    const removals: string[] = [];
    for (const abs of this.walk(join(this.root, 'sources'))) {
      const rel = relative(this.root, abs).split(sep).join('/');
      let mtime: number;
      let size: number;
      try {
        const st = statSync(abs);
        mtime = st.mtimeMs;
        size = st.size;
      } catch { continue; }
      seen.add(rel);
      const k = known.get(rel);
      if (k && k.mtime === mtime && k.size === size) continue;
      let parsed: Source | null;
      try { parsed = parseSource(readFileSync(abs, 'utf8'), rel); } catch { continue; }
      if (!parsed) { if (known.has(rel)) removals.push(rel); continue; }
      upserts.push({ source: parsed, rel, mtime, size, isNew: !k });
    }
    for (const path of known.keys()) if (!seen.has(path)) removals.push(path);
    return { upserts, removals };
  }

  /** Lazily sync changed/removed `sources/**.md` files into SQLite FTS5. */
  syncSources(): { added: number; updated: number; removed: number } {
    const plan = this.planSources();
    if (!plan.upserts.length && !plan.removals.length) return { added: 0, updated: 0, removed: 0 };
    try {
      return this.exclusive(() => {
        const fresh = this.planSources();
        this.db.exec('BEGIN IMMEDIATE');
        try {
          for (const path of fresh.removals) this.removeSourcePath(path);
          for (const u of fresh.upserts) this.upsertSource(u.source, u.rel, u.mtime, u.size);
          this.db.exec('COMMIT');
        } catch (err) {
          this.db.exec('ROLLBACK');
          throw err;
        }
        return {
          added: fresh.upserts.filter((u) => u.isNew).length,
          updated: fresh.upserts.filter((u) => !u.isNew).length,
          removed: fresh.removals.length,
        };
      }, { waitMs: 0 });
    } catch (err) {
      if (err instanceof LockBusyError) return { added: 0, updated: 0, removed: 0 };
      throw err;
    }
  }

  /** Search indexed source turns using FTS5 trigram + short-term fallback. */
  searchSourceTurns(
    query: string,
    opts: { servableOnly?: boolean; spaces?: string[]; client?: string; limit?: number; window?: number } = {},
  ): SourceTurnHit[] {
    const whole = query.toLowerCase().split(/[\s,，。.!！?？;；:：、"'“”‘’()（）]+/).filter((t) => t.length > 0);
    if (!whole.length) return [];
    const pieces: string[] = [];
    for (const t of whole) {
      if (CJK.test(t) && t.length > 2) for (let i = 0; i + 2 <= t.length; i += 1) pieces.push(t.slice(i, i + 2));
    }
    const { fts, short } = buildQuery(query);
    const clauses: string[] = [];
    const params: string[] = [];
    if (opts.servableOnly) {
      const vis = [...SERVABLE];
      clauses.push(`f.visibility IN (${vis.map(() => '?').join(',')})`);
      params.push(...vis);
    }
    if (opts.client) { clauses.push('f.client = ?'); params.push(opts.client); }
    this.pushSpaceClause(opts.spaces, 'f', clauses, params);
    const whereSql = clauses.length ? clauses.join(' AND ') : '1';
    const limit = opts.limit ?? 8;
    const pool = Math.max(80, limit * 16);
    interface TurnRow {
      path: string; client: string; sid: string; title: string | null; space: string;
      visibility: Source['visibility']; turn_idx: number; role: TurnRole; at: string | null; text: string;
    }
    const rows = new Map<string, TurnRow>();
    if (fts) {
      const hits = this.db.prepare(`
        SELECT f.path, f.client, f.sid, f.title, f.space, f.visibility, t.turn_idx, t.role, t.at, t.text
        FROM source_turns_fts
        JOIN source_turns t ON t.id = source_turns_fts.rowid
        JOIN source_files f ON f.path = t.path
        WHERE source_turns_fts MATCH ? AND ${whereSql}
        LIMIT ?`).all(fts, ...params, pool) as unknown as TurnRow[];
      for (const r of hits) rows.set(`${r.path}#${r.turn_idx}`, r);
    }
    for (const term of [...new Set(short)]) {
      const like = `%${term.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
      const hits = this.db.prepare(`
        SELECT f.path, f.client, f.sid, f.title, f.space, f.visibility, t.turn_idx, t.role, t.at, t.text
        FROM source_turns t
        JOIN source_files f ON f.path = t.path
        WHERE lower(t.text) LIKE ? ESCAPE '\\' AND ${whereSql}
        LIMIT ?`).all(like, ...params, pool) as unknown as TurnRow[];
      for (const r of hits) rows.set(`${r.path}#${r.turn_idx}`, r);
    }
    const half = Math.floor((opts.window ?? 400) / 2);
    const out: SourceTurnHit[] = [];
    for (const r of rows.values()) {
      const lower = r.text.toLowerCase();
      const wholeHits = whole.filter((w) => lower.includes(w)).length;
      const pieceHits = pieces.filter((p) => lower.includes(p)).length;
      const score = wholeHits * 2 + (pieces.length ? pieceHits / pieces.length : 0);
      if (wholeHits === 0 && (!pieces.length || pieceHits / pieces.length < 0.6)) continue;
      const firstTerm = [...whole, ...pieces].find((w) => lower.includes(w))!;
      const at = lower.indexOf(firstTerm);
      const start = Math.max(0, at - half);
      const end = Math.min(r.text.length, at + firstTerm.length + half);
      out.push({
        source: `${r.client}:${r.sid}`, client: r.client, id: r.sid,
        title: r.title ?? undefined, space: r.space, visibility: r.visibility,
        turn: r.turn_idx, role: r.role, at: r.at ?? undefined,
        excerpt: `${start > 0 ? '…' : ''}${r.text.slice(start, end)}${end < r.text.length ? '…' : ''}`,
        score,
      });
    }
    return out.sort((a, b) => b.score - a.score || (b.at ?? '').localeCompare(a.at ?? '')).slice(0, limit);
  }

  private pushSpaceClause(spaces: string[] | undefined, alias: string, clauses: string[], params: string[]): void {
    if (!spaces || spaces.includes('*')) return;
    if (!spaces.length) { clauses.push('0'); return; }
    clauses.push(`(${spaces.map((s) => (s.endsWith('/*') ? `${alias}.space LIKE ?` : `${alias}.space = ?`)).join(' OR ')})`);
    params.push(...spaces.map((s) => (s.endsWith('/*') ? `${s.slice(0, -1)}%` : s)));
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
    this.pushSpaceClause(f.spaces, alias, clauses, params);
    inList('facet', f.facets);
    inList('kind', f.kinds);
    inList('status', f.statuses ?? ['active']);
    inList('visibility', f.visibilities);
    return { sql: clauses.length ? clauses.join(' AND ') : '1', params };
  }

  /** Newest-first listing under a filter. */
  list(f: SearchFilter): Hit[] {
    const w = this.where(f);
    const rows = this.db.prepare(`SELECT i.id, i.path, i.updated, i.data FROM items i WHERE ${w.sql} ORDER BY i.updated DESC LIMIT ?`)
      .all(...w.params, f.limit ?? 50) as unknown as Row[];
    return rows.map((r) => ({ item: rowToItem(r), path: r.path, score: 0 }));
  }

  /**
   * @param opts.fallback the near-miss pass for short and CJK terms (LIKE scans). On by
   *   default for interactive recall; write-time duplicate checks turn it off — it is a full
   *   table scan per term and dominated write time at 10k records.
   */
  search(query: string, f: SearchFilter, opts: { fallback?: boolean } = {}): Hit[] {
    const limit = f.limit ?? 10;
    const { fts, short } = buildQuery(query);
    const w = this.where(f);
    const scores = new Map<string, { row: Row; score: number }>();
    if (fts) {
      const rows = this.db.prepare(`
        SELECT i.id, i.path, i.updated, i.data, bm25(items_fts, 3.0, 1.0, 2.0) AS rank FROM items_fts
        JOIN items i ON i.rowid = items_fts.rowid
        WHERE items_fts MATCH ? AND ${w.sql}
        ORDER BY rank LIMIT ?`).all(fts, ...w.params, limit * 4) as unknown as (Row & { rank: number })[];
      for (const r of rows) scores.set(r.id, { row: r, score: -r.rank });
    }
    // Each short-term hit adds 1; a lone bigram match is too weak to count when
    // the query had several, so require at least half of them to match.
    const likeHits = new Map<string, { row: Row; n: number }>();
    for (const term of opts.fallback === false ? [] : [...new Set(short)]) {
      const like = `%${term.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
      const rows = this.db.prepare(`
        SELECT i.id, i.path, i.updated, i.data FROM items i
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
