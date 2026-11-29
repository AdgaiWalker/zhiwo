import {
  BUILTIN_TRUSTED, CONNECT_TARGETS, DEFAULT_BACKFILL_DAYS, LOCAL_TOOLS, TRANSCRIPT_CLIENTS,
  compileContext, compileMe, compileSessionOrPack, connect, detectTools, disconnect, embedderFromEnv,
  estimateTokens, inspectConnection, internalize, isCaptureClient, planBackfill, planChatImport,
  planInternalize, readsByClient, runBackfill, runChatImport, searchSources,
  type ClientPolicyPatch, type ConnectChannels, type ConnectTarget, type LocalTool, type TranscriptClient,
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

export async function previewChatImport(hooks: AppRuntimeHooks, opts: { filePath: string; generic?: boolean; me?: string; since?: string }) {
  void hooks;
  const sinceMs = opts.since ? Date.parse(opts.since) : undefined;
  return planChatImport(opts.filePath, {
    generic: opts.generic,
    me: opts.me,
    since: sinceMs && Number.isFinite(sinceMs) ? sinceMs : undefined,
  });
}

export async function runChatImportNow(
  hooks: AppRuntimeHooks,
  opts: { filePath: string; generic?: boolean; client?: string; me?: string; since?: string; extract?: boolean; localOnly?: boolean },
) {
  if (hooks.runBackgroundJob) {
    return hooks.runBackgroundJob('import', opts);
  }
  const sinceMs = opts.since ? Date.parse(opts.since) : undefined;
  return withVault(hooks, (vault) => runChatImport(vault, opts.filePath, {
    generic: opts.generic,
    client: opts.client,
    me: opts.me,
    extract: opts.extract,
    localOnly: opts.localOnly,
    since: sinceMs && Number.isFinite(sinceMs) ? sinceMs : undefined,
  }), 'import');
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
