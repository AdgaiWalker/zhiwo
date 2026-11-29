import {
  DEFAULT_BACKFILL_DAYS, TRANSCRIPT_CLIENTS, Vault, VectorCache, drainCaptureQueue,
  embedderFromEnv, ensureEmbedded, internalize, isCaptureClient, planBackfill,
  processSources, runBackfill, runChatImport, statePath, syncWithRemote, tryLock,
  type LocalTool, type TranscriptClient,
} from '@zhiwo/core';

export type JobKind = 'process' | 'backfill' | 'import' | 'internalize' | 'embed' | 'reindex' | 'sync';

export interface WorkerRequest {
  id: string;
  vaultRoot: string;
  homeDir?: string;
  kind: JobKind;
  payload?: Record<string, unknown>;
}

export async function runHeavyJob(
  req: WorkerRequest,
  onProgress: (msg: string) => void = () => {},
): Promise<unknown> {
  const vault = Vault.open(req.vaultRoot);
  vault.via = req.kind === 'backfill' || req.kind === 'import' || req.kind === 'process' ? req.kind : 'app';
  const payload = req.payload ?? {};
  try {
    if (req.kind === 'reindex') {
      onProgress('正在重建全文索引…');
      vault.index.reset();
      const r = vault.index.sync();
      const s = vault.index.syncSources();
      return { ok: true, records: r.added, sources: s.added };
    }
    if (req.kind === 'embed') {
      const emb = embedderFromEnv();
      if (!emb) throw new Error('尚未配置嵌入模型');
      const items = vault.list({ statuses: ['active', 'hypothesis'], limit: 100_000 }).map((h) => h.item);
      const cache = VectorCache.for(vault);
      try {
        let embedded = 0;
        let pending = 0;
        let skipped = 0;
        for (;;) {
          // eslint-disable-next-line no-await-in-loop
          const p = await ensureEmbedded(cache, emb, items, 100);
          embedded += p.embedded;
          pending = p.pending;
          skipped = p.skipped;
          onProgress(`已向量化 ${embedded} 条（剩余 ${pending}）`);
          if (!pending) break;
        }
        const pruned = cache.prune(emb.id, new Set(items.map((i) => i.id)));
        return { ok: true, embedded, skipped, pruned };
      } finally {
        cache.close();
      }
    }
    if (req.kind === 'backfill') {
      onProgress('正在扫描本机历史会话…');
      const rawClients = Array.isArray(payload.clients) ? payload.clients.map(String) : [...TRANSCRIPT_CLIENTS];
      const clients: TranscriptClient[] = rawClients.filter((c): c is LocalTool => isCaptureClient(c));
      const days = typeof payload.days === 'number' ? payload.days : DEFAULT_BACKFILL_DAYS;
      const since = Date.now() - days * 86_400_000;
      const plan = await planBackfill({
        clients,
        since,
        project: typeof payload.project === 'string' ? payload.project : undefined,
        home: req.homeDir,
      });
      onProgress(`正在存入 ${plan.sessions.length} 段历史会话…`);
      return runBackfill(vault, plan, {
        extract: payload.extract === true,
        localOnly: payload.localOnly === true,
      });
    }
    if (req.kind === 'import') {
      const filePath = String(payload.filePath ?? '');
      if (!filePath) throw new Error('缺少导入文件路径');
      onProgress('正在流式导入对话归档…');
      const sinceStr = typeof payload.since === 'string' ? payload.since : undefined;
      const sinceMs = sinceStr ? Date.parse(sinceStr) : undefined;
      return await runChatImport(vault, filePath, {
        generic: payload.generic === true,
        client: typeof payload.client === 'string' ? payload.client : undefined,
        me: typeof payload.me === 'string' ? payload.me : undefined,
        extract: payload.extract === true,
        localOnly: payload.localOnly === true,
        since: sinceMs && Number.isFinite(sinceMs) ? sinceMs : undefined,
      });
    }
    if (req.kind === 'internalize') {
      const release = tryLock(statePath(vault.root, 'process.lock'));
      if (!release) throw new Error('另一个整理任务正在运行中');
      try {
        onProgress('正在按预算筛选并抽取历史对话…');
        return await internalize(vault, {
          budgetTokens: typeof payload.budgetTokens === 'number' ? payload.budgetTokens : undefined,
          minScore: typeof payload.minScore === 'number' ? payload.minScore : undefined,
          clients: Array.isArray(payload.clients) ? payload.clients.map(String) : undefined,
          force: payload.force === true,
          embedder: embedderFromEnv(),
          onWindow: ({ source, window }) => {
            onProgress(`正在整理 ${source.client}:${source.id} 第 ${window.start + 1}~${window.end} 轮`);
          },
        });
      } finally {
        release();
      }
    }
    if (req.kind === 'sync') {
      const url = String(payload.url ?? '').trim();
      const token = String(payload.token ?? '').trim();
      if (!url || !token) throw new Error('缺少远端同步地址或 token');
      onProgress('正在与远端同步增量记录…');
      return await syncWithRemote(vault, {
        url,
        token,
        direction: payload.direction === 'pull' || payload.direction === 'push' ? payload.direction : 'both',
        includeSources: payload.includeSources === true,
        dryRun: payload.dryRun === true,
      });
    }
    // process: drain capture queue + extract
    const release = tryLock(statePath(vault.root, 'process.lock'));
    if (!release) return { skipped: true, reason: 'busy' };
    try {
      onProgress('正在收敛采集队列…');
      const drained = await drainCaptureQueue(vault, { home: req.homeDir });
      onProgress('正在提炼新会话记忆…');
      const processed = await processSources(vault, {
        embedder: embedderFromEnv(),
        includeParked: payload.includeParked === true,
        onWindow: ({ source }) => onProgress(`正在提炼 ${source.client}:${source.id}`),
      });
      return { drained, processed };
    } finally {
      release();
    }
  } finally {
    vault.close();
  }
}

const port = (process as unknown as {
  parentPort?: {
    on(ev: 'message', cb: (e: { data: WorkerRequest }) => void): void;
    postMessage(msg: unknown): void;
  };
}).parentPort;

if (port) {
  port.on('message', async (ev) => {
    const req = ev.data;
    try {
      const result = await runHeavyJob(req, (progress) => {
        port.postMessage({ type: 'progress', id: req.id, progress });
      });
      port.postMessage({ type: 'done', id: req.id, result });
    } catch (err) {
      port.postMessage({ type: 'error', id: req.id, error: (err as Error).message });
    }
  });
}
