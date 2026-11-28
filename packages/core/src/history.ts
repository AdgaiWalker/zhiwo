import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Revision history and the activity log (plan step 1, M2; backlog A4 + A9).
 *
 * Both are among the few pieces of state that can NOT be rebuilt from the
 * Markdown files, so neither lives in the disposable index:
 *
 *  - `.zhiwo/history.sqlite` keeps every superseded version of every record,
 *    as the full file text. It is written BEFORE the record file changes, so
 *    a failure leaves the record untouched.
 *  - `.zhiwo/activity.jsonl` is an append-only line per change: who did what,
 *    through which surface. Security-relevant entries are flagged so they can
 *    be listed on their own.
 */

export const contentHash = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 12);

export interface Revision {
  seq: number;
  id: string;
  rev: number;
  hash: string;
  ts: string;
  actor: string;
  via: string;
  /** What replaced this version: `update`, `hand-edit`, `forget-hard`, `undo`, … */
  action: string;
  /** The full record file as it was. */
  text: string;
  /** Vault-relative path it lived at (the space is part of the path). */
  path: string;
}

export class History {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS revisions (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, rev INTEGER NOT NULL, hash TEXT NOT NULL,
        ts TEXT NOT NULL, actor TEXT NOT NULL, via TEXT NOT NULL, action TEXT NOT NULL, text TEXT NOT NULL,
        path TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS revisions_id_idx ON revisions(id, seq);`);
  }

  close(): void { this.db.close(); }

  /** Store a version that is about to be replaced. Skips an exact repeat of the latest stored version. */
  record(r: Omit<Revision, 'seq' | 'hash'>): void {
    const hash = contentHash(r.text);
    const last = this.db.prepare('SELECT hash FROM revisions WHERE id = ? ORDER BY seq DESC LIMIT 1').get(r.id) as { hash: string } | undefined;
    if (last?.hash === hash) return;
    this.db.prepare('INSERT INTO revisions (id, rev, hash, ts, actor, via, action, text, path) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(r.id, r.rev, hash, r.ts, r.actor, r.via, r.action, r.text, r.path);
  }

  /** Oldest first. */
  list(id: string): Revision[] {
    return this.db.prepare('SELECT * FROM revisions WHERE id = ? ORDER BY seq').all(id) as unknown as Revision[];
  }

  count(): number {
    return (this.db.prepare('SELECT count(*) AS n FROM revisions').get() as { n: number }).n;
  }
}

export interface Activity {
  ts: string;
  actor: string;
  via: string;
  action: string;
  ids?: string[];
  detail?: string;
  /** Held writes, refused operations, trust changes. */
  security?: boolean;
}

export const SECURITY_ACTIONS: ReadonlySet<string> = new Set(['held', 'denied', 'trust', 'scan-hold']);

export function appendActivity(path: string, a: Omit<Activity, 'ts'> & { ts?: string }): void {
  const entry: Activity = {
    ts: a.ts ?? new Date().toISOString(),
    actor: a.actor,
    via: a.via,
    action: a.action,
    ...(a.ids?.length ? { ids: a.ids } : {}),
    ...(a.detail ? { detail: a.detail.slice(0, 500) } : {}),
    ...(a.security ?? SECURITY_ACTIONS.has(a.action) ? { security: true } : {}),
  };
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(entry)}\n`);
}

/** Newest first. */
export function readActivity(path: string, filter: { security?: boolean; id?: string; limit?: number; since?: string } = {}): Activity[] {
  let text = '';
  try { text = readFileSync(path, 'utf8'); } catch { return []; }
  const out: Activity[] = [];
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0 && out.length < (filter.limit ?? 100); i -= 1) {
    if (!lines[i]) continue;
    let a: Activity;
    try { a = JSON.parse(lines[i]!); } catch { continue; }
    if (filter.security && !a.security) continue;
    if (filter.id && !a.ids?.includes(filter.id)) continue;
    if (filter.since && a.ts < filter.since) break;
    out.push(a);
  }
  return out;
}
