import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  CONNECT_TARGETS, OpsStore, SkillStore, Vault, VectorCache, applyBatchForget, applyCompact, applyProposedNow,
  checkHealth, detectTools, embedConfigFromEnv, embedText, embedderFromEnv, enqueueCapture, ensureEmbedded,
  failedCaptures, getLastBatchSummary, inspectConnection, isLlmConfigured, isLlmLocal, pendingCaptures,
  pipelineStatus, planBatchForget, planCompact, proposeNow, readProposedNow, readReceipts, readsByClient,
  repairHealth, scanMemoryText, statePath, undoLastBatch, type BatchForgetFilter, type CaptureRequest,
} from '@zhiwo/core';
import { readRawDoc, resolveHomeDir, resolveVaultRoot, withVault } from './context.js';
import type { AppRuntimeHooks } from './types.js';

export async function getPulse(hooks: AppRuntimeHooks) {
  const root = resolveVaultRoot(hooks);
  const home = resolveHomeDir(hooks);
  const launch = hooks.launch?.() ?? { node: process.execPath, bin: 'zhiwo', home: root };
  const detected = detectTools({ home });

  const exists = await (async () => {
    try {
      await withVault(hooks, () => true);
      return true;
    } catch {
      return false;
    }
  })();

  if (!exists) {
    return {
      vaultExists: false,
      vaultRoot: root,
      capturedToday: 0,
      readsToday: 0,
      clientsToday: 0,
      pendingCount: 0,
      proposedNow: false,
      nowStale: false,
      queuePending: 0,
      queueFailed: 0,
      pipelinePending: 0,
      securityAlertsRecent: 0,
      unconnectedTools: detected.filter((d) => d.installed).map((d) => ({
        target: d.target, label: d.label, state: 'not-connected' as const,
      })),
      outdatedTools: [] as string[],
      pendingOAuthCount: hooks.pendingOAuthRequests?.().length ?? 0,
      llmConfigured: isLlmConfigured(),
      llmLocal: isLlmLocal(),
      embedConfigured: Boolean(embedConfigFromEnv()),
      worker: hooks.workerState?.() ?? { busy: false, queuedJobs: 0 },
    };
  }

  return withVault(hooks, (vault) => {
    const today = new Date().toISOString().slice(0, 10);
    const todayIso = `${today}T00:00:00.000Z`;
    const capturedToday = vault.sources.list().filter((s) => s.updatedAt.startsWith(today)).length;
    const todayReceipts = readReceipts(vault, { since: todayIso, limit: 500 });
    const clientsToday = new Set(todayReceipts.map((r) => r.client)).size;
    const inbox = vault.inbox();
    const health = checkHealth(vault);
    const st = pipelineStatus(vault, { includeParked: true });
    const proposedSkills = new SkillStore(vault).list('proposed').length;
    const proposedNow = readProposedNow(vault) !== null;
    const nowStale = health.findings.some((f) => f.message.includes('now.md 已超过'));
    const duplicateHints = health.findings.find((f) => f.message.includes('完全相同'))?.ids?.length ?? 0;
    const securityAlertsRecent = vault.readActivity({ security: true, since: todayIso, limit: 50 }).length;

    const unconnectedTools: { target: string; label: string; state: string }[] = [];
    const outdatedTools: string[] = [];
    for (const d of detected) {
      if (!d.installed) continue;
      const conn = inspectConnection(d.target, hooks.launch ? launch : undefined, { home });
      if (conn.state === 'not-connected') unconnectedTools.push({ target: d.target, label: d.label, state: conn.state });
      else if (conn.state === 'outdated-path') outdatedTools.push(d.label);
    }

    return {
      vaultExists: true,
      vaultRoot: root,
      capturedToday,
      readsToday: todayReceipts.length,
      clientsToday,
      pendingCount: inbox.held.length + inbox.hypotheses.length + inbox.conflicts.length + inbox.review.length + proposedSkills + duplicateHints,
      inboxCounts: {
        held: inbox.held.length,
        hypotheses: inbox.hypotheses.length,
        conflicts: inbox.conflicts.length,
        review: inbox.review.length,
        proposedSkills,
        duplicates: duplicateHints,
      },
      proposedNow,
      nowStale,
      queuePending: pendingCaptures(root).length,
      queueFailed: failedCaptures(root).length,
      pipelinePending: st.pending,
      pipelineFailed: st.failed,
      securityAlertsRecent,
      unconnectedTools,
      outdatedTools,
      pendingOAuthCount: hooks.pendingOAuthRequests?.().length ?? 0,
      llmConfigured: isLlmConfigured(),
      llmLocal: isLlmLocal(),
      embedConfigured: Boolean(embedConfigFromEnv()),
      worker: hooks.workerState?.() ?? { busy: false, queuedJobs: 0 },
    };
  });
}

export async function getGovernance(hooks: AppRuntimeHooks) {
  return withVault(hooks, async (vault) => {
    const report = checkHealth(vault);
    const inbox = vault.inbox();
    const emb = embedderFromEnv();
    const compact = await planCompact(vault, { embedder: emb });
    const proposedSkills = new SkillStore(vault).list('proposed');
    const proposedNow = readProposedNow(vault);
    const currentNow = readRawDoc(vault.root, 'now');

    const active = vault.list({ statuses: ['active', 'hypothesis'], limit: 100_000 }).map((h) => h.item);
    const scanHits: { id: string; space: string; facet: string; title: string; pattern: string; excerpt: string }[] = [];
    for (const i of active) {
      if (i.status !== 'active' || i.confirmedAt) continue;
      const f = scanMemoryText([i.title, i.body, ...i.evidence.map((e) => e.quote ?? '')].join('\n'))[0];
      if (f) scanHits.push({ id: i.id, space: i.space, facet: i.facet, title: i.title, pattern: f.pattern, excerpt: f.excerpt });
      if (scanHits.length >= 50) break;
    }

    const eligible = active.filter((i) => i.visibility !== 'vault');
    let vectorCoverage: { configured: boolean; embedderId?: string; indexed: number; eligible: number; sqliteVec: boolean } = {
      configured: Boolean(emb),
      indexed: 0,
      eligible: eligible.length,
      sqliteVec: false,
    };
    if (emb) {
      const cache = VectorCache.for(vault);
      try {
        const present = cache.getMany(emb.id, eligible.map(embedText)).size;
        vectorCoverage = { configured: true, embedderId: emb.id, indexed: present, eligible: eligible.length, sqliteVec: cache.indexed };
      } finally {
        cache.close();
      }
    }

    return {
      report,
      currentNow,
      proposedNow,
      inbox,
      conflicts: compact.conflicts,
      duplicates: compact.duplicates,
      proposedSkills,
      scanHits,
      vectorCoverage,
      lastBatch: getLastBatchSummary(vault),
    };
  });
}

export interface GovernanceActionInput {
  action:
    | 'confirm'
    | 'flag'
    | 'unflag'
    | 'retract'
    | 'forget'
    | 'hold'
    | 'resolve-conflict'
    | 'compact-merge'
    | 'compact-all'
    | 'undo-last-batch'
    | 'approve-skill'
    | 'reject-skill'
    | 'now-propose'
    | 'now-apply'
    | 'scan-hold'
    | 'doctor-fix'
    | 'reindex'
    | 'embed';
  id?: string;
  keepId?: string;
  otherId?: string;
  mode?: 'supersede' | 'keep-both';
  slug?: string;
  reason?: string;
  days?: number;
}

export async function actGovernance(hooks: AppRuntimeHooks, req: GovernanceActionInput) {
  if ((req.action === 'embed' || req.action === 'reindex') && hooks.runBackgroundJob) {
    return hooks.runBackgroundJob(req.action);
  }
  return withVault(hooks, async (vault) => {
    switch (req.action) {
      case 'confirm':
        if (!req.id) throw new Error('id is required');
        return { ok: true, item: vault.confirm(req.id) };
      case 'flag':
        if (!req.id) throw new Error('id is required');
        return { ok: true, item: vault.flag(req.id, req.reason || '手动标为待核实', new Date(), { scan: false }) };
      case 'unflag':
        if (!req.id) throw new Error('id is required');
        return { ok: true, item: vault.unflag(req.id) };
      case 'retract':
        if (!req.id) throw new Error('id is required');
        return { ok: true, ...vault.retract(req.id) };
      case 'forget':
        if (!req.id) throw new Error('id is required');
        return { ok: true, item: vault.forget(req.id) };
      case 'hold':
        if (!req.id) throw new Error('id is required');
        return { ok: true, item: vault.hold(req.id, req.reason ?? 'manual') };
      case 'resolve-conflict':
        if (!req.keepId || !req.otherId) throw new Error('keepId and otherId required');
        vault.resolveConflictPair(req.keepId, req.otherId, req.mode === 'keep-both' ? 'keep-both' : 'supersede');
        return { ok: true };
      case 'compact-merge':
        if (!req.keepId || !req.otherId) throw new Error('keepId and otherId required');
        return { ok: true, item: vault.mergeDuplicate(req.keepId, req.otherId) };
      case 'compact-all': {
        const plan = await planCompact(vault, { embedder: embedderFromEnv() });
        return { ok: true, ...applyCompact(vault, plan) };
      }
      case 'undo-last-batch':
        return { ok: true, ...undoLastBatch(vault) };
      case 'approve-skill':
        if (!req.slug) throw new Error('slug is required');
        return { ok: true, skill: new SkillStore(vault).approve(req.slug) };
      case 'reject-skill':
        if (!req.slug) throw new Error('slug is required');
        new SkillStore(vault).remove(req.slug, 'proposed');
        return { ok: true };
      case 'now-propose':
        return { ok: true, ...(await proposeNow(vault, { days: req.days ?? 14 })) };
      case 'now-apply':
        return { ok: true, ...applyProposedNow(vault) };
      case 'scan-hold': {
        const active = vault.list({ statuses: ['active'], limit: 100_000 }).map((h) => h.item);
        const heldIds: string[] = [];
        for (const i of active) {
          if (i.confirmedAt) continue;
          const f = scanMemoryText([i.title, i.body, ...i.evidence.map((e) => e.quote ?? '')].join('\n'))[0];
          if (f) {
            vault.hold(i.id, `injection:${f.pattern}`);
            heldIds.push(i.id);
          }
        }
        return { ok: true, heldIds };
      }
      case 'doctor-fix': {
        const fixed = repairHealth(vault, checkHealth(vault));
        return { ok: true, fixed };
      }
      case 'reindex': {
        vault.index.reset();
        const r = vault.index.sync();
        const s = vault.index.syncSources();
        return { ok: true, records: r.added, sources: s.added };
      }
      case 'embed': {
        const emb = embedderFromEnv();
        if (!emb) throw new Error('嵌入模型未配置');
        const items = vault.list({ statuses: ['active', 'hypothesis'], limit: 100_000 }).map((h) => h.item);
        const cache = VectorCache.for(vault);
        try {
          let embedded = 0;
          let pending = 0;
          let skipped = 0;
          for (;;) {
            // eslint-disable-next-line no-await-in-loop
            const r = await ensureEmbedded(cache, emb, items, 100);
            embedded += r.embedded;
            pending = r.pending;
            skipped = r.skipped;
            if (!r.pending) break;
          }
          const pruned = cache.prune(emb.id, new Set(items.map((i) => i.id)));
          return { ok: true, embedded, pending, skipped, pruned };
        } finally {
          cache.close();
        }
      }
    }
  });
}

export async function getObservability(hooks: AppRuntimeHooks, opts: { securityOnly?: boolean; limit?: number; receiptClient?: string } = {}) {
  return withVault(hooks, (vault) => {
    const st = pipelineStatus(vault, { includeParked: true });
    const ops = OpsStore.for(vault);
    const failedExtracts: { source: string; attempts: number; error: string | null; updated: string }[] = [];
    try {
      for (const c of ops.all().values()) {
        if (c.error || c.attempts > 0) {
          failedExtracts.push({ source: c.source, attempts: c.attempts, error: c.error, updated: c.updated });
        }
      }
    } finally {
      ops.close();
    }

    const queuedFiles = pendingCaptures(vault.root).map((p) => {
      try { return JSON.parse(readFileSync(p, 'utf8')) as CaptureRequest; } catch { return null; }
    }).filter((x): x is CaptureRequest => !!x);

    const failedFiles = failedCaptures(vault.root).map((name) => {
      const full = statePath(vault.root, 'queue', 'failed', name);
      try {
        const parsed = JSON.parse(readFileSync(full, 'utf8')) as CaptureRequest;
        return { file: name, ...parsed };
      } catch {
        return { file: name, client: 'unknown', sessionId: name, event: 'stop' as const, at: '' };
      }
    });

    const summary = readsByClient(vault);
    const receipts = readReceipts(vault, {
      client: opts.receiptClient,
      limit: opts.limit ?? 60,
    }).map((r) => ({
      ...r,
      records: (r.versions ?? r.ids).slice(0, 12).map((ref) => {
        const [id, rev] = ref.split('@');
        const hit = id && !id.includes('#') ? vault.get(id) : null;
        return {
          ref,
          id,
          rev,
          title: hit?.item.title,
          space: hit?.item.space,
          facet: hit?.item.facet,
          visibility: hit?.item.visibility,
        };
      }),
    }));

    const activity = vault.readActivity({ security: opts.securityOnly, limit: opts.limit ?? 120 });

    return {
      worker: hooks.workerState?.() ?? { busy: false, queuedJobs: 0 },
      pipeline: st,
      queuedCaptures: queuedFiles,
      failedCaptures: failedFiles,
      failedExtracts,
      readsByClient: summary,
      receipts,
      activity,
      knownClients: [...CONNECT_TARGETS, 'claude-ai', 'chatgpt', 'grok', 'doubao'],
    };
  });
}

export async function remediateReceipt(
  hooks: AppRuntimeHooks,
  opts: { mode: 'vault' | 'hide-client-space' | 'hide-client-facet'; itemId?: string; client?: string; space?: string; facet?: string },
) {
  return withVault(hooks, (vault) => {
    if (opts.mode === 'vault') {
      if (!opts.itemId) throw new Error('itemId is required');
      const item = vault.updateItem(opts.itemId, { visibility: 'vault' });
      return { ok: true, item };
    }
    if (!opts.client) throw new Error('client is required');
    const cur = vault.policy(opts.client);
    if (opts.mode === 'hide-client-space' && opts.space) {
      const nextSpaces = (cur.spaces.includes('*') ? ['personal', 'work'] : cur.spaces).filter((s) => s !== opts.space);
      return { ok: true, policy: vault.setClientPolicy(opts.client, { spaces: nextSpaces }) };
    }
    if (opts.mode === 'hide-client-facet' && opts.facet) {
      const allFacets = ['voice', 'behavior', 'knowledge', 'thinking', 'preference', 'people', 'fact', 'decision', 'convention', 'note'];
      const nextFacets = (cur.facets.includes('*') ? allFacets : cur.facets).filter((f) => f !== opts.facet);
      return { ok: true, policy: vault.setClientPolicy(opts.client, { facets: nextFacets }) };
    }
    throw new Error('invalid remediation target');
  });
}

export async function retryFailedCaptures(hooks: AppRuntimeHooks, opts: { file?: string; resetExtracts?: boolean } = {}) {
  return withVault(hooks, (vault) => {
    const files = opts.file ? [opts.file] : failedCaptures(vault.root);
    let requeued = 0;
    for (const f of files) {
      const full = statePath(vault.root, 'queue', 'failed', f);
      if (!existsSync(full)) continue;
      try {
        const req = JSON.parse(readFileSync(full, 'utf8')) as CaptureRequest;
        rmSync(full, { force: true });
        enqueueCapture(vault.root, { ...req, attempts: undefined });
        requeued += 1;
      } catch {
        rmSync(full, { force: true });
      }
    }
    let resetExtracts = 0;
    if (opts.resetExtracts) {
      const ops = OpsStore.for(vault);
      try { resetExtracts = ops.resetFailed(); } finally { ops.close(); }
    }
    if (requeued || resetExtracts) {
      vault.activity({ action: 'capture-retry', detail: `重新入队 ${requeued}，重置抽取 ${resetExtracts}` });
    }
    return { ok: true, requeued, resetExtracts };
  });
}

export function exportObservabilityLogs(hooks: AppRuntimeHooks, opts: { kind: 'activity' | 'receipts'; securityOnly?: boolean; format?: 'jsonl' | 'csv' }) {
  const root = resolveVaultRoot(hooks);
  if (opts.kind === 'receipts') {
    const rows = Vault.open(root);
    try {
      const list = readReceipts(rows, { limit: 10_000 });
      if (opts.format === 'csv') {
        const escCsv = (v: string) => `"${v.replace(/"/g, '""')}"`;
        return ['ts,client,tool,query,delivered,dropped',
          ...list.map((r) => [r.ts, r.client, r.tool, r.query ?? '', (r.versions ?? r.ids).join(';'), (r.dropped ?? []).join(';')].map(escCsv).join(','))].join('\n');
      }
      return list.map((r) => JSON.stringify(r)).join('\n');
    } finally { rows.close(); }
  }
  const v = Vault.open(root);
  try {
    const list = v.readActivity({ security: opts.securityOnly, limit: 10_000 });
    if (opts.format === 'csv') {
      const escCsv = (val: string) => `"${val.replace(/"/g, '""')}"`;
      return ['ts,action,actor,via,security,ids,detail',
        ...list.map((a) => [a.ts, a.action, a.actor, a.via, a.security ? '1' : '0', (a.ids ?? []).join(';'), a.detail ?? ''].map(escCsv).join(','))].join('\n');
    }
    return list.map((a) => JSON.stringify(a)).join('\n');
  } finally { v.close(); }
}

export async function previewBatchForget(hooks: AppRuntimeHooks, filter: BatchForgetFilter) {
  return withVault(hooks, (vault) => planBatchForget(vault, filter));
}

export async function runBatchForget(
  hooks: AppRuntimeHooks,
  input: BatchForgetFilter & { mode?: 'forget' | 'retract' | 'flag'; hard?: boolean; reason?: string },
) {
  return withVault(hooks, (vault) => {
    const plan = planBatchForget(vault, input);
    const res = applyBatchForget(vault, plan.matched.map((i) => i.id), {
      mode: input.mode,
      hard: input.hard,
      reason: input.reason,
      scanReason: false,
    });
    return {
      ...res,
      matchedCount: plan.matched.length,
      skippedConfirmed: plan.skippedConfirmed,
      skippedSharedEvidence: plan.skippedSharedEvidence,
    };
  });
}

/** Avoid unused-import lint across helper joins. */
export function resolveDocPath(root: string, name: 'me' | 'now' | 'glossary'): string {
  return join(root, `${name}.md`);
}
