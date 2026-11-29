import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  BUILTIN_TRUSTED, CONNECT_TARGETS, DEFAULT_BACKFILL_DAYS, LOCAL_TOOLS, TRANSCRIPT_CLIENTS, WatchState,
  compileContext, compileMe, compileSessionOrPack, connect, detectTools, disconnect, discoverRuleFiles,
  embedderFromEnv, estimateTokens, findExports, importAgentDocsInVault, importDrafts, inspectConnection,
  internalize, isCaptureClient, isValidSpace, loadEnvFile, parseEnvEntries, parseImport, planBackfill,
  planChatImport, planDocImport, planInternalize, readAgentDocs, readFeishuConfig, readsByClient,
  runBackfill, runChatImport, runDocImport, saveFeishuConfig, searchSources, statePath, syncFeishu,
  updateEnvFile,
  type ClientPolicyPatch, type ConnectChannels, type ConnectTarget, type DocSourceKind, type ExportFormat,
  type ImportSource, type LocalTool, type TranscriptClient,
} from '@zhiwo/core';
import { resolveHomeDir, resolveVaultRoot, withAuth, withVault } from './context.js';
import type { AppRuntimeHooks } from './types.js';

export async function getAgentsOverview(hooks: AppRuntimeHooks) {
  const home = resolveHomeDir(hooks);
  const root = resolveVaultRoot(hooks);
  const launch = hooks.launch?.() ?? { node: process.execPath, bin: 'zhiwo', home: root };
  const detected = detectTools({ home });

  return withVault(hooks, (vault) => {
    const capCfg = vault.captureConfig();
    const readMap = new Map(readsByClient(vault).map((r) => [r.client, r]));
    const lastSeen = new Map<string, string>();
    for (const s of vault.sources.list()) {
      if (!lastSeen.has(s.client)) lastSeen.set(s.client, s.updatedAt);
    }

    const local = detected.map((d) => {
      const conn = inspectConnection(d.target, hooks.launch ? launch : undefined, { home });
      const policy = vault.policy(d.target);
      const capturePaused = capCfg.excludeClients.includes(d.target);
      return {
        target: d.target,
        label: d.label,
        installed: d.installed,
        evidence: d.evidence,
        supports: d.supports,
        connection: {
          ...conn,
          effectiveCapture: conn.capture && !capturePaused && capCfg.enabled,
          capturePaused,
        },
        policy,
        reads: readMap.get(d.target) ?? null,
        lastCapturedAt: lastSeen.get(d.target) ?? null,
      };
    });

    const tokens = hooks.authListTokens?.() ?? withAuth(root, (a) => a.list());
    const remoteNames = new Set<string>([
      'claude-ai',
      'chatgpt',
      'grok',
      'doubao',
      'gemini',
      'meta-ai',
      ...Object.keys(vault.config().clients).filter((n) => !CONNECT_TARGETS.includes(n as ConnectTarget) && !BUILTIN_TRUSTED.has(n)),
      ...tokens.map((t) => t.label).filter((n) => !CONNECT_TARGETS.includes(n as ConnectTarget)),
    ]);

    const remote = [...remoteNames].map((name) => ({
      name,
      policy: vault.policy(name),
      reads: readMap.get(name) ?? null,
      tokens: tokens.filter((t) => t.label === name),
    }));

    return {
      captureEnabled: capCfg.enabled,
      excludeProjects: capCfg.excludeProjects,
      excludeClients: capCfg.excludeClients,
      local,
      remote,
    };
  });
}

export async function previewAgentConnect(
  hooks: AppRuntimeHooks,
  opts: { target: ConnectTarget; channels?: ConnectChannels },
) {
  const home = resolveHomeDir(hooks);
  const root = resolveVaultRoot(hooks);
  const launch = hooks.launch?.() ?? { node: process.execPath, bin: 'zhiwo', home: root };
  const changes = connect(opts.target, launch, {
    dryRun: true,
    channels: opts.channels,
    home,
    dshPluginPath: hooks.dshPluginPath?.(),
  });
  return { target: opts.target, changes };
}

export async function applyAgentConnect(
  hooks: AppRuntimeHooks,
  opts: { target: ConnectTarget; channels?: ConnectChannels },
) {
  const home = resolveHomeDir(hooks);
  const root = resolveVaultRoot(hooks);
  const launch = hooks.launch?.() ?? { node: process.execPath, bin: 'zhiwo', home: root };
  const dshPluginPath = hooks.dshPluginPath?.() ?? '';
  if (opts.target === 'dsh' && !dshPluginPath && (opts.channels?.sessionStart ?? true)) {
    throw new Error('未找到 @zhiwo/dsh-plugin 构建产物');
  }
  const changes = connect(opts.target, launch, {
    dryRun: false,
    channels: opts.channels,
    home,
    dshPluginPath,
  });
  return withVault(hooks, (vault) => {
    if ((LOCAL_TOOLS as readonly string[]).includes(opts.target) && opts.channels?.capture !== undefined) {
      vault.setClientCapture(opts.target, opts.channels.capture);
    }
    vault.activity({ action: 'connect', detail: `${opts.target} (${changes.length} files)` });
    return {
      ok: true,
      changes,
      connection: inspectConnection(opts.target, hooks.launch ? launch : undefined, { home }),
    };
  });
}

export async function disconnectAgent(hooks: AppRuntimeHooks, target: ConnectTarget) {
  const home = resolveHomeDir(hooks);
  const changes = disconnect(target, { home });
  return withVault(hooks, (vault) => {
    vault.activity({ action: 'connect', detail: `${target} disconnected (${changes.length} files)` });
    return { ok: true, changes };
  });
}

export async function updateAgentPolicy(hooks: AppRuntimeHooks, opts: { client: string; patch: ClientPolicyPatch }) {
  return withVault(hooks, (vault) => vault.setClientPolicy(opts.client, opts.patch));
}

export async function toggleGlobalCapture(hooks: AppRuntimeHooks, opts: { enabled: boolean; project?: string }) {
  return withVault(hooks, (vault) => vault.setCapture(opts.enabled, opts.project));
}

export async function previewAgentContext(
  hooks: AppRuntimeHooks,
  opts: { client: string; cwd?: string; context?: string; task?: string; budgetTokens?: number; usePack?: boolean },
) {
  return withVault(hooks, (vault) => {
    const policy = vault.policy(opts.client);
    const compiled = compileSessionOrPack(vault, policy, {
      cwd: opts.cwd,
      context: opts.context,
      task: opts.task,
      budgetTokens: opts.budgetTokens,
      pack: opts.usePack,
      receipt: false,
    });
    return {
      client: opts.client,
      text: compiled.text,
      ids: compiled.ids,
      dropped: compiled.dropped,
      tokens: estimateTokens(compiled.text),
    };
  });
}

export async function getConnectorOverview(hooks: AppRuntimeHooks) {
  const root = resolveVaultRoot(hooks);
  const tunnel = hooks.tunnelState?.() ?? {
    mode: 'off' as const,
    status: 'stopped' as const,
    tailscaleAvailable: false,
    cloudflaredAvailable: false,
  };
  const prefs = hooks.appPrefs?.() ?? {};
  const syncUrl = typeof prefs.syncUrl === 'string' && prefs.syncUrl.trim() ? prefs.syncUrl.trim().replace(/\/+$/, '') : undefined;
  const localUrl = hooks.localHttpUrl?.();
  const publicBaseUrl = tunnel.publicUrl ?? syncUrl ?? localUrl ?? 'http://127.0.0.1:8787';
  const tokens = hooks.authListTokens?.() ?? withAuth(root, (a) => a.list());

  return {
    localHttpUrl: localUrl,
    publicBaseUrl,
    mcpUrl: `${publicBaseUrl}/mcp`,
    readonlyMcpUrl: `${publicBaseUrl}/mcp/readonly`,
    ingestUrl: `${publicBaseUrl}/v1/ingest`,
    contextUrl: `${publicBaseUrl}/v1/context`,
    approvalCode: hooks.approvalCode?.(),
    pendingRequests: hooks.pendingOAuthRequests?.() ?? [],
    tunnel,
    proxy: hooks.proxyState?.() ?? { running: false },
    hasCloudSyncNode: Boolean(syncUrl),
    syncUrl,
    tokens,
  };
}

export async function createConnectorToken(hooks: AppRuntimeHooks, label: string) {
  if (hooks.authCreatePersonal) return hooks.authCreatePersonal(label);
  return withAuth(resolveVaultRoot(hooks), (a) => a.createPersonal(label));
}

export async function revokeConnectorToken(hooks: AppRuntimeHooks, idOrLabel: string) {
  const count = hooks.authRevoke ? hooks.authRevoke(idOrLabel) : withAuth(resolveVaultRoot(hooks), (a) => a.revoke(idOrLabel));
  return { revoked: count };
}

export function resolveConnectorAuth(
  hooks: AppRuntimeHooks,
  opts: { id: string; decision: 'approve' | 'deny'; label?: string },
) {
  if (!hooks.resolveOAuthRequest) throw new Error('本地 HTTP 服务未托管 OAuth 授权回调');
  return { ok: hooks.resolveOAuthRequest(opts.id, opts.decision, opts.label) };
}

export async function getStaticExportText(
  hooks: AppRuntimeHooks,
  opts: { client?: string; kind: 'instructions' | 'user-md' | 'soul-md' },
) {
  return withVault(hooks, (vault) => {
    const client = opts.client ?? 'export';
    const base = vault.policy(client);
    if (opts.kind === 'soul-md') {
      const policy = {
        ...base,
        spaces: base.spaces.includes('*') || base.spaces.includes('personal') ? ['personal'] : [],
        facets: ['voice', 'preference', 'behavior', 'thinking'].filter((f) => base.facets.includes('*') || base.facets.includes(f)),
      };
      const me = compileMe(vault, policy, { budgetTokens: 3000, tool: 'export', receipt: false });
      return `# 和我相处\n\n这是 Zhiwo 根据我的记录整理的：我说话的方式、希望你怎么回答、做事和想问题的习惯。照这个来；和我当下说的冲突时，以我当下说的为准。\n\n${me.text || '（还没有内容。）'}\n`;
    }
    const maxChars = opts.kind === 'instructions' ? 1500 : 4000;
    let budget = opts.kind === 'instructions' ? 1000 : 3000;
    const render = (b: number) => {
      const me = compileMe(vault, base, { budgetTokens: Math.floor(b * 0.65), receipt: false });
      const ctx = compileContext(vault, base, { budgetTokens: Math.floor(b * 0.35), receipt: false });
      return [me.text, ctx.text].filter(Boolean).join('\n\n');
    };
    let text = render(budget);
    while (text.length > maxChars && budget > 100) {
      budget = Math.floor(budget * 0.7);
      text = render(budget);
    }
    if (opts.kind === 'instructions') {
      return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
    }
    return `# 关于我\n\n${text || '（还没有内容。）'}\n`;
  });
}

// ---------------------------------------------------------------- sources & import

export async function listSources(hooks: AppRuntimeHooks, opts: { client?: string; limit?: number } = {}) {
  return withVault(hooks, (vault) => ({
    items: vault.sources.list({ client: opts.client }).slice(0, opts.limit ?? 100),
    stats: vault.sources.size(),
  }));
}

export async function getSourceDetail(hooks: AppRuntimeHooks, ref: string) {
  return withVault(hooks, (vault) => {
    const found = vault.sources.find(ref);
    if (!found) throw new Error(`没有找到来源 ${ref}`);
    return found;
  });
}

export async function searchSourceTurns(hooks: AppRuntimeHooks, opts: { query: string; client?: string; limit?: number }) {
  return withVault(hooks, (vault) => searchSources(vault, opts.query, {
    client: opts.client,
    limit: opts.limit ?? 20,
    servableOnly: false,
  }));
}

export async function updateSourceFlags(
  hooks: AppRuntimeHooks,
  opts: { ref?: string; client?: string; localOnly?: boolean; share?: boolean; extract?: boolean },
) {
  return withVault(hooks, (vault) => {
    const patch = {
      ...(opts.localOnly !== undefined ? { localOnly: opts.localOnly } : {}),
      ...(opts.share !== undefined ? { visibility: opts.share ? ('agents' as const) : ('derive' as const) } : {}),
      ...(opts.extract !== undefined ? { extract: opts.extract } : {}),
    };
    if (opts.ref) {
      const updated = vault.sources.update(opts.ref, patch);
      if (opts.localOnly !== undefined) {
        vault.activity({ action: 'source-consent', detail: `${updated.client}:${updated.id} → ${opts.localOnly ? 'local-only' : 'allow-cloud'}`, security: !opts.localOnly });
      }
      if (opts.share !== undefined) {
        vault.activity({ action: 'source-visibility', detail: `${updated.client}:${updated.id} → ${updated.visibility}`, security: opts.share });
      }
      return { updated: [updated] };
    }
    if (opts.client) {
      const list = vault.sources.list({ client: opts.client });
      const out = list.map((env) => vault.sources.update(`${env.client}:${env.id}`, patch));
      if (opts.localOnly !== undefined) {
        vault.activity({ action: 'source-consent', detail: `client:${opts.client} (${out.length}) → ${opts.localOnly ? 'local-only' : 'allow-cloud'}`, security: !opts.localOnly });
      }
      return { updated: out };
    }
    throw new Error('ref or client is required');
  });
}

export async function removeSource(hooks: AppRuntimeHooks, ref: string) {
  return withVault(hooks, (vault) => {
    const removed = vault.sources.remove(ref);
    vault.activity({ action: 'source-remove', detail: `${removed.client}:${removed.id}` });
    return { ok: true, removed };
  });
}

export async function previewBackfill(hooks: AppRuntimeHooks, opts: { days?: number; clients?: string[]; project?: string } = {}) {
  const home = resolveHomeDir(hooks);
  const clients: TranscriptClient[] = opts.clients?.length
    ? opts.clients.filter((c): c is LocalTool => isCaptureClient(c))
    : [...TRANSCRIPT_CLIENTS];
  const days = opts.days ?? DEFAULT_BACKFILL_DAYS;
  const since = Date.now() - days * 86_400_000;
  const plan = await planBackfill({ clients, since, project: opts.project, home });
  return {
    sessionsCount: plan.sessions.length,
    empty: plan.empty,
    totals: plan.totals,
    clients,
    days,
  };
}

export async function runBackfillNow(
  hooks: AppRuntimeHooks,
  opts: { days?: number; clients?: string[]; project?: string; localOnly?: boolean; extract?: boolean } = {},
) {
  if (hooks.runBackgroundJob) {
    return hooks.runBackgroundJob('backfill', opts);
  }
  const home = resolveHomeDir(hooks);
  const clients: TranscriptClient[] = opts.clients?.length
    ? opts.clients.filter((c): c is LocalTool => isCaptureClient(c))
    : [...TRANSCRIPT_CLIENTS];
  const since = Date.now() - (opts.days ?? DEFAULT_BACKFILL_DAYS) * 86_400_000;
  const plan = await planBackfill({ clients, since, project: opts.project, home });
  return withVault(hooks, (vault) => runBackfill(vault, plan, { extract: opts.extract, localOnly: opts.localOnly }), 'backfill');
}

export async function previewChatImport(
  hooks: AppRuntimeHooks,
  opts: { filePath: string; from?: ExportFormat | 'muse' | 'meta-ai'; generic?: boolean; me?: string; since?: string },
) {
  void hooks;
  const sinceMs = opts.since ? Date.parse(opts.since) : undefined;
  const generic = Boolean(opts.generic || opts.from === 'muse' || opts.from === 'meta-ai');
  const explicitFrom = opts.from && opts.from !== 'muse' && opts.from !== 'meta-ai' ? opts.from : undefined;
  const [plan, agentDocs] = await Promise.all([
    planChatImport(opts.filePath, {
      generic,
      from: explicitFrom,
      me: opts.me,
      since: sinceMs && Number.isFinite(sinceMs) ? sinceMs : undefined,
    }),
    readAgentDocs(opts.filePath),
  ]);
  return {
    ...plan,
    agentDocs: agentDocs.map((d) => d.name),
  };
}

export async function runChatImportNow(
  hooks: AppRuntimeHooks,
  opts: {
    filePath: string;
    from?: ExportFormat | 'muse' | 'meta-ai';
    generic?: boolean;
    client?: string;
    me?: string;
    since?: string;
    extract?: boolean;
    localOnly?: boolean;
    importAgentDocs?: boolean;
  },
) {
  if (hooks.runBackgroundJob) {
    return hooks.runBackgroundJob('import', opts);
  }
  const sinceMs = opts.since ? Date.parse(opts.since) : undefined;
  const generic = Boolean(opts.generic || opts.from === 'muse' || opts.from === 'meta-ai');
  const explicitFrom = opts.from && opts.from !== 'muse' && opts.from !== 'meta-ai' ? opts.from : undefined;
  const client = opts.client ?? (opts.from === 'meta-ai' ? 'meta-ai' : opts.from === 'muse' ? 'muse' : undefined);
  return withVault(hooks, async (vault) => {
    const res = await runChatImport(vault, opts.filePath, {
      generic,
      from: explicitFrom,
      client,
      me: opts.me,
      extract: opts.extract,
      localOnly: opts.localOnly,
      since: sinceMs && Number.isFinite(sinceMs) ? sinceMs : undefined,
    });
    let docsResult: Awaited<ReturnType<typeof importAgentDocsInVault>> | null = null;
    if (opts.importAgentDocs || opts.from === 'muse') {
      const docs = await readAgentDocs(opts.filePath);
      if (docs.length) {
        docsResult = await importAgentDocsInVault(vault, docs, { client: client ?? 'muse', localOnly: opts.localOnly });
      }
    }
    return { ...res, docsResult };
  }, 'import');
}

export async function scanRuleFiles(hooks: AppRuntimeHooks, opts: { dirPath: string }) {
  void hooks;
  const dirPath = opts.dirPath.trim();
  if (!dirPath || !existsSync(dirPath)) throw new Error(`目录不存在：${opts.dirPath}`);
  return { dirPath, files: discoverRuleFiles(dirPath) };
}

export async function previewMemoryImport(
  hooks: AppRuntimeHooks,
  opts: { source?: ImportSource; rawText?: string; filePath?: string; space?: string; appliesTo?: string[] },
) {
  void hooks;
  const appliesTo = opts.appliesTo?.map((s) => s.trim()).filter(Boolean);
  const path = opts.filePath?.trim();
  if (path) {
    if (!existsSync(path)) throw new Error(`路径不存在：${path}`);
    if (statSync(path).isDirectory()) {
      const files = discoverRuleFiles(path);
      const fileSummaries: { path: string; name: string; source: ImportSource; suggestedSpace: string; appliesTo: string[]; count: number; parsedBy: 'llm' | 'heuristic' }[] = [];
      const drafts: Awaited<ReturnType<typeof parseImport>>['drafts'] = [];
      let totalDrafts = 0;
      let parsedBy: 'llm' | 'heuristic' = 'heuristic';
      for (const f of files) {
        const text = readFileSync(f.path, 'utf8');
        const targetApplies = appliesTo?.length ? appliesTo : f.appliesTo;
        // eslint-disable-next-line no-await-in-loop
        const parsed = await parseImport(f.source, text, undefined, { appliesTo: targetApplies });
        if (parsed.parsedBy === 'llm') parsedBy = 'llm';
        totalDrafts += parsed.drafts.length;
        fileSummaries.push({
          path: f.path,
          name: f.name,
          source: f.source,
          suggestedSpace: opts.space?.trim() || f.suggestedSpace,
          appliesTo: targetApplies,
          count: parsed.drafts.length,
          parsedBy: parsed.parsedBy,
        });
        for (const d of parsed.drafts) {
          if (drafts.length < 60) drafts.push(d);
        }
      }
      return { mode: 'dir' as const, totalDrafts, parsedBy, files: fileSummaries, drafts };
    }
    const text = readFileSync(path, 'utf8');
    const parsed = await parseImport(opts.source ?? 'text', text, undefined, { appliesTo });
    return { mode: 'single' as const, totalDrafts: parsed.drafts.length, parsedBy: parsed.parsedBy, drafts: parsed.drafts };
  }

  const rawText = opts.rawText ?? '';
  if (!rawText.trim()) throw new Error('请输入要导入的记忆/规则文本，或选择文件/目录');
  const parsed = await parseImport(opts.source ?? 'text', rawText, undefined, { appliesTo });
  return { mode: 'single' as const, totalDrafts: parsed.drafts.length, parsedBy: parsed.parsedBy, drafts: parsed.drafts };
}

export async function runMemoryImport(
  hooks: AppRuntimeHooks,
  opts: { source?: ImportSource; rawText?: string; filePath?: string; space?: string; appliesTo?: string[] },
) {
  const appliesTo = opts.appliesTo?.map((s) => s.trim()).filter(Boolean);
  const path = opts.filePath?.trim();
  const explicitSpace = opts.space?.trim();
  if (explicitSpace && !isValidSpace(explicitSpace)) throw new Error(`无效空间名称：${explicitSpace}`);

  return withVault(hooks, async (vault) => {
    const embedder = embedderFromEnv();
    let createdCount = 0;
    let duplicates = 0;
    let held = 0;
    let filesImported = 0;

    if (path && existsSync(path) && statSync(path).isDirectory()) {
      const files = discoverRuleFiles(path);
      for (const f of files) {
        const text = readFileSync(f.path, 'utf8');
        const targetSpace = explicitSpace || f.suggestedSpace;
        const targetApplies = appliesTo?.length ? appliesTo : f.appliesTo;
        // eslint-disable-next-line no-await-in-loop
        const parsed = await parseImport(f.source, text, undefined, { appliesTo: targetApplies });
        if (!parsed.drafts.length) continue;
        // eslint-disable-next-line no-await-in-loop
        const r = await importDrafts(vault, parsed.drafts, { source: f.source, space: targetSpace, embedder, appliesTo: targetApplies });
        createdCount += r.created.length;
        duplicates += r.duplicates;
        held += r.held;
        filesImported += 1;
      }
      vault.activity({ action: 'import', detail: `${path}：扫描 ${filesImported} 个规则文件，新增 ${createdCount} 条，重复 ${duplicates} 条` });
      return { createdCount, duplicates, held, filesImported };
    }

    const body = path ? readFileSync(path, 'utf8') : (opts.rawText ?? '');
    if (!body.trim()) throw new Error('没有可导入的内容');
    const source = opts.source ?? 'text';
    const space = explicitSpace || 'personal';
    const parsed = await parseImport(source, body, undefined, { appliesTo });
    const r = await importDrafts(vault, parsed.drafts, { source, space, embedder, appliesTo });
    createdCount = r.created.length;
    duplicates = r.duplicates;
    held = r.held;
    vault.activity({ action: 'import', detail: `${source}：新增 ${createdCount} 条到 ${space}，重复 ${duplicates} 条` });
    return { createdCount, duplicates, held, filesImported: 1 };
  }, 'import');
}

export async function previewDocImport(
  hooks: AppRuntimeHooks,
  opts: { targetPath: string; from?: DocSourceKind; space?: string; authoredBy?: 'me' | 'team'; me?: string; localOnly?: boolean },
) {
  void hooks;
  const plan = await planDocImport(opts.targetPath, {
    from: opts.from,
    space: opts.space,
    authoredBy: opts.authoredBy,
    me: opts.me,
    localOnly: opts.localOnly,
  });
  return {
    count: plan.docs.length,
    skipped: plan.skipped,
    chars: plan.chars,
    redactions: plan.redactions,
    windows: plan.windows,
    tokens: plan.tokens,
    clients: [...new Set(plan.docs.map((d) => d.client))],
    docs: plan.docs.slice(0, 30).map((d) => ({
      id: d.id,
      relPath: d.relPath,
      client: d.client,
      title: d.title,
      space: d.space,
      fidelity: d.fidelity,
      localOnly: d.localOnly,
      chars: d.chars,
    })),
  };
}

export async function runDocImportNow(
  hooks: AppRuntimeHooks,
  opts: { targetPath: string; from?: DocSourceKind; space?: string; authoredBy?: 'me' | 'team'; me?: string; localOnly?: boolean; extract?: boolean },
) {
  if (opts.space?.trim() && !isValidSpace(opts.space.trim())) throw new Error(`无效空间名称：${opts.space}`);
  if (hooks.runBackgroundJob) {
    return hooks.runBackgroundJob('import-docs', opts);
  }
  return withVault(hooks, (vault) => runDocImport(vault, opts.targetPath, {
    from: opts.from,
    space: opts.space?.trim() || undefined,
    authoredBy: opts.authoredBy,
    me: opts.me,
    localOnly: opts.localOnly,
    extract: opts.extract,
  }), 'import');
}

function maskSecret(val: string | undefined): string {
  if (!val) return '';
  if (val.length <= 6) return '****';
  return `****${val.slice(-4)}`;
}

export async function getFeishuStatus(hooks: AppRuntimeHooks) {
  const root = resolveVaultRoot(hooks);
  const envFile = statePath(root, '.env');
  loadEnvFile(envFile);
  const fileEnv = parseEnvEntries(envFile);
  const cfg = readFeishuConfig(root);
  const appId = fileEnv.get('ZHIWO_FEISHU_APP_ID') || process.env.ZHIWO_FEISHU_APP_ID || cfg.appId || '';
  const appSecret = fileEnv.get('ZHIWO_FEISHU_APP_SECRET') || process.env.ZHIWO_FEISHU_APP_SECRET || '';
  const userToken = fileEnv.get('ZHIWO_FEISHU_USER_TOKEN') || process.env.ZHIWO_FEISHU_USER_TOKEN || '';
  const baseUrl = fileEnv.get('ZHIWO_FEISHU_BASE_URL') || process.env.ZHIWO_FEISHU_BASE_URL || cfg.baseUrl;
  return {
    configured: Boolean(userToken || (appId && appSecret)),
    baseUrl,
    appId,
    hasAppSecret: Boolean(appSecret),
    secretHint: maskSecret(appSecret),
    hasUserToken: Boolean(userToken),
    userTokenHint: maskSecret(userToken),
    wikiSpaces: cfg.wikiSpaces,
    folderTokens: cfg.folderTokens,
    docUrls: cfg.docUrls,
    space: cfg.space,
    authoredBy: cfg.authoredBy,
    me: cfg.me ?? '',
    localOnly: cfg.localOnly,
    extract: cfg.extract,
    cursorCount: Object.keys(cfg.cursors).length,
  };
}

export async function saveFeishuSettings(
  hooks: AppRuntimeHooks,
  input: {
    baseUrl?: string;
    appId?: string;
    appSecret?: string;
    clearAppSecret?: boolean;
    userToken?: string;
    clearUserToken?: boolean;
    wikiSpaces?: string[];
    folderTokens?: string[];
    docUrls?: string[];
    space?: string;
    authoredBy?: 'me' | 'team';
    me?: string;
    localOnly?: boolean;
    extract?: boolean;
    clearCursors?: boolean;
  },
) {
  const root = resolveVaultRoot(hooks);
  if (input.space !== undefined && input.space.trim() && !isValidSpace(input.space.trim())) {
    throw new Error(`无效空间名称：${input.space}`);
  }
  const envUpdates: Record<string, string | undefined> = {};
  if (input.baseUrl !== undefined) envUpdates.ZHIWO_FEISHU_BASE_URL = input.baseUrl.trim();
  if (input.appId !== undefined) envUpdates.ZHIWO_FEISHU_APP_ID = input.appId.trim();
  if (input.clearAppSecret) envUpdates.ZHIWO_FEISHU_APP_SECRET = '';
  else if (input.appSecret?.trim()) envUpdates.ZHIWO_FEISHU_APP_SECRET = input.appSecret.trim();
  if (input.clearUserToken) envUpdates.ZHIWO_FEISHU_USER_TOKEN = '';
  else if (input.userToken?.trim()) envUpdates.ZHIWO_FEISHU_USER_TOKEN = input.userToken.trim();
  if (Object.keys(envUpdates).length) updateEnvFile(root, envUpdates);

  saveFeishuConfig(root, {
    ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl.trim() } : {}),
    ...(input.appId !== undefined ? { appId: input.appId.trim() } : {}),
    ...(input.wikiSpaces !== undefined ? { wikiSpaces: input.wikiSpaces.map((s) => s.trim()).filter(Boolean) } : {}),
    ...(input.folderTokens !== undefined ? { folderTokens: input.folderTokens.map((s) => s.trim()).filter(Boolean) } : {}),
    ...(input.docUrls !== undefined ? { docUrls: input.docUrls.map((s) => s.trim()).filter(Boolean) } : {}),
    ...(input.space !== undefined && input.space.trim() ? { space: input.space.trim() } : {}),
    ...(input.authoredBy !== undefined ? { authoredBy: input.authoredBy } : {}),
    ...(input.me !== undefined ? { me: input.me.trim() || undefined } : {}),
    ...(input.localOnly !== undefined ? { localOnly: input.localOnly } : {}),
    ...(input.extract !== undefined ? { extract: input.extract } : {}),
    ...(input.clearCursors ? { cursors: {} } : {}),
  });
  return getFeishuStatus(hooks);
}

export async function runFeishuSync(hooks: AppRuntimeHooks, opts: { dryRun?: boolean; force?: boolean } = {}) {
  if (!opts.dryRun && hooks.runBackgroundJob) {
    return hooks.runBackgroundJob('feishu-sync', opts);
  }
  return withVault(hooks, (vault) => {
    loadEnvFile(statePath(vault.root, '.env'));
    return syncFeishu(vault, { dryRun: opts.dryRun, force: opts.force, fetchImpl: hooks.fetchImpl });
  }, 'import');
}

export async function getWatchOverview(hooks: AppRuntimeHooks) {
  const root = resolveVaultRoot(hooks);
  const prefs = hooks.appPrefs?.() ?? {};
  const enabled = Boolean(prefs.watchEnabled);
  const customDir = typeof prefs.watchDir === 'string' ? prefs.watchDir.trim() : '';
  const watchDir = customDir || join(resolveHomeDir(hooks), 'Downloads');
  const dirExists = existsSync(watchDir);
  const state = WatchState.for(root);
  const pendingExports = dirExists
    ? findExports(watchDir, { seen: (p, stamp) => !state.isNew({ path: p, stamp }) })
      .filter((e) => e.kinds.length > 0)
      .map((e) => ({ path: e.path, kinds: e.kinds }))
    : [];
  return { enabled, watchDir, exists: dirExists, pendingExports };
}

export async function configureExportWatch(hooks: AppRuntimeHooks, opts: { enabled: boolean; watchDir?: string }) {
  hooks.saveAppPrefs?.({
    watchEnabled: opts.enabled,
    ...(opts.watchDir !== undefined ? { watchDir: opts.watchDir.trim() } : {}),
  });
  hooks.reconfigureExportWatcher?.();
  return getWatchOverview(hooks);
}

export async function runExportWatchNow(hooks: AppRuntimeHooks, opts: { dir?: string; localOnly?: boolean } = {}) {
  const prefs = hooks.appPrefs?.() ?? {};
  const watchDir = opts.dir?.trim()
    || (typeof prefs.watchDir === 'string' ? prefs.watchDir.trim() : '')
    || join(resolveHomeDir(hooks), 'Downloads');
  if (hooks.runBackgroundJob) {
    return hooks.runBackgroundJob('watch-scan', { dir: watchDir, localOnly: opts.localOnly });
  }
  return withVault(hooks, async (vault) => {
    if (!existsSync(watchDir)) return { scanned: 0, importedConversations: 0, failed: [] as { path: string; error: string }[] };
    const state = WatchState.for(vault.root);
    let scanned = 0;
    let importedConversations = 0;
    const failed: { path: string; error: string }[] = [];
    for (const e of findExports(watchDir, { seen: (p, stamp) => !state.isNew({ path: p, stamp }) })) {
      if (!e.kinds.length) { state.mark(e); continue; }
      scanned += 1;
      try {
        // eslint-disable-next-line no-await-in-loop
        const r = await runChatImport(vault, e.path, { localOnly: opts.localOnly });
        importedConversations += r.results.filter((x) => x.created || x.added || x.grew).length;
      } catch (err) {
        failed.push({ path: e.path, error: (err as Error).message });
      }
      state.mark(e);
    }
    return { scanned, importedConversations, failed };
  }, 'import');
}

export async function previewInternalizeNow(hooks: AppRuntimeHooks, opts: { budgetTokens?: number; minScore?: number; clients?: string[] } = {}) {
  return withVault(hooks, (vault) => planInternalize(vault, opts));
}

export async function runInternalizeNow(hooks: AppRuntimeHooks, opts: { budgetTokens?: number; minScore?: number; clients?: string[]; force?: boolean } = {}) {
  if (hooks.runBackgroundJob) {
    return hooks.runBackgroundJob('internalize', opts);
  }
  return withVault(hooks, (vault) => internalize(vault, { ...opts, embedder: embedderFromEnv() }));
}
