import { randomBytes } from 'node:crypto';
import {
  appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { withFileLock } from './lock.js';
import { resolvePermissions, scanMemoryText, type ClientConfig } from './guard.js';
import { VaultIndex, type Hit, type SearchFilter } from './index-db.js';
import { judgeAgainstNeighbour, type GuardVerdict } from './lib/contradictionGuards.js';
import { defaultStability, independentEvidence, initialStatus, PROMOTE_AT_EVIDENCE } from './lifecycle.js';
import { serializeItem } from './markdown.js';
import { ME_TEMPLATE, NOW_TEMPLATE, VAULT_README } from './templates.js';
import {
  isBasis, isFacet, isKind, isStability, isValidContext, isValidSpace, isVisibility,
  type Basis, type ClientPolicy, type Evidence, type Facet, type Item, type Kind, type Stability,
  type Visibility,
} from './types.js';

export function defaultHome(): string {
  const env = process.env.ZHIWO_HOME;
  if (env) return resolve(env.replace(/^~(?=$|\/)/, homedir()));
  return join(homedir(), 'zhiwo');
}

export interface VaultConfig {
  version: 1;
  /** Per-client read/write policy; clients not listed get `defaultPolicy`. */
  clients: Record<string, ClientConfig>;
  defaultPolicy: ClientConfig;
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
  /** Layer: `fact` (default), `episode` (something that happened) or `trait` (a pattern). */
  kind?: Kind;
  /** How we know it; default `stated`. Observations and inferences start as hypotheses. */
  basis?: Basis;
  stability?: Stability;
  visibility?: Visibility;
  tags?: string[];
  appliesTo?: string[];
  evidence?: Evidence[];
  confidence?: number;
  eventDate?: string;
  validFrom?: string;
  /** Id of an item this one replaces; the old one is end-dated, not deleted. */
  supersedes?: string;
  /**
   * Hold the record for the user regardless of basis (e.g. `untrusted-client:<name>`).
   * A held record is a hypothesis that only the user's confirmation can release.
   */
  heldFor?: string;
  /**
   * Scan the text for injection-shaped content and hold on a hit. Default true;
   * pass false only for text the user typed themselves.
   */
  scan?: boolean;
  /** Ids this record is known to disagree with (e.g. an LLM `updates` tag that failed the evidence gates). */
  conflictsWith?: string[];
  source: string;
}

/** A similar existing record and what the deterministic guards make of the pair. */
export interface Neighbour extends Hit {
  /** `supersede`: the new text reads as a correction of this one. `conflict`: they disagree. */
  verdict: GuardVerdict;
}

export interface RememberResult {
  item: Item;
  similar: Neighbour[];
  superseded?: Item;
  /** Records that cited the superseded one as evidence and now need review. */
  flagged: string[];
  /** Set when the record was held instead of taking effect. */
  held?: { reason: string; excerpt?: string };
}

export interface Receipt {
  ts: string;
  client: string;
  tool: string;
  query?: string;
  /** Records actually handed to the client (after budget), not merely retrieved. */
  ids: string[];
  /** Retrieved but not delivered: over budget or not applicable. */
  dropped?: string[];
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

const GITIGNORE_LINES = ['.zhiwo/index.sqlite*', '.zhiwo/vectors.sqlite*', '.zhiwo/.env', '.zhiwo/*.tmp', '.zhiwo/write.lock'];

/** Ceiling on what me.md / now.md contribute to a session. */
export const DOC_MAX_CHARS = { me: 6000, now: 3000 } as const;

/** Keep API keys and derived caches out of a vault that is under git. */
function protectSecrets(root: string): void {
  try {
    const file = join(root, '.gitignore');
    const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
    const have = new Set(current.split('\n').map((l) => l.trim()));
    const missing = GITIGNORE_LINES.filter((l) => !have.has(l));
    if (missing.length) writeFileSync(file, `${current}${current && !current.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`);
  } catch { /* read-only vault: nothing to protect against */ }
}

/**
 * Load `KEY=value` lines from the vault's `.zhiwo/.env` into the environment,
 * without overriding variables that are already set. AI tools launched from a
 * GUI do not inherit the shell's environment, so keys need a home on disk.
 */
export function loadEnvFile(file: string): void {
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch { return; }
  for (const line of text.split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trim().startsWith('#')) continue;
    const value = m[2]!.replace(/^(['"])(.*)\1$/, '$2');
    if (process.env[m[1]!] === undefined) process.env[m[1]!] = value;
  }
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
    protectSecrets(root);
    loadEnvFile(join(root, '.zhiwo', '.env'));
    this.index = new VaultIndex(
      root,
      join(root, '.zhiwo', 'index.sqlite'),
      (fn) => withFileLock(join(root, '.zhiwo', 'write.lock'), fn),
    );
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
    put('.gitignore', `${GITIGNORE_LINES.join('\n')}\n`);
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

  /**
   * Hold the vault's write lock for a read-modify-write. Every public mutation
   * goes through this, and reads the record afresh inside it.
   */
  private locked<T>(fn: () => T): T {
    return withFileLock(join(this.root, '.zhiwo', 'write.lock'), fn);
  }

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

  /** Set a client's trust level in config.json, keeping the rest of its entry. */
  setTrust(client: string, trust: 'trusted' | 'untrusted'): void {
    this.locked(() => {
      const file = join(this.root, '.zhiwo', 'config.json');
      const raw = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { ...DEFAULT_CONFIG };
      raw.clients = { ...(raw.clients ?? {}), [client]: { ...(raw.clients?.[client] ?? {}), trust } };
      atomicWrite(file, `${JSON.stringify(raw, null, 2)}\n`);
    });
  }

  /** me.md / now.md with comments and private blocks removed. */
  readDoc(name: 'me' | 'now'): string {
    let text: string;
    try {
      text = stripPrivate(readFileSync(join(this.root, `${name}.md`), 'utf8'));
    } catch {
      return '';
    }
    // These files go to every session in full, outside the record budget, so they need a ceiling of their own.
    const max = DOC_MAX_CHARS[name];
    if (text.length <= max) return text;
    const cut = text.lastIndexOf('\n', max);
    return `${text.slice(0, cut > max * 0.6 ? cut : max)}\n\n（${name}.md 超过 ${max} 字，后面的内容没有给 AI。）`;
  }

  /** The user's extraction guidance for a space (`spaces/<space>/guide.md`), if any. */
  readGuide(space: string): string {
    try {
      return stripPrivate(readFileSync(join(this.root, 'spaces', space, 'guide.md'), 'utf8')).slice(0, 4000);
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

  private rememberUnlocked(input: RememberInput, now = new Date(), opts: { neighbours?: Hit[] } = {}): RememberResult {
    const body = input.body.trim();
    if (!body) throw new Error('body is required');
    if (!isFacet(input.facet)) throw new Error(`unknown facet: ${String(input.facet)}`);
    if (!isValidSpace(input.space)) throw new Error(`invalid space: ${input.space}`);
    if (input.kind && !isKind(input.kind)) throw new Error(`invalid kind: ${String(input.kind)}`);
    if (input.basis && !isBasis(input.basis)) throw new Error(`invalid basis: ${String(input.basis)}`);
    if (input.stability && !isStability(input.stability)) throw new Error(`invalid stability: ${String(input.stability)}`);
    if (input.visibility && !isVisibility(input.visibility)) throw new Error(`invalid visibility: ${input.visibility}`);
    const appliesTo = (input.appliesTo ?? []).map((c) => c.trim().toLowerCase()).filter(Boolean);
    for (const c of appliesTo) if (!isValidContext(c)) throw new Error(`invalid applies_to: ${c}`);
    this.index.sync();
    const ts = now.toISOString();
    const kind = input.kind ?? 'fact';
    const basis = input.basis ?? 'stated';
    const evidence = (input.evidence ?? [])
      .filter((e) => e.ref?.trim())
      .map((e) => ({ ref: e.ref.trim(), quote: e.quote?.trim().slice(0, 500) || undefined, at: e.at ?? ts }));
    const item: Item = {
      id: newId(now),
      title: (input.title?.trim() || body.split('\n')[0]!).slice(0, 120),
      body,
      kind,
      facet: input.facet,
      space: input.space,
      basis,
      stability: input.stability ?? defaultStability(kind, input.facet),
      visibility: input.visibility ?? 'agents',
      status: 'active',
      tags: (input.tags ?? []).map((t) => t.trim()).filter(Boolean),
      appliesTo,
      evidence,
      conflicts: [],
      source: input.source,
      confidence: input.confidence,
      created: ts,
      updated: ts,
      eventDate: input.eventDate,
      validFrom: input.validFrom,
    };

    // Hold instead of trusting: an untrusted writer, or text shaped like an injection.
    // Quotes are scanned too — they are served alongside the record.
    const finding = input.scan === false ? undefined
      : scanMemoryText([item.title, body, ...evidence.map((e) => e.quote ?? '')].join('\n'))[0];
    const heldFor = input.heldFor ?? (finding ? `injection:${finding.pattern}` : undefined);
    if (heldFor) item.heldFor = heldFor;
    item.status = heldFor ? 'hypothesis' : initialStatus(basis, new Set(evidence.map((e) => e.ref)).size);
    const conflictsWith = [...(input.conflictsWith ?? [])];
    // A held record cannot replace anything; what it wanted to replace becomes a conflict to resolve.
    const supersedesId = heldFor ? undefined : input.supersedes;
    if (heldFor && input.supersedes) conflictsWith.push(input.supersedes);

    let superseded: Item | undefined;
    if (supersedesId) {
      const old = this.index.get(supersedesId);
      if (!old) throw new Error(`supersedes: no item ${supersedesId}`);
      if (old.item.status !== 'active' && old.item.status !== 'hypothesis') {
        throw new Error(`supersedes: item ${supersedesId} is ${old.item.status}`);
      }
      // A guess must not silently replace something the user said.
      if (item.status !== 'active') {
        throw new Error('supersedes: only a stated/corrected record (or one with enough evidence) can replace another');
      }
      item.supersedes = old.item.id;
      superseded = { ...old.item, status: 'superseded', supersededBy: item.id, validTo: ts, updated: ts };
    }

    // Similar live records in the same space, judged by the deterministic guards
    // (ported from Rememly). A `conflict` is recorded on the new record; nothing
    // is ever replaced on a guard's say-so.
    const lexical = this.index.search(`${item.title} ${body.slice(0, 200)}`, {
      spaces: [item.space], statuses: ['active', 'hypothesis'], limit: 4,
    });
    // Callers with an embedder pass semantic neighbours too (semantic.ts).
    const seenIds = new Set<string>();
    const similar: Neighbour[] = [...(opts.neighbours ?? []), ...lexical]
      .filter((h) => h.item.id !== supersedesId && h.item.space === item.space
        && ['active', 'hypothesis'].includes(h.item.status)
        && !seenIds.has(h.item.id) && seenIds.add(h.item.id))
      .slice(0, 5)
      .map((h) => ({ ...h, verdict: judgeAgainstNeighbour(body, h.item.body) }));
    item.conflicts = [...new Set([
      ...conflictsWith.filter((id) => id !== supersedesId && !!this.index.get(id)),
      ...similar.filter((n) => n.verdict === 'conflict').map((n) => n.item.id),
    ])];

    this.write(item, this.pathFor(item));
    let flagged: string[] = [];
    if (superseded) {
      this.write(superseded, join(this.root, this.index.get(superseded.id)!.path));
      flagged = this.flagDependents(superseded.id, ts);
    }
    const held = heldFor ? { reason: heldFor, excerpt: finding?.excerpt } : undefined;
    return { item, similar, superseded, flagged, held };
  }

  /** Evidence a record rests on changed: mark the records citing it for review. */
  private flagDependents(id: string, ts: string): string[] {
    const out: string[] = [];
    for (const dep of this.index.dependents(`item:${id}`)) {
      if (dep.item.needsReview || !['active', 'hypothesis'].includes(dep.item.status)) continue;
      this.write({ ...dep.item, needsReview: true, updated: ts }, join(this.root, dep.path));
      out.push(dep.item.id);
    }
    return out;
  }

  private mustGet(id: string): { item: Item; path: string } {
    const found = this.get(id);
    if (!found) throw new Error(`no item ${id}`);
    return found;
  }

  /**
   * Add evidence to a record. A hypothesis becomes active once it has
   * PROMOTE_AT_EVIDENCE independent pieces — the same ref twice counts once.
   */
  private supportUnlocked(
    id: string,
    evidence: Evidence,
    now = new Date(),
    opts: { /** false for untrusted writers: their evidence is recorded but cannot make a record believed. */ mayPromote?: boolean } = {},
  ): { item: Item; promoted: boolean } {
    const found = this.mustGet(id);
    if (!['active', 'hypothesis'].includes(found.item.status)) throw new Error(`item ${id} is ${found.item.status}`);
    if (!evidence.ref?.trim()) throw new Error('evidence.ref is required');
    const ts = now.toISOString();
    const quote = evidence.quote?.trim().slice(0, 500) || undefined;
    // Re-running the same source must not pile up identical evidence.
    if (found.item.evidence.some((e) => e.ref === evidence.ref.trim() && (e.quote ?? undefined) === quote)) {
      return { item: found.item, promoted: false };
    }
    const item: Item = {
      ...found.item,
      evidence: [...found.item.evidence, { ref: evidence.ref.trim(), quote: evidence.quote?.trim().slice(0, 500) || undefined, at: evidence.at ?? ts }],
      updated: ts,
    };
    const promoted = item.status === 'hypothesis' && !item.heldFor && opts.mayPromote !== false
      && independentEvidence(item) >= PROMOTE_AT_EVIDENCE;
    if (promoted) item.status = 'active';
    this.write(item, join(this.root, found.path));
    return { item, promoted };
  }

  /** The user says it is true: believed from now on, conflicts and review flags cleared. */
  private confirmUnlocked(id: string, now = new Date()): Item {
    const found = this.mustGet(id);
    if (!['active', 'hypothesis'].includes(found.item.status)) throw new Error(`item ${id} is ${found.item.status}`);
    const ts = now.toISOString();
    const item: Item = {
      ...found.item, status: 'active', confirmedAt: ts, conflicts: [], needsReview: undefined, heldFor: undefined, updated: ts,
    };
    this.write(item, join(this.root, found.path));
    return item;
  }

  /** Pull a believed record back to a held hypothesis (used by `zhiwo scan --hold`). */
  private holdUnlocked(id: string, reason: string, now = new Date()): Item {
    const found = this.mustGet(id);
    const item: Item = { ...found.item, status: 'hypothesis', heldFor: reason, confirmedAt: undefined, updated: now.toISOString() };
    this.write(item, join(this.root, found.path));
    return item;
  }

  /** The user says it is wrong. Kept on disk as `retracted`; dependents are flagged. */
  private retractUnlocked(id: string, now = new Date()): { item: Item; flagged: string[] } {
    const found = this.mustGet(id);
    const ts = now.toISOString();
    const item: Item = { ...found.item, status: 'retracted', validTo: found.item.validTo ?? ts, updated: ts };
    this.write(item, join(this.root, found.path));
    return { item, flagged: this.flagDependents(id, ts) };
  }

  /** Soft-forget keeps the file (status: forgotten); hard deletes it. Dependents are flagged. */
  private forgetUnlocked(id: string, opts: { hard?: boolean } = {}, now = new Date()): Item {
    const found = this.mustGet(id);
    const abs = join(this.root, found.path);
    const ts = now.toISOString();
    if (opts.hard) {
      rmSync(abs, { force: true });
      this.index.sync();
      this.flagDependents(id, ts);
      return found.item;
    }
    const item: Item = { ...found.item, status: 'forgotten', updated: ts };
    this.write(item, abs);
    this.flagDependents(id, ts);
    return item;
  }

  // --- public mutations: each holds the vault write lock for its whole read-modify-write ---

  remember(input: RememberInput, now = new Date(), opts: { neighbours?: Hit[] } = {}): RememberResult {
    return this.locked(() => this.rememberUnlocked(input, now, opts));
  }

  confirm(id: string, now = new Date()): Item {
    return this.locked(() => this.confirmUnlocked(id, now));
  }

  hold(id: string, reason: string, now = new Date()): Item {
    return this.locked(() => this.holdUnlocked(id, reason, now));
  }

  retract(id: string, now = new Date()): { item: Item; flagged: string[] } {
    return this.locked(() => this.retractUnlocked(id, now));
  }

  forget(id: string, opts: { hard?: boolean } = {}, now = new Date()): Item {
    return this.locked(() => this.forgetUnlocked(id, opts, now));
  }

  support(
    id: string,
    evidence: Evidence,
    now = new Date(),
    opts: { mayPromote?: boolean } = {},
  ): { item: Item; promoted: boolean } {
    return this.locked(() => this.supportUnlocked(id, evidence, now, opts));
  }

  /** What is waiting on the user: hypotheses, conflicts, and records whose evidence changed. */
  inbox(): { held: Item[]; hypotheses: Item[]; conflicts: Item[]; review: Item[] } {
    const live = this.list({ statuses: ['active', 'hypothesis'], limit: 5000 }).map((h) => h.item);
    return {
      held: live.filter((i) => !!i.heldFor),
      hypotheses: live.filter((i) => i.status === 'hypothesis' && !i.heldFor),
      conflicts: live.filter((i) => i.conflicts.length > 0),
      review: live.filter((i) => i.needsReview),
    };
  }

  search(query: string, filter: SearchFilter): Hit[] {
    this.index.sync();
    return this.index.search(query, filter);
  }

  list(filter: SearchFilter): Hit[] {
    this.index.sync();
    return this.index.list(filter);
  }

  receipt(r: Omit<Receipt, 'ts'>): void {
    try {
      appendFileSync(join(this.root, '.zhiwo', 'receipts.jsonl'), `${JSON.stringify({ ts: new Date().toISOString(), ...r })}\n`);
    } catch { /* receipts are best-effort */ }
  }
}
