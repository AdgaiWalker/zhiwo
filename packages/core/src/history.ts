import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readSync } from 'node:fs';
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
    this.db.exec(`PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;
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

/**
 * Read a JSONL file newest-line-first in bounded chunks, stopping as soon as
 * `visit` returns `false`. Malformed lines are skipped.
 */
export function readJsonlTail<T>(path: string, visit: (entry: T) => boolean): void {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    if (size === 0) return;
    const CHUNK = 65_536;
    let end = size;
    let carry: Buffer = Buffer.alloc(0);
    while (end > 0) {
      const start = Math.max(0, end - CHUNK);
      const len = end - start;
      const chunk = Buffer.allocUnsafe(len);
      let off = 0;
      while (off < len) {
        const n = readSync(fd, chunk, off, len - off, start + off);
        if (n <= 0) break;
        off += n;
      }
      const slice = off === len ? chunk : chunk.subarray(0, off);
      const buf = carry.length ? Buffer.concat([slice, carry]) : slice;
      let complete: Buffer;
      if (start > 0) {
        const nl = buf.indexOf(0x0a);
        if (nl === -1) {
          carry = buf;
          end = start;
          continue;
        }
        carry = buf.subarray(0, nl);
        complete = buf.subarray(nl + 1);
      } else {
        complete = buf;
        carry = Buffer.alloc(0);
      }
      const lines = complete.toString('utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i]!.trim();
        if (!line) continue;
        let parsed: T;
        try { parsed = JSON.parse(line) as T; } catch { continue; }
        if (!visit(parsed)) return;
      }
      end = start;
    }
  } catch {
    /* file absent or unreadable */
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Newest first. */
export function readActivity(path: string, filter: { security?: boolean; id?: string; limit?: number; since?: string } = {}): Activity[] {
  const limit = filter.limit ?? 100;
  if (limit <= 0) return [];
  const out: Activity[] = [];
  readJsonlTail<Activity>(path, (a) => {
    if (filter.since && a.ts < filter.since) return false;
    if (filter.security && !a.security) return true;
    if (filter.id && !a.ids?.includes(filter.id)) return true;
    out.push(a);
    return out.length < limit;
  });
  return out;
}
