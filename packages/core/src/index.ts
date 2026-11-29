/**
 * The public surface of @zhiwo/core, by name. A function, constant or class is listed here only while
 * another package or a script uses it (test/architecture.test.ts checks); everything else is internal and
 * may change freely — tests import internals from the module itself. Types are all public: option and
 * result types are part of the signatures of what is listed.
 */
export { DEFAULT_BACKFILL_DAYS, planBackfill, runBackfill } from './backfill.js';
export type * from './backfill.js';
export { captureEvent, drainCaptureQueue, enqueueCapture, failedCaptures, isCaptureClient, pendingCaptures, spaceForCwd } from './capture.js';
export type * from './capture.js';
export { compileContext, compileMe, compileSession } from './compile.js';
export type * from './compile.js';
export { captureConfigAt, captureOffByEnv } from './config.js';
export type * from './config.js';
export {
  TARGETS, connect, detectTools, disconnect, inspectConnection, installedTargets, quoteArg, upsertCodexToml,
} from './connect.js';
export type * from './connect.js';
export { applyCompact, planCompact } from './compact.js';
export type * from './compact.js';
export {
  applyProposedNow, compileSessionOrPack, compileTaskPack, proposeNow, readProposedNow,
} from './context-pack.js';
export type * from './context-pack.js';
export { DATA_NOTICE, canServe, deliver, estimateTokens, policyCovers, policyCoversSpace, renderItem } from './delivery.js';
export type * from './delivery.js';
export { checkHealth, repairHealth } from './doctor.js';
export type * from './doctor.js';
export { ENTITY_KINDS, EntityStore, entityPage, suggestEntities, writeEntityPage } from './entities.js';
export type * from './entities.js';
export { importAgentDocsInVault, planChatImport, readAgentDocs, runChatImport } from './exports.js';
export type * from './exports.js';
export { discoverRuleFiles, extract, importDrafts, parseImport } from './extract.js';
export type * from './extract.js';
export { planDocImport, readFeishuConfig, runDocImport, saveFeishuConfig, syncFeishu } from './feishu.js';
export type * from './feishu.js';
export { applyBatchForget, getLastBatchSummary, planBatchForget, undoLastBatch } from './govern.js';
export type * from './govern.js';
export { BUILTIN_TRUSTED, permissionsOf, scanMemoryText } from './guard.js';
export type * from './guard.js';
export type * from './history.js';
export type * from './index-db.js';
export { compileJournalDay, listJournalDays, writeJournalViews } from './journal.js';
export type * from './journal.js';
export { consolidateEntities, internalize, planInternalize } from './internalize.js';
export type * from './internalize.js';
export { dshTranscriptFile, dshTranscriptsPath, statePath } from './layout.js';
export type * from './lib/contradictionGuards.js';
export { embedConfigFromEnv, embedderFromEnv } from './lib/embedClient.js';
export type * from './lib/embedClient.js';
export { LLM_CONFIG, LlmNotConfiguredError, completeJSON, isLlmConfigured, isLlmLocal, streamChat } from './lib/llmClient.js';
export type * from './lib/llmClient.js';
export { sanitizeQuery } from './lib/querySanitizer.js';
export type * from './lib/querySanitizer.js';
export { confidence, isDeliverable, standing } from './lifecycle.js';
export type * from './lifecycle.js';
export { tryLock } from './lock.js';
export type * from './lock.js';
export { OpsStore, hasPendingWork, pipelineStatus, processSources } from './pipeline.js';
export type * from './pipeline.js';
export { defaultSpaceFor, projectFromSlug, resolveProject, slugify } from './project.js';
export type * from './project.js';
export { recall } from './recall.js';
export type * from './recall.js';
export { redact } from './redact.js';
export type * from './redact.js';
export { VectorCache, embedText, ensureEmbedded, rememberSemantic } from './semantic.js';
export type * from './semantic.js';
export { SkillStore, importSkillDir } from './skills.js';
export type * from './skills.js';
export type * from './sources.js';
export { openDatabase } from './sqlite.js';
export type * from './sqlite.js';
export { applySyncBundle, collectSyncBundle, syncWithRemote } from './sync.js';
export type * from './sync.js';
export { READ_TOOLS, parseAsOf, readReceipts, readsByClient, recallAsOf, searchSources, timeline, whenOf } from './time.js';
export type * from './time.js';
export { CONNECT_TARGETS, LOCAL_TOOLS, toolHome } from './tools.js';
export type * from './tools.js';
export { TRANSCRIPT_CLIENTS } from './transcripts.js';
export type * from './transcripts.js';
export { BASES, FACETS, KINDS, PROFICIENCIES, SELF_FACETS, VISIBILITIES, isBasis, isFacet, isKind, isProficiency, isValidSpace } from './types.js';
export type * from './types.js';
export { Vault, defaultHome, loadEnvFile, parseEnvEntries, updateEnvFile } from './vault.js';
export type * from './vault.js';
export { acceptVoiceSamples, analyzeVoice, compileWriteLikeMe, listVoiceContexts, writeVoiceCard, writeVoicePage } from './voice.js';
export type * from './voice.js';
export { WatchState, findExports } from './watch.js';
export type * from './watch.js';
export type * from './zip.js';
