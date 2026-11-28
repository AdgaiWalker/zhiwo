import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * A vault-wide write lock (backlog F2).
 *
 * Several processes write to one vault at once — each AI tool starts its own
 * MCP server, and hooks fire while they run. Every mutation of a record is
 * read → change → write, so without a lock two writers lose each other's
 * changes (two evidence entries added at the same moment: one survives).
 *
 * A lock FILE created with O_EXCL, because it works across processes on every
 * platform with no native dependency. Mutations are short (a few file writes),
 * so waiting is a synchronous sleep rather than an async queue; that keeps
 * `Vault`'s API synchronous.
 *
 * A crashed holder must not wedge the vault: a lock is taken over when its
 * process is gone, or when it is older than STALE_MS whatever its owner.
 */
const STALE_MS = 30_000;
const WAIT_MS = 15_000;

const sleeper = new Int32Array(new SharedArrayBuffer(4));
const sleep = (ms: number): void => { Atomics.wait(sleeper, 0, 0, ms); };

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function stale(path: string): boolean {
  try {
    const age = Date.now() - statSync(path).mtimeMs;
    if (age > STALE_MS) return true;
    const pid = Number.parseInt(readFileSync(path, 'utf8'), 10);
    return Number.isFinite(pid) && pid > 0 && !alive(pid);
  } catch {
    return false; // vanished between the failed open and now: just retry
  }
}

const held = new Map<string, number>();

/** Run `fn` holding the lock at `path`. Re-entrant within a process. */
export function withFileLock<T>(path: string, fn: () => T): T {
  const depth = held.get(path) ?? 0;
  if (depth > 0) {
    held.set(path, depth + 1);
    try { return fn(); } finally { held.set(path, depth); }
  }
  mkdirSync(dirname(path), { recursive: true });
  const deadline = Date.now() + WAIT_MS;
  let wait = 2;
  for (;;) {
    try {
      const fd = openSync(path, 'wx');
      try { writeSync(fd, String(process.pid)); } finally { closeSync(fd); }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      if (stale(path)) { rmSync(path, { force: true }); continue; }
      if (Date.now() > deadline) throw new Error(`Zhiwo vault is locked by another process (${path}). If nothing is running, delete that file.`);
      sleep(wait);
      wait = Math.min(wait * 2, 50);
    }
  }
  held.set(path, 1);
  try {
    return fn();
  } finally {
    held.delete(path);
    rmSync(path, { force: true });
  }
}
