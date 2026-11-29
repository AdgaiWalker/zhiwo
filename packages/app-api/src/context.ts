import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Vault, defaultHome, parseEnvEntries, updateEnvFile } from '@zhiwo/core';
import { AuthStore } from '@zhiwo/server';
import type { AppRuntimeHooks } from './types.js';

export { parseEnvEntries, updateEnvFile };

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

/** Read full contents of a root user doc (`me.md` / `now.md` / `glossary.md`), preserving private blocks. */
export function readRawDoc(root: string, name: 'me' | 'now' | 'glossary'): string {
  try { return readFileSync(join(root, `${name}.md`), 'utf8'); } catch { return ''; }
}
