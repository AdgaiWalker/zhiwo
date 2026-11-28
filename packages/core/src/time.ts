import { readFileSync } from 'node:fs';
import { deliver, policyCoversSpace, type Delivery } from './delivery.js';
import type { Embedder } from './lib/embedClient.js';
import { hybridRecall } from './semantic.js';
import { SERVABLE, type ClientPolicy, type Item } from './types.js';
import type { Receipt, Vault } from './vault.js';
import { servedFilter } from './compile.js';
import type { Source, TurnRole } from './sources.js';
import { statePath } from './layout.js';

/**
 * Looking back (plan step 1, M9; backlog A5–A7):
 *
 *  - what each AI was given (receipts),
 *  - what was believed at a point in time, and how a topic changed over time,
 *  - where in the original conversations something was said.
 *
 * Everything returned to an AI still goes through the Delivery Kernel, so the
 * client's policy, visibility and the held/retracted rules apply unchanged.
 */

// ---------------------------------------------------------------- receipts

export interface ReceiptFilter {
  client?: string;
  /** ISO time; only receipts at or after it. */
  since?: string;
  /** Only receipts that delivered this record. */
  id?: string;
  tool?: string;
  limit?: number;
}

/** Newest first. Malformed lines are skipped. */
export function readReceipts(vault: Vault, filter: ReceiptFilter = {}): Receipt[] {
  let text = '';
  try { text = readFileSync(statePath(vault.root, 'receipts.jsonl'), 'utf8'); } catch { return []; }
  const out: Receipt[] = [];
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0 && out.length < (filter.limit ?? 100); i -= 1) {
    if (!lines[i]) continue;
    let r: Receipt;
    try { r = JSON.parse(lines[i]!); } catch { continue; }
    if (filter.since && r.ts < filter.since) break;
    if (filter.client && r.client !== filter.client) continue;
    if (filter.tool && r.tool !== filter.tool) continue;
    if (filter.id && !r.ids.includes(filter.id)) continue;
    out.push(r);
  }
  return out;
}

/** Receipts of these tools are reads (deliveries to an AI); the rest are writes. */
export const READ_TOOLS: readonly string[] = [
  'session-start', 'get_me', 'get_context', 'recall', 'timeline', 'lookup_source', 'search', 'fetch', 'export',
  'find_skills', 'load_skill', 'get_entity',
];

/** Per client: how many deliveries and how many distinct records, most active first. */
export function readsByClient(vault: Vault, since?: string): { client: string; reads: number; records: number; last: string }[] {
  const by = new Map<string, { reads: number; ids: Set<string>; last: string }>();
  for (const r of readReceipts(vault, { since, limit: 100_000 })) {
    if (!READ_TOOLS.includes(r.tool)) continue;
    const e = by.get(r.client) ?? { reads: 0, ids: new Set<string>(), last: r.ts };
    e.reads += 1;
    for (const id of r.ids) e.ids.add(id);
    if (r.ts > e.last) e.last = r.ts;
    by.set(r.client, e);
  }
  return [...by].map(([client, e]) => ({ client, reads: e.reads, records: e.ids.size, last: e.last }))
    .sort((a, b) => b.reads - a.reads);
}

// ---------------------------------------------------------------- as of / timeline

/** When a record's content became true, for ordering a timeline. */
export const whenOf = (i: Item): string => i.eventDate ?? i.validFrom ?? i.created;

export interface TimeOptions {
  /** Narrow to these facets / spaces (within what the policy allows). */
  facets?: string[];
  spaces?: string[];
  tool?: string;
  context?: string;
  limit?: number;
  budgetTokens?: number;
  receipt?: boolean;
  embedder?: Embedder | null;
}

/**
 * The moment a user-supplied "as of" means: a bare date is the END of that day
 * (what held by then), anything longer is taken as a timestamp. Null if unparseable.
 */
export function parseAsOf(input: string): Date | null {
  const at = new Date(input.length <= 10 ? `${input}T23:59:59Z` : input);
  return Number.isNaN(at.getTime()) ? null : at;
}

/** Records about `query` that held at `asOf` — what the user thought then. */
export async function recallAsOf(
  vault: Vault, policy: ClientPolicy, query: string, asOf: Date, opts: TimeOptions = {},
): Promise<Delivery & { degraded?: string }> {
  const r = await hybridRecall(vault, query, servedFilter(policy, {
    facets: opts.facets, spaces: opts.spaces, statuses: ['active', 'superseded'], limit: (opts.limit ?? 8) * 3,
  }), opts.embedder ?? null);
  const d = deliver(vault, policy, r.hits, {
    tool: opts.tool ?? 'recall', query: `${query} @ ${asOf.toISOString().slice(0, 10)}`, context: opts.context,
    budgetTokens: opts.budgetTokens ?? 3000, receipt: opts.receipt, lifecycle: { asOf },
  });
  return { ...d, items: d.items.slice(0, opts.limit ?? 8), degraded: r.degraded };
}

/**
 * How a topic changed: every record about it that was ever believed — current
 * and superseded — oldest first. Retracted and forgotten records are left out.
 */
export async function timeline(
  vault: Vault, policy: ClientPolicy, topic: string, opts: TimeOptions = {},
): Promise<Delivery & { degraded?: string }> {
  const r = await hybridRecall(vault, topic, servedFilter(policy, {
    facets: opts.facets, spaces: opts.spaces, statuses: ['active', 'superseded'], limit: opts.limit ?? 30,
  }), opts.embedder ?? null);
  // Follow supersede chains so the old and new versions of a fact appear together.
  const byId = new Map(r.hits.map((h) => [h.item.id, h]));
  const queue = [...byId.values()];
  while (queue.length && byId.size < 200) {
    const h = queue.shift()!;
    for (const link of [h.item.supersedes, h.item.supersededBy]) {
      if (!link || byId.has(link)) continue;
      const linked = vault.get(link);
      if (!linked) continue;
      const hit = { item: linked.item, path: linked.path, score: 0 };
      byId.set(link, hit);
      queue.push(hit);
    }
  }
  const ordered = [...byId.values()].sort((a, b) => whenOf(a.item).localeCompare(whenOf(b.item)));
  const d = deliver(vault, policy, ordered, {
    tool: opts.tool ?? 'timeline', query: topic, context: opts.context,
    budgetTokens: opts.budgetTokens ?? 3000, receipt: opts.receipt, lifecycle: 'timeline',
  });
  return { ...d, degraded: r.degraded };
}

// ---------------------------------------------------------------- original wording

export interface SourceHit {
  source: string;
  client: string;
  id: string;
  title?: string;
  space: string;
  visibility: Source['visibility'];
  turn: number;
  role: TurnRole;
  at?: string;
  excerpt: string;
  score: number;
}

const CJK = /[㐀-鿿]/;

/** Query terms: words, and for longer Chinese runs their two-character pieces too. */
function termsOf(query: string): { whole: string[]; pieces: string[] } {
  const whole = query.toLowerCase().split(/[\s,，。.!！?？;；:：、"'“”‘’()（）]+/).filter((t) => t.length > 0);
  const pieces: string[] = [];
  for (const t of whole) {
    if (CJK.test(t) && t.length > 2) for (let i = 0; i + 2 <= t.length; i += 1) pieces.push(t.slice(i, i + 2));
  }
  return { whole, pieces };
}

/**
 * Find where something was said in the stored conversations. Returns a window
 * around each match, not whole conversations.
 *
 * `servableOnly` (what an AI may get): only sources whose visibility is
 * `agents` or `public`. Sources are `derive` by default — their wording is
 * used for extraction but never handed out — so an AI sees nothing until the
 * user shares a source (`zhiwo sources share`). The user's own search on the
 * command line is not limited.
 */
export function searchSources(
  vault: Vault,
  query: string,
  opts: { servableOnly?: boolean; policy?: ClientPolicy; limit?: number; window?: number; client?: string } = {},
): SourceHit[] {
  const { whole, pieces } = termsOf(query);
  if (!whole.length) return [];
  const half = Math.floor((opts.window ?? 400) / 2);
  const hits: SourceHit[] = [];
  for (const env of vault.sources.list({ client: opts.client })) {
    if (opts.servableOnly && !SERVABLE.has(env.visibility)) continue;
    if (opts.policy && !policyCoversSpace(opts.policy, env.space)) continue;
    const s = vault.sources.get(env.client, env.id);
    if (!s) continue;
    s.turns.forEach((t, i) => {
      const lower = t.text.toLowerCase();
      const wholeHits = whole.filter((w) => lower.includes(w)).length;
      const pieceHits = pieces.filter((p) => lower.includes(p)).length;
      const score = wholeHits * 2 + (pieces.length ? pieceHits / pieces.length : 0);
      if (wholeHits === 0 && (!pieces.length || pieceHits / pieces.length < 0.6)) return;
      const firstTerm = [...whole, ...pieces].find((w) => lower.includes(w))!;
      const at = lower.indexOf(firstTerm);
      const start = Math.max(0, at - half);
      const end = Math.min(t.text.length, at + firstTerm.length + half);
      hits.push({
        source: `${s.client}:${s.id}`, client: s.client, id: s.id, title: s.title, space: s.space, visibility: s.visibility,
        turn: i, role: t.role, at: t.at,
        excerpt: `${start > 0 ? '…' : ''}${t.text.slice(start, end)}${end < t.text.length ? '…' : ''}`,
        score,
      });
    });
  }
  return hits.sort((a, b) => b.score - a.score || (b.at ?? '').localeCompare(a.at ?? '')).slice(0, opts.limit ?? 8);
}
