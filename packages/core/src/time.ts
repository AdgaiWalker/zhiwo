import { readJsonlTail } from './history.js';
import { canServe, deliver, policyCoversSpace, refusal, type Delivery } from './delivery.js';
import type { Embedder } from './lib/embedClient.js';
import { wasValidAt } from './lifecycle.js';
import { hybridRecall } from './semantic.js';
import { type ClientPolicy, type Item } from './types.js';
import type { Receipt, Vault } from './vault.js';
import { servedFilter } from './compile.js';
import type { SourceTurnHit } from './index-db.js';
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
  const limit = filter.limit ?? 100;
  if (limit <= 0) return [];
  const out: Receipt[] = [];
  readJsonlTail<Receipt>(statePath(vault.root, 'receipts.jsonl'), (r) => {
    if (filter.since && r.ts < filter.since) return false;
    if (filter.client && r.client !== filter.client) return true;
    if (filter.tool && r.tool !== filter.tool) return true;
    if (filter.id && !r.ids.includes(filter.id)) return true;
    out.push(r);
    return out.length < limit;
  });
  return out;
}

/** Receipts of these tools are reads (deliveries to an AI); the rest are writes. */
export const READ_TOOLS: readonly string[] = [
  'session-start', 'get_me', 'get_context', 'recall', 'timeline', 'lookup_source', 'search', 'fetch', 'export',
  'find_skills', 'load_skill', 'get_entity', 'write_like_me',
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

/** Query terms: words, and for longer Chinese runs their two-character pieces too. */
function termsOf(query: string): { whole: string[]; pieces: string[] } {
  const whole = query.toLowerCase().split(/[\s,，。.!！?？;；:：、"'“”‘’()（）]+/).filter((t) => t.length > 0);
  const pieces: string[] = [];
  for (const t of whole) {
    if (CJK.test(t) && t.length > 2) for (let i = 0; i + 2 <= t.length; i += 1) pieces.push(t.slice(i, i + 2));
  }
  return { whole, pieces };
}

function itemMatchesSnapshotTerms(item: Item, query: string): boolean {
  const { whole, pieces } = termsOf(query);
  if (!whole.length) return true;
  const hay = `${item.title}\n${item.body}\n${item.tags.join(' ')}`.toLowerCase();
  const wholeHits = whole.filter((w) => hay.includes(w)).length;
  const pieceHits = pieces.filter((p) => hay.includes(p)).length;
  return wholeHits > 0 || (pieces.length > 0 && pieceHits / pieces.length >= 0.6);
}

/** Records about `query` that held at `asOf` — restoring the title/body text that was active then. */
export async function recallAsOf(
  vault: Vault, policy: ClientPolicy, query: string, asOf: Date, opts: TimeOptions = {},
): Promise<Delivery & { degraded?: string }> {
  const r = await hybridRecall(vault, query, servedFilter(policy, {
    facets: opts.facets, spaces: opts.spaces, statuses: ['active', 'superseded'], limit: (opts.limit ?? 8) * 3,
  }), opts.embedder ?? null);
  const byId = new Map<string, { item: Item; path: string; score: number }>();
  for (const h of r.hits) {
    const snap = vault.snapshotAt(h.item, asOf);
    // If no semantic vector was available and today's matched term did not exist at `asOf`, skip false hits.
    if (!r.lanes.vector && snap.rev !== h.item.rev && !itemMatchesSnapshotTerms(snap, query)) continue;
    byId.set(h.item.id, { ...h, item: snap });
  }
  // Also rescue records whose older wording at `asOf` matched `query`, even if later edited to different words.
  const { whole } = termsOf(query);
  for (const id of vault.history.idsMatchingAfter(whole, asOf.toISOString(), (opts.limit ?? 8) * 6)) {
    if (byId.has(id)) continue;
    const found = vault.get(id);
    if (!found) continue;
    if (opts.facets?.length && !opts.facets.includes(found.item.facet)) continue;
    if (opts.spaces?.length && !policyCoversSpace({ ...policy, spaces: opts.spaces }, found.item.space)) continue;
    const snap = vault.snapshotAt(found.item, asOf);
    if (!canServe(policy, snap) || !wasValidAt(snap, asOf)) continue;
    if (!itemMatchesSnapshotTerms(snap, query)) continue;
    if (refusal(policy, snap, { lifecycle: { asOf }, context: opts.context })) continue;
    byId.set(id, { item: snap, path: found.path, score: 1 });
  }
  const d = deliver(vault, policy, [...byId.values()], {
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

export type SourceHit = SourceTurnHit;

const CJK = /[㐀-鿿]/;

/**
 * Find where something was said in the stored conversations using the SQLite
 * source FTS5 index (syncing changed files first).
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
  if (opts.policy?.can?.read === false) return [];
  vault.index.syncSources();
  return vault.index.searchSourceTurns(query, {
    servableOnly: opts.servableOnly ?? Boolean(opts.policy),
    spaces: opts.policy?.spaces,
    client: opts.client,
    limit: opts.limit,
    window: opts.window,
  });
}
