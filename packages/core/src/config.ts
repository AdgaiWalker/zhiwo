import { existsSync, readFileSync } from 'node:fs';
import { atomicWrite } from './fsutil.js';
import { hasExplicitDelete, resolvePermissions, type ClientConfig } from './guard.js';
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

export const MAX_PINS_PER_SCOPE = 5;

export interface ContextPackConfig {
  enabled?: boolean;
  pins?: Record<string, string[]>;
  clients?: Record<string, { context?: string; budgetTokens?: number }>;
}

export interface VaultConfig {
  version: 1;
  /** Per-client read/write policy; clients not listed get `defaultPolicy`. */
  clients: Record<string, ClientConfig>;
  defaultPolicy: ClientConfig;
  /** Session capture switches (plan step 1, M4). */
  capture?: Partial<CaptureConfig>;
  /** L5 context pack settings (plan step 1, M8 / C5). */
  contextPacks?: ContextPackConfig;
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

function parseConfigFile(file: string): Record<string, any> {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid .zhiwo/config.json (${(err as Error).message}): fix the file before continuing (run zhiwo doctor).`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid .zhiwo/config.json (expected a JSON object): fix the file before continuing (run zhiwo doctor).');
  }
  return raw as Record<string, any>;
}

/** The config as stored, with defaults filled in. Throws if `.zhiwo/config.json` exists but is invalid JSON. */
export function readConfig(root: string): VaultConfig {
  const file = configPath(root);
  if (!existsSync(file)) return structuredClone(DEFAULT_CONFIG);
  const raw = parseConfigFile(file);
  const rawClients = raw.clients && typeof raw.clients === 'object' && !Array.isArray(raw.clients) ? raw.clients : {};
  const rawDefault = raw.defaultPolicy && typeof raw.defaultPolicy === 'object' && !Array.isArray(raw.defaultPolicy) ? raw.defaultPolicy : {};
  // A deep copy: nothing of DEFAULT_CONFIG is handed out by reference, so a caller changing what it got
  // cannot change the defaults. A `clients` that is not an object reads as no clients.
  return structuredClone({
    ...DEFAULT_CONFIG, ...raw, clients: { ...rawClients }, defaultPolicy: { ...DEFAULT_CONFIG.defaultPolicy, ...rawDefault },
  });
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
    ...(hasExplicitDelete(client, merged) ? { explicitDelete: true } : {}),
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
  const raw = existsSync(file) ? parseConfigFile(file) : structuredClone(DEFAULT_CONFIG);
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

/** Pin a record id under a context scope (`*` or context path), up to `MAX_PINS_PER_SCOPE`. */
export function setPinIn(raw: Record<string, any>, id: string, scope: string): string[] {
  const packs: Record<string, any> = raw.contextPacks && typeof raw.contextPacks === 'object' && !Array.isArray(raw.contextPacks)
    ? { ...raw.contextPacks } : {};
  const pins: Record<string, string[]> = packs.pins && typeof packs.pins === 'object' && !Array.isArray(packs.pins)
    ? { ...packs.pins } : {};
  const existing = Array.isArray(pins[scope]) ? pins[scope].map(String).filter(Boolean) : [];
  const unique = existing.filter((x, i) => existing.indexOf(x) === i);
  if (!unique.includes(id)) {
    if (unique.length >= MAX_PINS_PER_SCOPE) {
      throw new Error(`场合 ${scope} 最多置顶 ${MAX_PINS_PER_SCOPE} 条记录（先用 zhiwo pin rm <id> 取消一条）`);
    }
    unique.push(id);
  }
  pins[scope] = unique;
  packs.pins = pins;
  raw.contextPacks = packs;
  return unique;
}

/** Remove a record id from one scope, or from all scopes when `scope` is omitted. */
export function removePinIn(raw: Record<string, any>, id: string, scope?: string): boolean {
  const packs = raw.contextPacks;
  if (!packs || typeof packs !== 'object' || Array.isArray(packs)) return false;
  const pins = packs.pins;
  if (!pins || typeof pins !== 'object' || Array.isArray(pins)) return false;
  const targets = scope !== undefined ? (Object.hasOwn(pins, scope) ? [scope] : []) : Object.keys(pins);
  let changed = false;
  const nextPins: Record<string, string[]> = { ...pins };
  for (const s of targets) {
    const arr = Array.isArray(nextPins[s]) ? nextPins[s].map(String) : [];
    const filtered = arr.filter((x) => x !== id);
    if (filtered.length !== arr.length) {
      changed = true;
      if (filtered.length) nextPins[s] = filtered;
      else delete nextPins[s];
    }
  }
  if (!changed) return false;
  raw.contextPacks = { ...packs, pins: nextPins };
  return true;
}

/** Enable or disable default L5 context pack compilation. */
export function setContextPacksEnabledIn(raw: Record<string, any>, enabled: boolean): void {
  const packs = raw.contextPacks && typeof raw.contextPacks === 'object' && !Array.isArray(raw.contextPacks)
    ? { ...raw.contextPacks } : {};
  packs.enabled = enabled;
  raw.contextPacks = packs;
}
