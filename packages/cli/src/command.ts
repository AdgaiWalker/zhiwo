import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Vault } from '@zhiwo/core';

/** Every flag any command accepts. One table: a flag means the same thing everywhere. */
export const FLAGS = {
  home: { type: 'string' },
  client: { type: 'string' },
  cwd: { type: 'string' },
  facet: { type: 'string' },
  space: { type: 'string' },
  tag: { type: 'string', multiple: true },
  title: { type: 'string' },
  supersedes: { type: 'string' },
  basis: { type: 'string' },
  kind: { type: 'string' },
  context: { type: 'string' },
  pack: { type: 'boolean' },
  task: { type: 'string' },
  from: { type: 'string' },
  days: { type: 'string' },
  since: { type: 'string' },
  project: { type: 'string' },
  extract: { type: 'boolean' },
  'local-only': { type: 'boolean' },
  status: { type: 'boolean' },
  retry: { type: 'boolean' },
  rerun: { type: 'boolean' },
  quiet: { type: 'boolean' },
  source: { type: 'string' },
  limit: { type: 'string' },
  'max-tokens': { type: 'string' },
  'as-of': { type: 'string' },
  all: { type: 'boolean' },
  'include-backfill': { type: 'boolean' },
  security: { type: 'boolean' },
  id: { type: 'string' },
  to: { type: 'string' },
  date: { type: 'string' },
  'applies-to': { type: 'string', multiple: true },
  hard: { type: 'boolean' },
  hold: { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  port: { type: 'string' },
  budget: { type: 'string' },
  'min-score': { type: 'string' },
  'consolidate-only': { type: 'boolean' },
  once: { type: 'boolean' },
  interval: { type: 'string' },
  internalize: { type: 'boolean' },
  force: { type: 'boolean' },
  fix: { type: 'boolean' },
  write: { type: 'boolean' },
  accept: { type: 'string' },
  alias: { type: 'string', multiple: true },
  sync: { type: 'boolean' },
  upstream: { type: 'string' },
  format: { type: 'string' },
  me: { type: 'string' },
  inject: { type: 'boolean' },
  host: { type: 'string' },
  'public-url': { type: 'string' },
  out: { type: 'string' },
  url: { type: 'string' },
  remote: { type: 'boolean' },
  propose: { type: 'boolean' },
  apply: { type: 'boolean' },
  'resolve-conflicts': { type: 'boolean' },
  interactive: { type: 'boolean', short: 'i' },
  'non-interactive': { type: 'boolean' },
  pull: { type: 'boolean' },
  push: { type: 'boolean' },
  'include-sources': { type: 'boolean' },
  token: { type: 'string' },
  'no-open': { type: 'boolean' },
  'app-id': { type: 'string' },
  'app-secret': { type: 'string' },
  'user-token': { type: 'string' },
  wiki: { type: 'string', multiple: true },
  folder: { type: 'string', multiple: true },
  doc: { type: 'string', multiple: true },
  team: { type: 'boolean' },
  proficiency: { type: 'string' },
  'all-contexts': { type: 'boolean' },
  until: { type: 'string' },
  query: { type: 'string' },
  wrong: { type: 'boolean' },
  reason: { type: 'string' },
  clear: { type: 'boolean' },
  'last-batch': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

export type Flags = ReturnType<typeof parseArgs<{ options: typeof FLAGS }>>['values'];

/** Flags as a helper function takes them: any subset. */
export type Opts = Partial<Flags>;

/** Where a helper writes its lines (stdout in the CLI, an array in a test). */
export type Out = (line?: string) => void;

/** What a command is given. Commands are registered in `commands/*.ts`. */
export interface Ctx {
  /** Parsed flags. */
  o: Flags;
  /** Positional arguments after the command name. */
  rest: string[];
  /** Vault directory (`--home`, else the default). */
  home: string;
  /** Acting client (`--client`, default `cli`). */
  client: string;
}

export type Command = (ctx: Ctx) => void | Promise<void>;

/**
 * Every command is one short-lived process: sync the index once when it opens,
 * then let reads within the command reuse it instead of re-walking the vault.
 */
export function openVault(home: string): Vault {
  const v = Vault.open(home);
  v.syncTtlMs = 2000;
  return v;
}

export function fail(msg: string): never {
  console.error(`zhiwo: ${msg}`);
  process.exit(1);
}

export function readStdin(): string {
  if (process.stdin.isTTY) return '';
  try { return readFileSync(0, 'utf8'); } catch { return ''; }
}

/** Standard output, one line at a time — what the `*Command` functions write through. */
export const print: Out = (line = ''): void => { console.log(line); };

/**
 * How to start this CLI again (hooks, the background worker, generated tool
 * configs): Node and `bin.js`, which sits next to this module. Where a stable
 * launcher path points at the same file (Homebrew, /usr/local), that path is
 * returned instead of the versioned one, so a generated config survives an upgrade.
 */
export function selfLaunch(): { node: string; bin: string } {
  let node = process.execPath;
  try {
    const real = realpathSync(node);
    for (const candidate of ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node']) {
      if (existsSync(candidate) && realpathSync(candidate) === real) { node = candidate; break; }
    }
  } catch { /* keep process.execPath */ }
  let bin = fileURLToPath(new URL('./bin.js', import.meta.url));
  try {
    const real = realpathSync(bin);
    bin = real;
    for (const candidate of ['/opt/homebrew/bin/zhiwo', '/usr/local/bin/zhiwo']) {
      if (existsSync(candidate) && realpathSync(candidate) === real) { bin = candidate; break; }
    }
  } catch { /* keep bin */ }
  return { node, bin };
}

/**
 * How a long-running command (`serve`, `proxy`) starts the background worker:
 * this Node and the real file of `bin.js`. If that file cannot be resolved
 * (a single-file bundle has no `bin.js` beside it) the path is used as it is —
 * the command must still start; only spawning the worker would fail later.
 */
export function workerLaunch(): { node: string; bin: string } {
  const { bin } = selfLaunch();
  try { return { node: process.execPath, bin: realpathSync(bin) }; } catch { return { node: process.execPath, bin }; }
}
