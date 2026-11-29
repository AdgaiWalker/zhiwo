import { listAppChats, getAppChat, streamAppChat } from './chat.js';
import {
  applyAgentConnect, configureExportWatch, createConnectorToken, disconnectAgent, getAgentsOverview,
  getConnectorOverview, getFeishuStatus, getSourceDetail, getStaticExportText, getWatchOverview, listSources,
  previewAgentConnect, previewAgentContext, previewBackfill, previewChatImport, previewDocImport,
  previewInternalizeNow, previewMemoryImport, removeSource, resolveConnectorAuth, revokeConnectorToken,
  runBackfillNow, runChatImportNow, runDocImportNow, runExportWatchNow, runFeishuSync, runInternalizeNow,
  runMemoryImport, saveFeishuSettings, scanRuleFiles, searchSourceTurns, toggleGlobalCapture, updateAgentPolicy,
  updateSourceFlags,
} from './connections.js';
import {
  actGovernance, exportObservabilityLogs, getGovernance, getObservability, getPulse,
  previewBatchForget, remediateReceipt, retryFailedCaptures, runBatchForget,
} from './governance.js';
import {
  acceptVoiceCardSamples, createMemory, exportJournalFiles, forgetMemory, generateVoiceCard, getEntityDetail,
  getJournalOverview, getMemoryDetail, getPortrait, listSpaces, pinMemory, queryMemories, removeUserSkill,
  runConsolidateEntities, saveDoc, saveEntity, saveUserSkill, undoMemory, updateMemory,
} from './memories.js';
import {
  getSettings, runVaultSync, saveAppPreferences, saveModelSettings, switchVaultRoot, testModelConnection,
} from './settings.js';
import type { AppRuntimeHooks } from './types.js';

export type * from './types.js';

/** Build the bound transport-agnostic Desktop App API facade around runtime hooks. */
export function createAppApi(hooks: AppRuntimeHooks = {}) {
  return {
    getPulse: () => getPulse(hooks),
    getGovernance: () => getGovernance(hooks),
    actGovernance: (req: Parameters<typeof actGovernance>[1]) => actGovernance(hooks, req),
    previewBatchForget: (filter: Parameters<typeof previewBatchForget>[1]) => previewBatchForget(hooks, filter),
    runBatchForget: (input: Parameters<typeof runBatchForget>[1]) => runBatchForget(hooks, input),
    getObservability: (opts?: Parameters<typeof getObservability>[1]) => getObservability(hooks, opts),
    remediateReceipt: (opts: Parameters<typeof remediateReceipt>[1]) => remediateReceipt(hooks, opts),
    retryFailedCaptures: (opts?: Parameters<typeof retryFailedCaptures>[1]) => retryFailedCaptures(hooks, opts),
    exportObservabilityLogs: (opts: Parameters<typeof exportObservabilityLogs>[1]) => exportObservabilityLogs(hooks, opts),

    listSpaces: () => listSpaces(hooks),
    queryMemories: (input?: Parameters<typeof queryMemories>[1]) => queryMemories(hooks, input),
    getMemoryDetail: (id: string) => getMemoryDetail(hooks, id),
    createMemory: (input: Parameters<typeof createMemory>[1]) => createMemory(hooks, input),
    updateMemory: ({ id, ...patch }: { id: string } & Parameters<typeof updateMemory>[2]) => updateMemory(hooks, id, patch),
    pinMemory: (opts: Parameters<typeof pinMemory>[1]) => pinMemory(hooks, opts),
    undoMemory: (opts: Parameters<typeof undoMemory>[1]) => undoMemory(hooks, opts),
    forgetMemory: (opts: Parameters<typeof forgetMemory>[1]) => forgetMemory(hooks, opts),
    getPortrait: (opts?: Parameters<typeof getPortrait>[1]) => getPortrait(hooks, opts),
    saveDoc: (opts: Parameters<typeof saveDoc>[1]) => saveDoc(hooks, opts),
    getEntityDetail: (name: string) => getEntityDetail(hooks, name),
    saveEntity: (input: Parameters<typeof saveEntity>[1]) => saveEntity(hooks, input),
    runConsolidateEntities: (opts?: Parameters<typeof runConsolidateEntities>[1]) => runConsolidateEntities(hooks, opts),
    generateVoiceCard: (opts?: Parameters<typeof generateVoiceCard>[1]) => generateVoiceCard(hooks, opts),
    acceptVoiceCardSamples: (samples: Parameters<typeof acceptVoiceCardSamples>[1]) => acceptVoiceCardSamples(hooks, samples),
    getJournalOverview: (opts?: Parameters<typeof getJournalOverview>[1]) => getJournalOverview(hooks, opts),
    exportJournalFiles: (opts?: Parameters<typeof exportJournalFiles>[1]) => exportJournalFiles(hooks, opts),
    saveUserSkill: (markdown: string) => saveUserSkill(hooks, markdown),
    removeUserSkill: (slug: string) => removeUserSkill(hooks, slug),

    getAgentsOverview: () => getAgentsOverview(hooks),
    previewAgentConnect: (opts: Parameters<typeof previewAgentConnect>[1]) => previewAgentConnect(hooks, opts),
    applyAgentConnect: (opts: Parameters<typeof applyAgentConnect>[1]) => applyAgentConnect(hooks, opts),
    disconnectAgent: (target: Parameters<typeof disconnectAgent>[1]) => disconnectAgent(hooks, target),
    updateAgentPolicy: (opts: Parameters<typeof updateAgentPolicy>[1]) => updateAgentPolicy(hooks, opts),
    toggleGlobalCapture: (opts: Parameters<typeof toggleGlobalCapture>[1]) => toggleGlobalCapture(hooks, opts),
    previewAgentContext: (opts: Parameters<typeof previewAgentContext>[1]) => previewAgentContext(hooks, opts),
    getConnectorOverview: () => getConnectorOverview(hooks),
    createConnectorToken: (label: string) => createConnectorToken(hooks, label),
    revokeConnectorToken: (idOrLabel: string) => revokeConnectorToken(hooks, idOrLabel),
    resolveConnectorAuth: (opts: Parameters<typeof resolveConnectorAuth>[1]) => resolveConnectorAuth(hooks, opts),
    getStaticExportText: (opts: Parameters<typeof getStaticExportText>[1]) => getStaticExportText(hooks, opts),
    configureTunnel: (opts: Parameters<NonNullable<AppRuntimeHooks['configureTunnel']>>[0]) => {
      if (!hooks.configureTunnel) throw new Error('仅桌面应用支持托管公网隧道');
      return hooks.configureTunnel(opts);
    },
    configureProxy: (opts: Parameters<NonNullable<AppRuntimeHooks['configureProxy']>>[0]) => {
      if (!hooks.configureProxy) throw new Error('仅桌面应用支持启动日志代理');
      return hooks.configureProxy(opts);
    },
    listSources: (opts?: Parameters<typeof listSources>[1]) => listSources(hooks, opts),
    getSourceDetail: (ref: string) => getSourceDetail(hooks, ref),
    searchSourceTurns: (opts: Parameters<typeof searchSourceTurns>[1]) => searchSourceTurns(hooks, opts),
    updateSourceFlags: (opts: Parameters<typeof updateSourceFlags>[1]) => updateSourceFlags(hooks, opts),
    removeSource: (ref: string) => removeSource(hooks, ref),
    previewBackfill: (opts?: Parameters<typeof previewBackfill>[1]) => previewBackfill(hooks, opts),
    runBackfillNow: (opts?: Parameters<typeof runBackfillNow>[1]) => runBackfillNow(hooks, opts),
    previewChatImport: (opts: Parameters<typeof previewChatImport>[1]) => previewChatImport(hooks, opts),
    runChatImportNow: (opts: Parameters<typeof runChatImportNow>[1]) => runChatImportNow(hooks, opts),
    scanRuleFiles: (opts: Parameters<typeof scanRuleFiles>[1]) => scanRuleFiles(hooks, opts),
    previewMemoryImport: (opts: Parameters<typeof previewMemoryImport>[1]) => previewMemoryImport(hooks, opts),
    runMemoryImport: (opts: Parameters<typeof runMemoryImport>[1]) => runMemoryImport(hooks, opts),
    previewDocImport: (opts: Parameters<typeof previewDocImport>[1]) => previewDocImport(hooks, opts),
    runDocImportNow: (opts: Parameters<typeof runDocImportNow>[1]) => runDocImportNow(hooks, opts),
    getFeishuStatus: () => getFeishuStatus(hooks),
    saveFeishuSettings: (opts: Parameters<typeof saveFeishuSettings>[1]) => saveFeishuSettings(hooks, opts),
    runFeishuSync: (opts?: Parameters<typeof runFeishuSync>[1]) => runFeishuSync(hooks, opts),
    getWatchOverview: () => getWatchOverview(hooks),
    configureExportWatch: (opts: Parameters<typeof configureExportWatch>[1]) => configureExportWatch(hooks, opts),
    runExportWatchNow: (opts?: Parameters<typeof runExportWatchNow>[1]) => runExportWatchNow(hooks, opts),
    previewInternalizeNow: (opts?: Parameters<typeof previewInternalizeNow>[1]) => previewInternalizeNow(hooks, opts),
    runInternalizeNow: (opts?: Parameters<typeof runInternalizeNow>[1]) => runInternalizeNow(hooks, opts),

    listAppChats: () => listAppChats(hooks),
    getAppChat: (id: string) => getAppChat(hooks, id),
    streamAppChat: (opts: Parameters<typeof streamAppChat>[1], onDelta?: (delta: string) => void) => streamAppChat(hooks, opts, onDelta),

    getSettings: () => getSettings(hooks),
    saveModelSettings: (input: Parameters<typeof saveModelSettings>[1]) => saveModelSettings(hooks, input),
    testModelConnection: (opts: Parameters<typeof testModelConnection>[1]) => testModelConnection(hooks, opts),
    saveAppPreferences: (patch: Record<string, unknown>) => saveAppPreferences(hooks, patch),
    runVaultSync: (opts?: Parameters<typeof runVaultSync>[1]) => runVaultSync(hooks, opts),
    switchVaultRoot: (opts: Parameters<typeof switchVaultRoot>[1]) => switchVaultRoot(hooks, opts),
    installCliSymlink: () => hooks.installCliSymlink?.() ?? { ok: false, error: '仅桌面应用支持自动创建命令软链' },
    openVaultFolder: () => hooks.openVaultFolder?.() ?? false,
  };
}

export type AppApi = ReturnType<typeof createAppApi>;
export type AppAction = keyof AppApi;

/** Dispatch one named RPC action from IPC or HTTP adapters without exposing dynamic arbitrary code. */
export async function dispatchAppAction(api: AppApi, action: AppAction, payload?: unknown): Promise<unknown> {
  const fn = api[action];
  if (typeof fn !== 'function') throw new Error(`unknown action: ${String(action)}`);
  return (fn as (arg?: unknown) => Promise<unknown> | unknown)(payload);
}
