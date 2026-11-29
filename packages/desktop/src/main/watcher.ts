import { existsSync, watch, type FSWatcher } from 'node:fs';
import { statePath } from '@zhiwo/core';

/**
 * Watch `.zhiwo/` and `spaces/` cleanly with debouncing so external hooks / CLI /
 * MCP writes update the desktop Heartbeat Capsule and active view within milliseconds.
 */
export class VaultWatcher {
  private watchers: FSWatcher[] = [];
  private timer: NodeJS.Timeout | null = null;

  start(vaultRoot: string, onChange: () => void): void {
    this.stop();
    const trigger = () => {
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.timer = null;
        onChange();
      }, 180);
    };

    const dir = statePath(vaultRoot);
    if (existsSync(dir)) {
      try {
        this.watchers.push(watch(dir, { persistent: false }, (_ev, filename) => {
          const name = String(filename ?? '');
          if (name.endsWith('.lock') || name.endsWith('-wal') || name.endsWith('-shm')) return;
          trigger();
        }));
      } catch { /* ignore unsupported fs.watch platforms */ }
    }
    const queueDir = statePath(vaultRoot, 'queue');
    if (existsSync(queueDir)) {
      try {
        this.watchers.push(watch(queueDir, { persistent: false }, trigger));
      } catch { /* ignore */ }
    }
  }

  stop(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    for (const w of this.watchers) {
      try { w.close(); } catch { /* ignore */ }
    }
    this.watchers = [];
  }
}

/**
 * Watch an export download directory (default `~/Downloads`) with longer debouncing
 * so partial `.zip` / `.crdownload` downloads finish before `findExports` checks them.
 */
export class ExportDirWatcher {
  private dirWatcher: FSWatcher | null = null;
  private timer: NodeJS.Timeout | null = null;

  start(dir: string, onChange: () => void): void {
    this.stop();
    if (!dir || !existsSync(dir)) return;
    try {
      this.dirWatcher = watch(dir, { persistent: false }, (_ev, filename) => {
        const name = String(filename ?? '').toLowerCase();
        if (/\.(?:crdownload|part|download|tmp)$/.test(name)) return;
        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(() => {
          this.timer = null;
          onChange();
        }, 1500);
      });
    } catch { /* ignore unsupported fs.watch platforms */ }
  }

  stop(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (this.dirWatcher) {
      try { this.dirWatcher.close(); } catch { /* ignore */ }
      this.dirWatcher = null;
    }
  }
}
