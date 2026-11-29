import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite } from './fsutil.js';
import { scanMemoryText } from './guard.js';
import { contentHash } from './history.js';
import { spaceOfPath } from './index-db.js';
import { statePath } from './layout.js';
import { parseItem, serializeItem } from './markdown.js';
import type { Channel, Fidelity, Turn } from './sources.js';
import { isValidSpace } from './types.js';
import type { Vault } from './vault.js';

/**
 * Cross-device incremental sync over HTTP (`zhiwo sync` + `/v1/sync/*`):
 * transfers signed-token JSON bundles of non-`vault` Markdown records and
 * non-`local_only` sources rather than attempting to git-merge binary SQLite DBs.
 */

export interface SyncRecordEntry {
  id: string;
  relPath: string;
  updated: string;
  rev: number;
  hash: string;
  text: string;
}

export interface SyncSourceEntry {
  id: string;
  client: string;
  channel: Channel;
  kind: 'session' | 'doc' | 'chat';
  fidelity: Fidelity;
  occurredAt: string;
  updatedAt: string;
  space: string;
  visibility: 'derive' | 'agents' | 'public';
  ended: boolean;
  extract: boolean;
  title?: string;
  conversation?: string;
  turns: Turn[];
}

export interface SyncBundle {
  version: 1;
  serverTime: string;
  records: SyncRecordEntry[];
  sources?: SyncSourceEntry[];
}

export interface SyncApplyResult {
  created: number;
  updated: number;
  unchanged: number;
  keptLocal: number;
  heldOnScan: number;
  skippedInvalid: number;
  sourcesAdded: number;
}

export interface SyncRunResult {
  url: string;
  dryRun: boolean;
  pulled?: SyncApplyResult & { count: number };
  pushed?: SyncApplyResult & { count: number };
}

interface SyncState {
  [url: string]: { lastPull?: string; lastPush?: string };
}

const SYNC_FILE = 'sync.json';
const STATUSES_TO_SYNC = ['active', 'hypothesis', 'superseded', 'retracted', 'forgotten'];

function readSyncState(root: string): SyncState {
  try {
    const raw = JSON.parse(readFileSync(statePath(root, SYNC_FILE), 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as SyncState : {};
  } catch {
    return {};
  }
}

export function collectSyncBundle(
  vault: Vault,
  opts: { since?: string; includeSources?: boolean } = {},
): SyncBundle {
  const since = opts.since?.trim() || undefined;
  const records: SyncRecordEntry[] = [];
  for (const h of vault.list({ statuses: STATUSES_TO_SYNC, limit: 100_000 })) {
    if (h.item.visibility === 'vault') continue;
    if (since && h.item.updated <= since) continue;
    let text: string;
    try { text = readFileSync(join(vault.root, h.path), 'utf8'); } catch { continue; }
    records.push({
      id: h.item.id,
      relPath: h.path,
      updated: h.item.updated,
      rev: h.item.rev ?? 1,
      hash: contentHash(text),
      text,
    });
  }
  const sources: SyncSourceEntry[] = [];
  if (opts.includeSources) {
    for (const env of vault.sources.list({ since })) {
      if (env.visibility === 'vault' || env.localOnly) continue;
      if (since && env.updatedAt <= since) continue;
      const full = vault.sources.get(env.client, env.id);
      if (!full || !full.turns.length || full.visibility === 'vault' || full.localOnly) continue;
      sources.push({
        id: full.id,
        client: full.client,
        channel: full.channel,
        kind: full.kind,
        fidelity: full.fidelity,
        occurredAt: full.occurredAt,
        updatedAt: full.updatedAt,
        space: full.space,
        visibility: full.visibility as 'derive' | 'agents' | 'public',
        ended: full.ended,
        extract: full.extract,
        ...(full.title ? { title: full.title } : {}),
        ...(full.conversation ? { conversation: full.conversation } : {}),
        turns: full.turns,
      });
    }
  }
  return { version: 1, serverTime: new Date().toISOString(), records, ...(opts.includeSources ? { sources } : {}) };
}

export function applySyncBundle(vault: Vault, bundle: SyncBundle): SyncApplyResult {
  const out: SyncApplyResult = {
    created: 0, updated: 0, unchanged: 0, keptLocal: 0, heldOnScan: 0, skippedInvalid: 0, sourcesAdded: 0,
  };
  if (!bundle || !Array.isArray(bundle.records)) return out;
  vault.batch(() => {
    for (const entry of bundle.records) {
      if (!entry || typeof entry.relPath !== 'string' || typeof entry.text !== 'string') {
        out.skippedInvalid += 1;
        continue;
      }
      const rel = entry.relPath.replace(/\\/g, '/').replace(/^\/+/, '');
      if (rel.includes('..') || !rel.startsWith('spaces/')) {
        out.skippedInvalid += 1;
        continue;
      }
      const space = spaceOfPath(rel);
      if (!space || !isValidSpace(space)) {
        out.skippedInvalid += 1;
        continue;
      }
      let parsed = parseItem(entry.text, space);
      if (!parsed || parsed.id !== entry.id || parsed.visibility === 'vault') {
        out.skippedInvalid += 1;
        continue;
      }
      let rawText = entry.text;
      if (!parsed.heldFor) {
        const hit = scanMemoryText([parsed.title, parsed.body, ...parsed.evidence.map((e) => e.quote ?? '')].join('\n'))[0];
        if (hit) {
          parsed = { ...parsed, status: 'hypothesis', heldFor: `injection:${hit.pattern}` };
          rawText = serializeItem(parsed);
          out.heldOnScan += 1;
        }
      }
      const status = vault.applySyncedItem(rawText, parsed, rel);
      if (status === 'created') out.created += 1;
      else if (status === 'updated') out.updated += 1;
      else if (status === 'unchanged') out.unchanged += 1;
      else out.keptLocal += 1;
    }
  });
  for (const s of bundle.sources ?? []) {
    if (!s || !s.id || !s.client || !Array.isArray(s.turns) || !s.turns.length) continue;
    if ((s.visibility as string) === 'vault' || (s as unknown as { localOnly?: boolean }).localOnly) continue;
    if (!isValidSpace(s.space)) continue;
    const existing = vault.sources.get(s.client, s.id);
    if (existing && (existing.visibility === 'vault' || existing.localOnly)) {
      out.keptLocal += 1;
      continue;
    }
    const r = vault.sources.ingest({
      id: s.id, client: s.client, channel: s.channel, kind: s.kind, fidelity: s.fidelity,
      occurredAt: s.occurredAt, updatedAt: s.updatedAt, space: s.space, visibility: s.visibility,
      ended: s.ended, extract: existing ? existing.extract : s.extract, title: s.title, conversation: s.conversation,
    }, s.turns);
    if (r.created || r.added > 0) out.sourcesAdded += 1;
  }
  if (out.created || out.updated || out.sourcesAdded) {
    vault.activity({
      action: 'sync',
      detail: `新增 ${out.created}，更新 ${out.updated}，来源 ${out.sourcesAdded}${out.heldOnScan ? `，扣住 ${out.heldOnScan}` : ''}`,
    });
  }
  return out;
}

export async function syncWithRemote(
  vault: Vault,
  opts: {
    url?: string;
    token?: string;
    direction?: 'both' | 'pull' | 'push';
    includeSources?: boolean;
    dryRun?: boolean;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<SyncRunResult> {
  const rawUrl = (opts.url ?? process.env.ZHIWO_SYNC_URL ?? '').trim().replace(/\/+$/, '');
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) {
    throw new Error('需要同步服务地址（zhiwo sync https://<服务器> 或设置 ZHIWO_SYNC_URL）');
  }
  const token = (opts.token ?? process.env.ZHIWO_TOKEN ?? '').trim();
  if (!token) throw new Error('需要访问 token（--token 或 ZHIWO_TOKEN，由 zhiwo token create 生成）');
  const fetchFn = opts.fetchImpl ?? fetch;
  const direction = opts.direction ?? 'both';
  const includeSources = opts.includeSources === true;
  const dryRun = opts.dryRun === true;
  const state = readSyncState(vault.root);
  const cur = state[rawUrl] ?? {};
  const result: SyncRunResult = { url: rawUrl, dryRun };
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  if (direction === 'both' || direction === 'pull') {
    const qs = new URLSearchParams();
    if (cur.lastPull) qs.set('since', cur.lastPull);
    if (includeSources) qs.set('include_sources', '1');
    const resp = await fetchFn(`${rawUrl}/v1/sync/pull?${qs}`, { headers });
    if (!resp.ok) throw new Error(`同步拉取失败（HTTP ${resp.status}）：${await resp.text()}`);
    const bundle = await resp.json() as SyncBundle;
    if (dryRun) {
      result.pulled = {
        count: bundle.records.length,
        created: bundle.records.filter((r) => !vault.get(r.id)).length,
        updated: bundle.records.filter((r) => !!vault.get(r.id)).length,
        unchanged: 0, keptLocal: 0, heldOnScan: 0, skippedInvalid: 0,
        sourcesAdded: bundle.sources?.length ?? 0,
      };
    } else {
      const applied = applySyncBundle(vault, bundle);
      result.pulled = { count: bundle.records.length, ...applied };
      cur.lastPull = bundle.serverTime;
    }
  }

  if (direction === 'both' || direction === 'push') {
    const bundle = collectSyncBundle(vault, { since: cur.lastPush, includeSources });
    if (dryRun) {
      result.pushed = {
        count: bundle.records.length, created: 0, updated: bundle.records.length,
        unchanged: 0, keptLocal: 0, heldOnScan: 0, skippedInvalid: 0,
        sourcesAdded: bundle.sources?.length ?? 0,
      };
    } else {
      const resp = await fetchFn(`${rawUrl}/v1/sync/push`, {
        method: 'POST', headers, body: JSON.stringify(bundle),
      });
      if (!resp.ok) throw new Error(`同步推送失败（HTTP ${resp.status}）：${await resp.text()}`);
      const ack = await resp.json() as { serverTime: string; apply: SyncApplyResult };
      result.pushed = { count: bundle.records.length, ...ack.apply };
      cur.lastPush = ack.serverTime;
    }
  }

  if (!dryRun) {
    state[rawUrl] = cur;
    atomicWrite(statePath(vault.root, SYNC_FILE), `${JSON.stringify(state, null, 2)}\n`);
  }
  return result;
}
