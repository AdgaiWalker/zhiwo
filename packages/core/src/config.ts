import { existsSync, readFileSync } from 'node:fs';
import { atomicWrite } from './fsutil.js';
import { resolvePermissions, type ClientConfig } from './guard.js';
import type { ClientPolicy } from './types.js';
import { STATE_DIR, statePath } from './layout.js';

/**
 * `.zhiwo/config.json`: who may read and write what (client policies, trust)
 * and the capture switches. This module owns the file — its location, its
 * defaults, how a client's policy is derived from it, and how it is changed.
 * `Vault` exposes it (`vault.policy()`, `vault.setTrust()`, …) and adds the
 * write lock and the activity log — so the functions that CHANGE the file are
 * for vault.ts only and are not part of the package's public surface.
 */

export interface CaptureConfig {
  enabled: boolean;
  /** Project slugs (`owner-repo`) never captured. */
  excludeProjects: string[];
}

const DEFAULT_CAPTURE: CaptureConfig = { enabled: true, excludeProjects: [] };

export interface VaultConfig {
  version: 1;
  /** Per-client read/write policy; clients not listed get `defaultPolicy`. */
  clients: Record<string, ClientConfig>;
  defaultPolicy: ClientConfig;
  /** Session capture switches (plan step 1, M4). */
  capture?: Partial<CaptureConfig>;
}

const DEFAULT_CONFIG: VaultConfig = {
  version: 1,
  clients: {},
  defaultPolicy: { spaces: ['*'], facets: ['*'], write: true },
};

const CONFIG_FILE = 'config.json';

export const configPath = (root: string): string => statePath(root, CONFIG_FILE);

/** Write the default config if there is none. Returns the vault-relative name when it created the file. */
export function initConfig(root: string): string | null {
  if (existsSync(configPath(root))) return null;
  atomicWrite(configPath(root), `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`);
  return `${STATE_DIR}/${CONFIG_FILE}`;
}

/** The config as stored, with defaults filled in. An unreadable file reads as the defaults (`zhiwo doctor` reports it). */
export function readConfig(root: string): VaultConfig {
  try {
    const raw = JSON.parse(readFileSync(configPath(root), 'utf8'));
    // A deep copy: nothing of DEFAULT_CONFIG is handed out by reference, so a caller changing what it got
    // cannot change the defaults. A `clients` that is not an object reads as no clients.
    return structuredClone({
      ...DEFAULT_CONFIG, ...raw, clients: { ...raw.clients }, defaultPolicy: { ...DEFAULT_CONFIG.defaultPolicy, ...raw.defaultPolicy },
    });
  } catch {
    return structuredClone(DEFAULT_CONFIG);
  }
}

/** What a client may do: its own entry over the default policy, then trust → permissions. */
export function policyFor(cfg: VaultConfig, client: string): ClientPolicy {
  const merged: ClientConfig = { ...cfg.defaultPolicy, ...cfg.clients[client] };
  const { trust, can } = resolvePermissions(client, merged);
  return {
    name: client,
    spaces: merged.spaces ?? ['*'],
    facets: merged.facets ?? ['*'],
    write: can.propose || can.write,
    trust,
    can,
  };
}

/** `ZHIWO_CAPTURE_OFF=1`: capture is off whatever the config says. Checked by the hook before it opens anything. */
export function captureOffByEnv(): boolean {
  return process.env.ZHIWO_CAPTURE_OFF === '1';
}

/** Capture settings in effect: the stored switches, overridden by `ZHIWO_CAPTURE_OFF=1`. */
export function captureConfigOf(cfg: VaultConfig): CaptureConfig {
  const c = cfg.capture ?? {};
  return {
    enabled: !captureOffByEnv() && c.enabled !== false,
    excludeProjects: Array.isArray(c.excludeProjects) ? c.excludeProjects.map(String) : [...DEFAULT_CAPTURE.excludeProjects],
  };
}

/** The capture settings of the vault at `root`, for a caller that has no `Vault` open (a plugin in another process). */
export function captureConfigAt(root: string): CaptureConfig {
  return captureConfigOf(readConfig(root));
}

/**
 * Change the stored config: `change` edits the raw JSON in place (keys this
 * version does not know are kept). The caller holds the vault write lock.
 */
export function updateConfig(root: string, change: (raw: Record<string, any>) => void): void {
  const file = configPath(root);
  const raw = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : structuredClone(DEFAULT_CONFIG);
  change(raw);
  atomicWrite(file, `${JSON.stringify(raw, null, 2)}\n`);
}

/** Capture on or off, globally or for one project slug. */
export function setCaptureIn(raw: Record<string, any>, on: boolean, project?: string): void {
  const cur: Partial<CaptureConfig> = raw.capture ?? {};
  const exclude = new Set(cur.excludeProjects ?? []);
  if (project) { if (on) exclude.delete(project); else exclude.add(project); }
  raw.capture = { enabled: project ? cur.enabled !== false : on, excludeProjects: [...exclude] };
}

/** A client's trust level, keeping the rest of its entry. */
export function setTrustIn(raw: Record<string, any>, client: string, trust: 'trusted' | 'untrusted'): void {
  raw.clients = { ...(raw.clients ?? {}), [client]: { ...(raw.clients?.[client] ?? {}), trust } };
}
