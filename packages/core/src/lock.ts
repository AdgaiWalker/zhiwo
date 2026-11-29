import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, utimesSync, writeSync } from 'node:fs';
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
 * process is gone, or when a live holder exceeds MAX_LIVE_MS (PID reuse guard).
 */
const MAX_LIVE_MS = 10 * 60_000;
const UNREADABLE_STALE_MS = 5_000;
const WAIT_MS = 15_000;

const sleeper = new Int32Array(new SharedArrayBuffer(4));
const sleep = (ms: number): void => { Atomics.wait(sleeper, 0, 0, ms); };

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function stale(path: string, maxLiveMs: number): boolean {
  try {
    const age = Date.now() - statSync(path).mtimeMs;
    const pid = Number.parseInt(readFileSync(path, 'utf8'), 10);
    if (Number.isFinite(pid) && pid > 0) {
      if (!alive(pid)) return true;
      return age > maxLiveMs;
    }
    return age > UNREADABLE_STALE_MS;
  } catch {
    return false; // vanished between the failed open and now: just retry
  }
}

/** Refresh a held lock's mtime during long batches so it stays visibly active. */
export function touchLock(path: string): void {
  try {
    const now = new Date();
    utimesSync(path, now, now);
  } catch { /* ignore */ }
}

function tryCreate(path: string): boolean {
  try {
    const fd = openSync(path, 'wx');
    try { writeSync(fd, String(process.pid)); } finally { closeSync(fd); }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    return false;
  }
}

/**
 * Take a lock without waiting, for long-running single-instance work (the
 * processing pipeline). Staleness is judged ONLY by whether the owner process
 * is alive — a long job legitimately holds this lock for minutes. Returns a
 * release function, or null when another live process holds it.
 */
export function tryLock(path: string): (() => void) | null {
  mkdirSync(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (tryCreate(path)) return () => rmSync(path, { force: true });
    if (!stale(path, Infinity)) return null;
    rmSync(path, { force: true });
  }
  return null;
}

/** The lock is held by another live process and the caller asked not to wait. */
export class LockBusyError extends Error {
  constructor(path: string) {
    super(`Zhiwo vault is busy (${path})`);
    this.name = 'LockBusyError';
  }
}

const held = new Map<string, number>();

function acquireLock(path: string, waitMs?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const deadline = Date.now() + (waitMs ?? WAIT_MS);
  let wait = 2;
  for (;;) {
    if (tryCreate(path)) return;
    if (stale(path, MAX_LIVE_MS)) { rmSync(path, { force: true }); continue; }
    if (waitMs === 0) throw new LockBusyError(path);
    if (Date.now() > deadline) throw new Error(`Zhiwo vault is locked by another process (${path}). If nothing is running, delete that file.`);
    sleep(wait);
    wait = Math.min(wait * 2, 50);
  }
}

/**
 * Run `fn` holding the lock at `path`. Re-entrant within a process.
 * `waitMs: 0` fails fast with LockBusyError instead of waiting.
 */
export function withFileLock<T>(path: string, fn: () => T, opts: { waitMs?: number } = {}): T {
  const depth = held.get(path) ?? 0;
  if (depth > 0) {
    held.set(path, depth + 1);
    try { return fn(); } finally { held.set(path, depth); }
  }
  acquireLock(path, opts.waitMs);
  held.set(path, 1);
  try {
    return fn();
  } finally {
    if (held.delete(path)) rmSync(path, { force: true });
  }
}

/**
 * Briefly release the outermost held lock during long batches so queued foreground
 * writers can step in, then re-acquire it and refresh in-flight state.
 */
export function yieldLock(path: string, beforeRelease: () => void, afterAcquire: () => void): void {
  if (held.get(path) !== 1) return;
  beforeRelease();
  if (held.delete(path)) rmSync(path, { force: true });
  sleep(2);
  acquireLock(path);
  held.set(path, 1);
  afterAcquire();
}
