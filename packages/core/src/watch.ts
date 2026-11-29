import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { exportFiles } from './exports.js';
import { statePath } from './layout.js';

/**
 * Noticing new data exports in a folder (Downloads, a Drive-synced Takeout
 * folder) so they are imported without the user typing a command
 * (docs/internalize.md). Only zip files and folders are looked at, and only
 * their file list: a zip's central directory is read, nothing is unpacked.
 */

export interface FoundExport {
  path: string;
  /** `size:mtime`, to notice a re-downloaded or grown file. */
  stamp: string;
  /** Empty: looked at, not an export (remember it so it is never opened again). */
  kinds: ('conversations' | 'gemini' | 'generic')[];
}

/** A file still being written (a browser download in progress) is left for the next scan. */
const SETTLE_MS = 15_000;

const hasConversationsJson = (dir: string): boolean => {
  if (existsSync(join(dir, 'conversations.json'))) return true;
  try {
    return readdirSync(dir).some((f) => /^conversations(?:-\d+)?\.json$/i.test(f));
  } catch {
    return false;
  }
};

export function findExports(dir: string, opts: { now?: number; seen?: (path: string, stamp: string) => boolean } = {}): FoundExport[] {
  const now = opts.now ?? Date.now();
  const out: FoundExport[] = [];
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.') || /\.(crdownload|part|download)$/i.test(e.name)) continue;
    const p = join(dir, e.name);
    const isZip = e.isFile() && /\.zip$/i.test(e.name);
    if (!isZip && !e.isDirectory()) continue;
    // Folders: only an unpacked export, never a walk through every project in Downloads.
    if (!isZip && !/^takeout/i.test(e.name) && !hasConversationsJson(p) && !existsSync(join(p, 'Takeout'))) continue;
    let st;
    try { st = statSync(p); } catch { continue; }
    if (now - st.mtimeMs < SETTLE_MS) continue;
    const stamp = `${st.size}:${Math.round(st.mtimeMs)}`;
    // Checked BEFORE opening anything: a big unrelated zip is read once, not every minute.
    if (opts.seen?.(p, stamp)) continue;
    let files: { kind: 'conversations' | 'gemini' | 'generic' }[] = [];
    try { files = exportFiles(p); } catch { /* not a zip after all, unreadable folder */ }
    out.push({ path: p, stamp, kinds: [...new Set(files.map((f) => f.kind))] });
  }
  return out;
}

/** Which exports were already imported, by path and stamp. */
export class WatchState {
  private seen: Record<string, string>;
  constructor(private readonly file: string) {
    try { this.seen = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>; } catch { this.seen = {}; }
  }
  static for(root: string): WatchState { return new WatchState(statePath(root, 'watch.json')); }
  isNew(e: Pick<FoundExport, 'path' | 'stamp'>): boolean { return this.seen[e.path] !== e.stamp; }
  mark(e: FoundExport): void {
    this.seen[e.path] = e.stamp;
    writeFileSync(this.file, `${JSON.stringify(this.seen, null, 2)}\n`);
  }
}
