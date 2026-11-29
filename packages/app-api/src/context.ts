import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Vault, defaultHome, statePath } from '@zhiwo/core';
import { AuthStore } from '@zhiwo/server';
import type { AppRuntimeHooks } from './types.js';

export function resolveVaultRoot(hooks: AppRuntimeHooks): string {
  return hooks.vaultRoot?.() ?? defaultHome();
}

export function resolveHomeDir(hooks: AppRuntimeHooks): string {
  return hooks.homeDir?.() ?? homedir();
}

export async function withVault<T>(hooks: AppRuntimeHooks, fn: (vault: Vault) => Promise<T> | T, via = 'app'): Promise<T> {
  const vault = Vault.open(resolveVaultRoot(hooks));
  vault.actor = 'user';
  vault.via = via;
  vault.syncTtlMs = 1000;
  try {
    return await fn(vault);
  } finally {
    vault.close();
  }
}

export function withAuth<T>(root: string, fn: (auth: AuthStore) => T): T {
  const auth = new AuthStore(root);
  try {
    return fn(auth);
  } finally {
    auth.close();
  }
}

export function parseEnvEntries(file: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(file)) return out;
  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
    out.set(k, v);
  }
  return out;
}

/** Update selected keys in `.zhiwo/.env` and mirror them into `process.env`. Empty string removes the key. */
export function updateEnvFile(root: string, updates: Record<string, string | undefined>): void {
  const file = statePath(root, '.env');
  const existingLines = existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/) : [];
  const handled = new Set<string>();
  const out: string[] = [];

  for (const raw of existingLines) {
    const line = raw.trim();
    const eq = !line || line.startsWith('#') ? -1 : line.indexOf('=');
    if (eq > 0) {
      const key = line.slice(0, eq).trim();
      if (Object.hasOwn(updates, key)) {
        handled.add(key);
        const val = updates[key];
        if (val !== undefined && val !== '') {
          out.push(`${key}=${val}`);
          process.env[key] = val;
        } else {
          delete process.env[key];
        }
        continue;
      }
    }
    if (raw || out.length) out.push(raw);
  }

  for (const [key, val] of Object.entries(updates)) {
    if (handled.has(key)) continue;
    if (val !== undefined && val !== '') {
      out.push(`${key}=${val}`);
      process.env[key] = val;
    } else {
      delete process.env[key];
    }
  }

  while (out.length && !out[out.length - 1]!.trim()) out.pop();
  writeFileSync(file, `${out.join('\n')}${out.length ? '\n' : ''}`, { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* Windows / permissive FS */ }
}

/** Read full contents of a root user doc (`me.md` / `now.md` / `glossary.md`), preserving private blocks. */
export function readRawDoc(root: string, name: 'me' | 'now' | 'glossary'): string {
  try { return readFileSync(join(root, `${name}.md`), 'utf8'); } catch { return ''; }
}
