import { canServe } from './delivery.js';
import { parseAsOf } from './time.js';
import { isFacet, type ClientPolicy, type Facet, type Item, type Status } from './types.js';
import type { Vault } from './vault.js';

/**
 * Batch governance & flagging (roadmap D1):
 * plan, apply and undo batch forget / retract / needs-review operations across
 * records matching source prefix, space, facet, tag, keyword or date range.
 * Markdown files under `spaces/**` remain the source of truth; history is stored
 * per record before mutation so batches can be rolled back atomically.
 */

export interface BatchForgetFilter {
  sourcePrefix?: string;
  space?: string;
  facet?: Facet;
  tag?: string;
  query?: string;
  since?: string;
  until?: string;
  statuses?: Status[];
  /** Also match records confirmed by the user (`confirmedAt` set). Default `false`. */
  includeConfirmed?: boolean;
  /** Max items to match (default 200, max 1000). */
  limit?: number;
}

export interface BatchForgetPlan {
  matched: Item[];
  skippedConfirmed: number;
  skippedSharedEvidence: number;
  truncated: number;
}

export interface BatchForgetResult {
  removedIds: string[];
  flaggedIds: string[];
  dependentFlaggedIds: string[];
  mode: 'forget' | 'retract' | 'flag';
}

export interface BatchSummary {
  ts: string;
  ids: string[];
  count: number;
  detail: string;
}

const LINK_REF = /^(item|consolidate):/;
const SOURCE_SCHEMES = ['import', 'capture', 'agent', 'source', 'session', 'file'] as const;

const refMatches = (value: string, prefix: string): boolean => {
  if (value === prefix || value.startsWith(prefix)) return true;
  if (!prefix.includes(':')) {
    return SOURCE_SCHEMES.some(
      (scheme) => value === `${scheme}:${prefix}`
        || value.startsWith(`${scheme}:${prefix}:`)
        || value.startsWith(`${scheme}:${prefix}/`),
    );
  }
  return false;
};

/** Whether a record belongs exclusively to `rawPrefix` or also carries independent evidence elsewhere. */
export function matchesSourcePrefix(item: Item, rawPrefix: string): 'matched' | 'shared' | 'none' {
  const p = rawPrefix.trim();
  if (!p) return 'none';
  const indep = item.evidence.filter((e) => !LINK_REF.test(e.ref));
  const sourceHit = refMatches(item.source, p);
  const evHits = indep.filter((e) => refMatches(e.ref, p));
  if (!sourceHit && evHits.length === 0) return 'none';
  if (indep.length > 0 && evHits.length < indep.length) return 'shared';
  if (!sourceHit && item.source === 'user' && indep.length === 0) return 'none';
  return 'matched';
}

function parseSinceMs(since: string): number {
  const s = since.trim();
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00.000Z` : s;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new Error(`无效的起始时间：${since}（应为 YYYY-MM-DD）`);
  return ms;
}

/** Plan a batch forget / retract / flag operation without mutating the vault. */
export function planBatchForget(
  vault: Vault,
  filter: BatchForgetFilter,
  opts: { policy?: ClientPolicy } = {},
): BatchForgetPlan {
  const hasCondition = Boolean(
    filter.sourcePrefix?.trim()
    || filter.space?.trim()
    || filter.facet
    || filter.tag?.trim()
    || filter.query?.trim()
    || filter.since?.trim()
    || filter.until?.trim(),
  );
  if (!hasCondition) {
    throw new Error('批量治理至少需要指定一个筛选条件（如来源前缀、空间、维度、标签、时间范围或关键词）');
  }
  if (filter.facet && !isFacet(filter.facet)) {
    throw new Error(`未知维度：${String(filter.facet)}`);
  }

  const sinceMs = filter.since?.trim() ? parseSinceMs(filter.since) : undefined;
  let untilMs: number | undefined;
  if (filter.until?.trim()) {
    const parsedUntil = parseAsOf(filter.until.trim());
    if (!parsedUntil) throw new Error(`无效的截止时间：${filter.until}（应为 YYYY-MM-DD）`);
    untilMs = parsedUntil.getTime();
  }
  const max = Math.min(Math.max(1, filter.limit ?? 200), 1000);
  const queryTerms = filter.query?.trim()
    ? filter.query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    : [];

  const searchFilter = {
    spaces: filter.space?.trim() ? [filter.space.trim()] : undefined,
    facets: filter.facet ? [filter.facet] : undefined,
    statuses: filter.statuses?.length ? filter.statuses : ['active', 'hypothesis'],
    limit: 10_000,
  };
  const candidates = vault.list(searchFilter).map((h) => h.item);

  const matchedAll: Item[] = [];
  let skippedConfirmed = 0;
  let skippedSharedEvidence = 0;

  for (const item of candidates) {
    if (opts.policy && !canServe(opts.policy, item)) continue;
    if (filter.tag?.trim() && !item.tags.includes(filter.tag.trim())) continue;

    const createdMs = Date.parse(item.created);
    if (sinceMs !== undefined && (!Number.isFinite(createdMs) || createdMs < sinceMs)) continue;
    if (untilMs !== undefined && (!Number.isFinite(createdMs) || createdMs > untilMs)) continue;

    if (queryTerms.length) {
      const haystack = `${item.title}\n${item.body}\n${item.tags.join(' ')}`.toLowerCase();
      if (!queryTerms.every((t) => haystack.includes(t))) continue;
    }

    if (filter.sourcePrefix?.trim()) {
      const m = matchesSourcePrefix(item, filter.sourcePrefix);
      if (m === 'none') continue;
      if (m === 'shared' && !filter.includeConfirmed) {
        skippedSharedEvidence += 1;
        continue;
      }
    }

    if (!filter.includeConfirmed && item.confirmedAt) {
      skippedConfirmed += 1;
      continue;
    }

    matchedAll.push(item);
  }

  matchedAll.sort((a, b) => b.created.localeCompare(a.created) || b.id.localeCompare(a.id));
  const matched = matchedAll.slice(0, max);
  const truncated = Math.max(0, matchedAll.length - matched.length);
  return { matched, skippedConfirmed, skippedSharedEvidence, truncated };
}

/** Apply batch forget / retract / flag under one vault write lock, recording batch activity for undo. */
export function applyBatchForget(
  vault: Vault,
  ids: string[],
  opts: {
    mode?: 'forget' | 'retract' | 'flag';
    hard?: boolean;
    reason?: string;
    scanReason?: boolean;
    client?: string;
    sessionRef?: string;
    policy?: ClientPolicy;
  } = {},
  now = new Date(),
): BatchForgetResult {
  const mode = opts.mode ?? 'forget';
  const uniqueIds = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
  const removedIds: string[] = [];
  const flaggedIds: string[] = [];
  const dependentFlaggedIds = new Set<string>();

  vault.batch(() => {
    for (const id of uniqueIds) {
      const found = vault.get(id);
      if (!found || !['active', 'hypothesis'].includes(found.item.status)) continue;
      if (opts.policy && !canServe(opts.policy, found.item)) continue;

      if (mode === 'flag') {
        const why = opts.reason?.trim() || (opts.client ? `agent:${opts.client} 标为待核实` : '批量标为待核实');
        vault.flag(id, why, now, { scan: opts.scanReason ?? Boolean(opts.client) });
        flaggedIds.push(id);
        continue;
      }

      if (opts.policy && opts.client) {
        const sameSessionUnconfirmed = found.item.source === `agent:${opts.client}`
          && !found.item.confirmedAt
          && found.item.evidence.length > 0
          && Boolean(opts.sessionRef)
          && found.item.evidence.every((e) => e.ref === opts.sessionRef);
        if (opts.policy.explicitDelete || sameSessionUnconfirmed) {
          if (mode === 'retract') {
            const r = vault.retract(id, now);
            removedIds.push(id);
            for (const f of r.flagged) dependentFlaggedIds.add(f);
          } else {
            vault.forget(id, { hard: false }, now);
            removedIds.push(id);
          }
        } else {
          const cleanReason = opts.reason?.trim();
          const why = cleanReason
            ? `agent:${opts.client} 批量提议${mode === 'retract' ? '撤回' : '忘记'}：${cleanReason}`
            : `agent:${opts.client} 批量提议${mode === 'retract' ? '撤回' : '忘记'}`;
          vault.flag(id, why, now, { scan: true });
          flaggedIds.push(id);
        }
        continue;
      }

      if (mode === 'retract') {
        const r = vault.retract(id, now);
        removedIds.push(id);
        for (const f of r.flagged) dependentFlaggedIds.add(f);
      } else {
        vault.forget(id, { hard: Boolean(opts.hard) }, now);
        removedIds.push(id);
      }
    }

    const touchedIds = [...removedIds, ...flaggedIds];
    if (touchedIds.length > 0) {
      const verb = mode === 'retract' ? '撤回' : mode === 'flag' ? '标疑' : (opts.hard && !opts.policy ? '物理删除' : '遗忘');
      vault.activity({
        action: 'batch-govern',
        ids: touchedIds,
        detail: `${verb} ${removedIds.length} 条${flaggedIds.length ? `，待核实 ${flaggedIds.length} 条` : ''}${opts.reason?.trim() ? `（${opts.reason.trim().slice(0, 60)}）` : ''}`,
      });
    }
  });

  return { removedIds, flaggedIds, dependentFlaggedIds: [...dependentFlaggedIds], mode };
}

/** Return the most recent undoable batch governance entry, or null if none or already rolled back. */
export function getLastBatchSummary(vault: Vault): BatchSummary | null {
  for (const entry of vault.readActivity({ limit: 100 })) {
    if (entry.action === 'batch-undo') return null;
    if (entry.action === 'batch-govern' && entry.ids?.length) {
      return {
        ts: entry.ts,
        ids: entry.ids,
        count: entry.ids.length,
        detail: entry.detail ?? '',
      };
    }
  }
  return null;
}

/** Restore every record changed by the most recent `batch-govern` action. */
export function undoLastBatch(
  vault: Vault,
  now = new Date(),
): { restored: Item[]; skipped: string[]; batchTs: string } {
  const last = getLastBatchSummary(vault);
  if (!last) throw new Error('没有可回滚的最近批量治理操作');

  const restored: Item[] = [];
  const skipped: string[] = [];
  vault.batch(() => {
    for (const id of last.ids) {
      try {
        restored.push(vault.undo(id, now));
      } catch {
        skipped.push(id);
      }
    }
    vault.activity({
      action: 'batch-undo',
      ids: restored.map((i) => i.id),
      detail: `回滚批量操作（恢复 ${restored.length} 条${skipped.length ? `，跳过 ${skipped.length} 条` : ''}）`,
    });
  });

  return { restored, skipped, batchTs: last.ts };
}
