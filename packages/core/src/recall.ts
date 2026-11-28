import { servedFilter } from './compile.js';
import { deliver, type Delivery } from './delivery.js';
import { entityNeighbours } from './entities.js';
import type { Embedder } from './lib/embedClient.js';
import { sanitizeQuery } from './lib/querySanitizer.js';
import { hybridRecall } from './semantic.js';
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
  const r = await hybridRecall(vault, q.query, filter, opts.embedder ?? null);
  const neighbours = entityNeighbours(vault, q.query, filter).slice(0, limit);
  const d = deliver(vault, policy, [...r.hits, ...neighbours], {
    tool: opts.tool ?? 'recall', query: q.query, context: opts.context, budgetTokens: opts.budgetTokens, receipt: opts.receipt,
  });
  return { ...d, query: q.query, sanitized: q.sanitized, degraded: r.degraded, pending: r.pending };
}
