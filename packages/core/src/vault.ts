import { randomBytes } from 'node:crypto';
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { VaultIndex, type Hit, type SearchFilter } from './index-db.js';
import { serializeItem } from './markdown.js';
import { ME_TEMPLATE, NOW_TEMPLATE, VAULT_README } from './templates.js';
import {
  isFacet, isValidSpace, isVisibility, type ClientPolicy, type Facet, type Item, type Visibility,
} from './types.js';

export function defaultHome(): string {
  const env = process.env.ZHIWO_HOME;
  if (env) return resolve(env.replace(/^~(?=$|\/)/, homedir()));
  return join(homedir(), 'zhiwo');
}

export interface VaultConfig {
  version: 1;
  /** Per-client read/write policy; clients not listed get `defaultPolicy`. */
  clients: Record<string, Omit<ClientPolicy, 'name'>>;
  defaultPolicy: Omit<ClientPolicy, 'name'>;
}

const DEFAULT_CONFIG: VaultConfig = {
  version: 1,
  clients: {},
  defaultPolicy: { spaces: ['*'], facets: ['*'], write: true },
};

export interface RememberInput {
  body: string;
  title?: string;
  facet: Facet;
  space: string;
  visibility?: Visibility;
  tags?: string[];
  confidence?: number;
  validFrom?: string;
  /** Id of an item this one replaces; the old one is end-dated, not deleted. */
  supersedes?: string;
  source: string;
}

export interface Receipt {
  ts: string;
  client: string;
  tool: string;
  query?: string;
  ids: string[];
}

/**
 * Prepare a hand-written doc for serving: drop HTML comments, private blocks,
 * unfilled template bullets (`- 称呼：`, `-`) and headings left with no content.
 */
export function stripPrivate(text: string): string {
  const lines = text
    .replace(/<!--\s*private\s*-->[\s\S]*?<!--\s*\/private\s*-->/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n')
    .filter((l) => !/^\s*[-*]\s*([^：:\n]{1,20}[：:])?\s*$/.test(l));
  const level = (l: string) => /^(#{1,6})\s/.exec(l)?.[1]!.length ?? 0;
  // Repeat so a parent heading whose children were all empty also goes.
  let current = lines;
  for (let pass = 0; pass < 6; pass += 1) {
    const kept: string[] = [];
    for (let i = 0; i < current.length; i += 1) {
      const h = level(current[i]!);
      if (h) {
        let j = i + 1;
        while (j < current.length && !current[j]!.trim()) j += 1;
        const next = j < current.length ? level(current[j]!) : 0;
        if (j >= current.length || (next && next <= h)) continue;
      }
      kept.push(current[i]!);
    }
    if (kept.length === current.length) break;
    current = kept;
  }
  return current.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function newId(now: Date): string {
  const d = now.toISOString().slice(0, 10).replace(/-/g, '');
  return `${d}-${randomBytes(4).toString('hex')}`;
}

function atomicWrite(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, 'utf8');
  renameSync(tmp, path);
}

export class Vault {
  readonly index: VaultIndex;

  private constructor(readonly root: string) {
    this.index = new VaultIndex(root, join(root, '.zhiwo', 'index.sqlite'));
    this.index.sync();
  }

  static exists(root: string): boolean {
    return existsSync(join(root, '.zhiwo', 'config.json'));
  }

  /** Create the vault layout. Never overwrites existing files. */
  static init(root: string): { created: string[] } {
    const created: string[] = [];
    const put = (rel: string, text: string) => {
      const p = join(root, rel);
      if (existsSync(p)) return;
      atomicWrite(p, text);
      created.push(rel);
    };
    for (const dir of ['spaces/personal', 'spaces/work', 'spaces/projects', '.zhiwo']) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    put('me.md', ME_TEMPLATE);
    put('now.md', NOW_TEMPLATE);
    put('README.md', VAULT_README);
    put('.gitignore', '.zhiwo/index.sqlite*\n.zhiwo/*.tmp\n');
    put('.zhiwo/config.json', `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`);
    return { created };
  }

  static open(root = defaultHome()): Vault {
    if (!Vault.exists(root)) {
      throw new Error(`No Zhiwo vault at ${root}. Run \`zhiwo init\` first (or set ZHIWO_HOME).`);
    }
    return new Vault(root);
  }

  close(): void { this.index.close(); }

  config(): VaultConfig {
    try {
      const raw = JSON.parse(readFileSync(join(this.root, '.zhiwo', 'config.json'), 'utf8'));
      return { ...DEFAULT_CONFIG, ...raw, defaultPolicy: { ...DEFAULT_CONFIG.defaultPolicy, ...raw.defaultPolicy } };
    } catch {
      return DEFAULT_CONFIG;
    }
  }

  policy(client: string): ClientPolicy {
    const cfg = this.config();
    return { name: client, ...cfg.defaultPolicy, ...cfg.clients[client] };
  }

  /** me.md / now.md with comments and private blocks removed. */
  readDoc(name: 'me' | 'now'): string {
    try {
      return stripPrivate(readFileSync(join(this.root, `${name}.md`), 'utf8'));
    } catch {
      return '';
    }
  }

  private pathFor(item: Item): string {
    return join(this.root, 'spaces', item.space, item.facet, `${item.id}.md`);
  }

  private write(item: Item, path: string): void {
    atomicWrite(path, serializeItem(item));
    this.index.upsert(item, path.slice(this.root.length + 1).replace(/\\/g, '/'), statSync(path).mtimeMs);
  }

  get(id: string): { item: Item; path: string } | null {
    this.index.sync();
    return this.index.get(id);
  }

  remember(input: RememberInput, now = new Date()): { item: Item; similar: Hit[]; superseded?: Item } {
    const body = input.body.trim();
    if (!body) throw new Error('body is required');
    if (!isFacet(input.facet)) throw new Error(`unknown facet: ${String(input.facet)}`);
    if (!isValidSpace(input.space)) throw new Error(`invalid space: ${input.space}`);
    if (input.visibility && !isVisibility(input.visibility)) throw new Error(`invalid visibility: ${input.visibility}`);
    this.index.sync();
    const ts = now.toISOString();
    const item: Item = {
      id: newId(now),
      title: (input.title?.trim() || body.split('\n')[0]!).slice(0, 120),
      body,
      facet: input.facet,
      space: input.space,
      visibility: input.visibility ?? 'agents',
      status: 'active',
      tags: (input.tags ?? []).map((t) => t.trim()).filter(Boolean),
      source: input.source,
      confidence: input.confidence,
      created: ts,
      updated: ts,
      validFrom: input.validFrom,
    };

    let superseded: Item | undefined;
    if (input.supersedes) {
      const old = this.index.get(input.supersedes);
      if (!old) throw new Error(`supersedes: no item ${input.supersedes}`);
      if (old.item.status !== 'active') throw new Error(`supersedes: item ${input.supersedes} is ${old.item.status}`);
      item.supersedes = old.item.id;
      superseded = { ...old.item, status: 'superseded', supersededBy: item.id, validTo: ts, updated: ts };
    }

    // Similar active items so the caller can spot duplicates / contradictions.
    const similar = this.index.search(`${item.title} ${body.slice(0, 200)}`, {
      spaces: [item.space], limit: 3,
    }).filter((h) => h.item.id !== input.supersedes);

    this.write(item, this.pathFor(item));
    if (superseded) this.write(superseded, join(this.root, this.index.get(superseded.id)!.path));
    return { item, similar, superseded };
  }

  /** Soft-forget keeps the file (status: forgotten); hard deletes it. */
  forget(id: string, opts: { hard?: boolean } = {}, now = new Date()): Item {
    const found = this.get(id);
    if (!found) throw new Error(`no item ${id}`);
    const abs = join(this.root, found.path);
    if (opts.hard) {
      rmSync(abs, { force: true });
      this.index.sync();
      return found.item;
    }
    const item: Item = { ...found.item, status: 'forgotten', updated: now.toISOString() };
    this.write(item, abs);
    return item;
  }

  search(query: string, filter: SearchFilter): Hit[] {
    this.index.sync();
    return this.index.search(query, filter);
  }

  list(filter: SearchFilter, orderBy?: string): Hit[] {
    this.index.sync();
    return this.index.list(filter, orderBy);
  }

  receipt(r: Omit<Receipt, 'ts'>): void {
    try {
      appendFileSync(join(this.root, '.zhiwo', 'receipts.jsonl'), `${JSON.stringify({ ts: new Date().toISOString(), ...r })}\n`);
    } catch { /* receipts are best-effort */ }
  }
}
