import { servedFilter } from './compile.js';
import { deliver, refusal, type Delivery } from './delivery.js';
import { entityNeighbours } from './entities.js';
import type { Embedder } from './lib/embedClient.js';
import { sanitizeQuery } from './lib/querySanitizer.js';
import { hybridRecall } from './semantic.js';
import type { Hit } from './index-db.js';
import type { ClientPolicy } from './types.js';
import type { Vault } from './vault.js';

export interface RecallOptions {
  facets?: string[];
  spaces?: string[];
  context?: string;
  /** How many records to look for (default 8). */
  limit?: number;
  /** Receipt tool name (default `recall`). */
  tool?: string;
  budgetTokens?: number;
  receipt?: boolean;
  embedder?: Embedder | null;
}

export interface Recall extends Delivery {
  /** The query actually searched (an over-long prompt is cut back to the ask). */
  query: string;
  sanitized: boolean;
  /** Why the vector lane was skipped, when it was. */
  degraded?: string;
  /** Records not yet embedded: the result may be incomplete. */
  pending: number;
}

/**
 * The one way to answer "what does Zhiwo know about X" for a client: clean the
 * query, search both lanes within the client's policy, add records that use
 * another name of an entity the query mentions, and hand the lot to `deliver`.
 * Every surface (CLI, MCP `recall`, the read-only `search`) calls this.
 */
export async function recall(vault: Vault, policy: ClientPolicy, rawQuery: string, opts: RecallOptions = {}): Promise<Recall> {
  const q = sanitizeQuery(rawQuery);
  const limit = opts.limit ?? 8;
  const empty: Delivery = { items: [], dropped: [], tokens: 0, has: () => false };
  if (!q.query) return { ...empty, query: '', sanitized: q.sanitized, pending: 0 };
  const filter = servedFilter(policy, { facets: opts.facets, spaces: opts.spaces, limit });
  const embedder = opts.embedder ?? null;
  const admissible = (h: Hit) => !refusal(policy, h.item, { context: opts.context });
  const memo = {}; // the query is embedded at most once, however many searches follow
  const r = await hybridRecall(vault, q.query, filter, embedder, memo);
  let hits = r.hits;
  // A candidate `deliver` will refuse (wrong situation, held, expired) must not use up a place a deliverable
  // record could have had. Only then look further down the ranking, and only to fill those places: when
  // nothing is refused the search is exactly the one above. The refused candidates stay in the list, so
  // `deliver` still records why each was not given.
  const lost = hits.filter((h) => !admissible(h)).length;
  if (lost) {
    const wider = await hybridRecall(vault, q.query, { ...filter, limit: limit * 3 }, embedder, memo);
    const have = new Set(hits.map((h) => h.item.id));
    hits = [...hits, ...wider.hits.filter((h) => !have.has(h.item.id) && admissible(h)).slice(0, lost)];
  }
  // Same for records that use another name of an entity in the query: up to `limit` that can be delivered,
  // plus the refused ones ranked among them.
  const neighbours: Hit[] = [];
  let places = limit;
  for (const h of entityNeighbours(vault, q.query, filter)) {
    if (!places) break;
    neighbours.push(h);
    if (admissible(h)) places -= 1;
  }
  const d = deliver(vault, policy, [...hits, ...neighbours], {
    tool: opts.tool ?? 'recall', query: q.query, context: opts.context, budgetTokens: opts.budgetTokens, receipt: opts.receipt,
  });
  return { ...d, query: q.query, sanitized: q.sanitized, degraded: r.degraded, pending: r.pending };
}
