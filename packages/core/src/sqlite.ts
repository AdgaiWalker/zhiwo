import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type { DatabaseSync };

/**
 * Open one of Zhiwo's SQLite files the way all of them must be opened. Several
 * processes use a vault at once — hooks, the background worker, the CLI, a
 * server — so every database is in WAL mode (readers do not block the writer)
 * and waits for a busy writer instead of failing at once.
 */
export function openDatabase(path: string, opts: { busyTimeoutMs?: number; allowExtension?: boolean } = {}): DatabaseSync {
  mkdirSync(dirname(path), { recursive: true });
  const db = opts.allowExtension ? new DatabaseSync(path, { allowExtension: true }) : new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout = ${opts.busyTimeoutMs ?? 5000}; PRAGMA journal_mode = WAL;`);
  return db;
}
