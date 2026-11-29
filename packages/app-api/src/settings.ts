import { join } from 'node:path';
import {
  LLM_CONFIG, Vault, checkHealth, completeJSON, embedConfigFromEnv, embedderFromEnv,
  isLlmConfigured, isLlmLocal, loadEnvFile, statePath, syncWithRemote,
} from '@zhiwo/core';
import { parseEnvEntries, resolveVaultRoot, updateEnvFile, withVault } from './context.js';
import type { AppRuntimeHooks } from './types.js';

function maskKey(val: string | undefined): string {
  if (!val) return '';
  if (val.length <= 6) return '****';
  return `****${val.slice(-4)}`;
}

export async function getSettings(hooks: AppRuntimeHooks) {
  const root = resolveVaultRoot(hooks);
  loadEnvFile(statePath(root, '.env'));
  const fileEnv = parseEnvEntries(statePath(root, '.env'));
  const llmProvider = LLM_CONFIG.provider;
  const rawLlmKey = fileEnv.get('ZHIWO_LLM_API_KEY') || (llmProvider ? LLM_CONFIG.apiKey(llmProvider) : '');
  const embedCfg = embedConfigFromEnv();
  const rawEmbedKey = fileEnv.get('ZHIWO_EMBED_API_KEY') || embedCfg?.apiKey || '';
  const prefs = hooks.appPrefs?.() ?? {};

  const health = await withVault(hooks, (vault) => ({
    report: checkHealth(vault),
    captureConfig: vault.captureConfig(),
  })).catch(() => null);

  return {
    vaultRoot: root,
    prefs,
    health,
    llm: {
      configured: isLlmConfigured(),
      local: isLlmLocal(),
      provider: llmProvider || fileEnv.get('ZHIWO_LLM_PROVIDER') || '',
      model: LLM_CONFIG.model || fileEnv.get('ZHIWO_LLM_MODEL') || '',
      baseUrl: LLM_CONFIG.baseUrl || fileEnv.get('ZHIWO_LLM_BASE_URL') || '',
      noJsonMode: LLM_CONFIG.noJsonMode,
      maxTokens: LLM_CONFIG.minMaxTokens || '',
      hasKey: Boolean(rawLlmKey),
      keyHint: maskKey(rawLlmKey),
    },
    embed: {
      configured: Boolean(embedCfg),
      model: embedCfg?.model || fileEnv.get('ZHIWO_EMBED_MODEL') || 'text-embedding-3-small',
      baseUrl: embedCfg?.baseUrl || fileEnv.get('ZHIWO_EMBED_BASE_URL') || '',
      dimensions: embedCfg?.dimensions ?? '',
      hasKey: Boolean(rawEmbedKey),
      keyHint: maskKey(rawEmbedKey),
    },
    sync: {
      url: typeof prefs.syncUrl === 'string' ? prefs.syncUrl : '',
      hasToken: Boolean(typeof prefs.syncToken === 'string' && prefs.syncToken.trim()),
      tokenHint: maskKey(typeof prefs.syncToken === 'string' ? prefs.syncToken : ''),
      includeSources: Boolean(prefs.syncIncludeSources),
    },
  };
}

export interface ModelSettingsInput {
  llm?: {
    provider?: string;
    apiKey?: string;
    model?: string;
    baseUrl?: string;
    noJsonMode?: boolean;
    maxTokens?: string;
    clearKey?: boolean;
  };
  embed?: {
    apiKey?: string;
    baseUrl?: string;
    model?: string;
    dimensions?: string;
    clearKey?: boolean;
  };
}

export async function saveModelSettings(hooks: AppRuntimeHooks, input: ModelSettingsInput) {
  const root = resolveVaultRoot(hooks);
  const updates: Record<string, string | undefined> = {};
  if (input.llm) {
    if (input.llm.provider !== undefined) updates.ZHIWO_LLM_PROVIDER = input.llm.provider.trim();
    if (input.llm.model !== undefined) updates.ZHIWO_LLM_MODEL = input.llm.model.trim();
    if (input.llm.baseUrl !== undefined) updates.ZHIWO_LLM_BASE_URL = input.llm.baseUrl.trim();
    if (input.llm.noJsonMode !== undefined) updates.ZHIWO_LLM_NO_JSON_MODE = input.llm.noJsonMode ? '1' : '';
    if (input.llm.maxTokens !== undefined) updates.ZHIWO_LLM_MAX_TOKENS = input.llm.maxTokens.trim();
    if (input.llm.clearKey) updates.ZHIWO_LLM_API_KEY = '';
    else if (input.llm.apiKey?.trim()) updates.ZHIWO_LLM_API_KEY = input.llm.apiKey.trim();
  }
  if (input.embed) {
    if (input.embed.baseUrl !== undefined) updates.ZHIWO_EMBED_BASE_URL = input.embed.baseUrl.trim();
    if (input.embed.model !== undefined) updates.ZHIWO_EMBED_MODEL = input.embed.model.trim();
    if (input.embed.dimensions !== undefined) updates.ZHIWO_EMBED_DIMENSIONS = input.embed.dimensions.trim();
    if (input.embed.clearKey) updates.ZHIWO_EMBED_API_KEY = '';
    else if (input.embed.apiKey?.trim()) updates.ZHIWO_EMBED_API_KEY = input.embed.apiKey.trim();
  }
  updateEnvFile(root, updates);
  return getSettings(hooks);
}

export async function testModelConnection(hooks: AppRuntimeHooks, opts: { kind: 'llm' | 'embed' }) {
  const started = Date.now();
  if (opts.kind === 'llm') {
    const out = await completeJSON('请只回复严格 JSON 对象：{"ok":true}', {
      maxTokens: 128,
      timeoutMs: 15_000,
      fetchImpl: hooks.fetchImpl,
    });
    return {
      ok: true,
      kind: 'llm' as const,
      provider: LLM_CONFIG.provider,
      model: LLM_CONFIG.model || 'default',
      latencyMs: Date.now() - started,
      sample: out,
    };
  }
  const embedder = embedderFromEnv();
  if (!embedder) throw new Error('尚未配置嵌入模型');
  const vecs = await embedder.embed(['知我连接测试']);
  return {
    ok: true,
    kind: 'embed' as const,
    embedderId: embedder.id,
    dimensions: vecs[0]?.length ?? 0,
    latencyMs: Date.now() - started,
  };
}

export async function saveAppPreferences(hooks: AppRuntimeHooks, patch: Record<string, unknown>) {
  if (!hooks.saveAppPrefs) return patch;
  return hooks.saveAppPrefs(patch);
}

export async function runVaultSync(
  hooks: AppRuntimeHooks,
  opts: { url?: string; token?: string; pull?: boolean; push?: boolean; includeSources?: boolean; dryRun?: boolean } = {},
) {
  if (!opts.dryRun && hooks.runBackgroundJob) {
    return hooks.runBackgroundJob('sync', opts);
  }
  const prefs = hooks.appPrefs?.() ?? {};
  const url = (opts.url?.trim() || (typeof prefs.syncUrl === 'string' ? prefs.syncUrl.trim() : '')).replace(/\/+$/, '');
  const token = opts.token?.trim() || (typeof prefs.syncToken === 'string' ? prefs.syncToken.trim() : '');
  if (!url || !token) throw new Error('请先配置远端 zhiwo serve 地址与 Bearer token');
  return withVault(hooks, (vault) => syncWithRemote(vault, {
    url,
    token,
    direction: (opts.pull ?? true) && (opts.push ?? true) ? 'both' : opts.pull ? 'pull' : 'push',
    includeSources: opts.includeSources ?? Boolean(prefs.syncIncludeSources),
    dryRun: opts.dryRun,
    fetchImpl: hooks.fetchImpl,
  }));
}

export async function switchVaultRoot(hooks: AppRuntimeHooks, opts: { root: string; createIfMissing?: boolean }) {
  if (opts.createIfMissing && !Vault.exists(opts.root)) {
    Vault.init(opts.root);
  }
  if (!Vault.exists(opts.root)) {
    throw new Error(`目录 ${opts.root} 下没有 Zhiwo 资料库（没有 config.json）`);
  }
  if (hooks.setVaultRoot) await hooks.setVaultRoot(opts.root, opts.createIfMissing);
  return { ok: true, vaultRoot: join(opts.root) };
}
