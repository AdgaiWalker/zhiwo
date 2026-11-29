import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { defaultHome } from '@zhiwo/core';

export interface DesktopPrefs {
  vaultRoot: string;
  closeToTray: boolean;
  launchAtLogin: boolean;
  httpPort: number;
  tunnelMode: 'off' | 'tailscale' | 'cloudflare-token' | 'cloudflare-quick';
  cloudflareToken: string;
  cloudflarePublicUrl: string;
  syncUrl: string;
  syncToken: string;
  syncIncludeSources: boolean;
  watchEnabled: boolean;
  watchDir: string;
  proxyUpstream: string;
  proxyClient: string;
  proxyInject: boolean;
}

function defaultPrefs(): DesktopPrefs {
  return {
    vaultRoot: defaultHome(),
    closeToTray: true,
    launchAtLogin: false,
    httpPort: 8787,
    tunnelMode: 'off',
    cloudflareToken: '',
    cloudflarePublicUrl: '',
    syncUrl: '',
    syncToken: '',
    syncIncludeSources: false,
    watchEnabled: false,
    watchDir: '',
    proxyUpstream: 'https://api.openai.com/v1',
    proxyClient: 'proxy-app',
    proxyInject: false,
  };
}

export class PrefsStore {
  private prefs: DesktopPrefs;

  constructor(private readonly file: string) {
    this.prefs = this.load();
  }

  private load(): DesktopPrefs {
    const base = defaultPrefs();
    if (!existsSync(this.file)) return base;
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<DesktopPrefs>;
      return { ...base, ...parsed };
    } catch {
      return base;
    }
  }

  get(): DesktopPrefs {
    return { ...this.prefs };
  }

  save(patch: Partial<DesktopPrefs>): DesktopPrefs {
    this.prefs = { ...this.prefs, ...patch };
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, `${JSON.stringify(this.prefs, null, 2)}\n`, { mode: 0o600 });
    return this.get();
  }

  static pathIn(userDataDir: string): string {
    return join(userDataDir, 'zhiwo-desktop.json');
  }
}
