import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { failedCaptures, pendingCaptures } from './capture.js';
import { configPath } from './config.js';
import { statePath } from './layout.js';
import { embedConfigFromEnv } from './lib/embedClient.js';
import { isLlmConfigured } from './lib/llmClient.js';
import { isGuessedTrait, standing, traitEstablished } from './lifecycle.js';
import { pipelineStatus } from './pipeline.js';
import { VectorCache } from './semantic.js';
import type { Item } from './types.js';
import type { Vault } from './vault.js';

/**
 * Health check (roadmap C6): what is wrong or worth attention in a vault,
 * without changing anything. `repairHealth` applies only fixes that cannot
 * lose information.
 */

export type Severity = 'error' | 'warn' | 'info';

export interface HealthFinding {
  severity: Severity;
  area: 'records' | 'links' | 'pipeline' | 'capture' | 'models' | 'config';
  message: string;
  /** What to do about it (a command, usually). */
  hint?: string;
  /** Record ids involved, when there are any. */
  ids?: string[];
  /** `repairHealth` can fix this one by itself. */
  fixable?: boolean;
}

export interface HealthReport {
  findings: HealthFinding[];
  counts: { active: number; hypotheses: number; held: number; superseded: number; fading: number; traits: number };
}

const DAY = 86_400_000;
const STALE_HYPOTHESIS_DAYS = 60;

const fingerprint = (s: string) => s.toLowerCase().replace(/[\s\p{P}]+/gu, '');

export function checkHealth(vault: Vault, opts: { now?: Date } = {}): HealthReport {
  const now = opts.now ?? new Date();
  const findings: HealthFinding[] = [];
  const all = vault.list({ statuses: ['active', 'hypothesis', 'superseded', 'retracted', 'forgotten'], limit: 1_000_000 }).map((h) => h.item);
  const byId = new Map(all.map((i) => [i.id, i]));
  const live = all.filter((i) => i.status === 'active' || i.status === 'hypothesis');
  const counts = {
    active: all.filter((i) => i.status === 'active').length,
    hypotheses: all.filter((i) => i.status === 'hypothesis' && !i.heldFor).length,
    held: live.filter((i) => i.heldFor).length,
    superseded: all.filter((i) => i.status === 'superseded').length,
    fading: all.filter((i) => standing(i, now) === 'fading').length,
    traits: live.filter((i) => i.kind === 'trait').length,
  };

  // ---------------------------------------------------------------- records
  if (counts.held) findings.push({ severity: 'warn', area: 'records', message: `${counts.held} 条记录被扣住，等你放行`, hint: 'zhiwo inbox' });
  const stale = live.filter((i) => i.status === 'hypothesis' && !i.heldFor && now.getTime() - Date.parse(i.created) > STALE_HYPOTHESIS_DAYS * DAY);
  if (stale.length) {
    findings.push({ severity: 'info', area: 'records', message: `${stale.length} 条假设超过 ${STALE_HYPOTHESIS_DAYS} 天没有被确认或佐证`, hint: 'zhiwo inbox，确认或 retract', ids: stale.map((i) => i.id) });
  }
  const conflicted = live.filter((i) => i.conflicts.length);
  if (conflicted.length) findings.push({ severity: 'warn', area: 'records', message: `${conflicted.length} 条记录有未解决的冲突`, hint: 'zhiwo inbox', ids: conflicted.map((i) => i.id) });
  const review = live.filter((i) => i.needsReview);
  if (review.length) findings.push({ severity: 'warn', area: 'records', message: `${review.length} 条记录的依据变了，待复核`, hint: 'zhiwo inbox', ids: review.map((i) => i.id) });
  if (counts.fading) findings.push({ severity: 'info', area: 'records', message: `${counts.fading} 条记录久未佐证，正在变淡（仍会给 AI，但标注了）`, hint: '还成立的用 zhiwo confirm <id>' });

  // Active guessed traits that do not meet the spread rule (promoted before the rule existed).
  const weakTraits = live.filter((i) => i.status === 'active' && isGuessedTrait(i) && !i.confirmedAt && !traitEstablished(i));
  if (weakTraits.length) {
    findings.push({ severity: 'warn', area: 'records', message: `${weakTraits.length} 个特征已生效，但依据不够（不到 3 段对话或 2 个月）`, hint: 'zhiwo doctor --fix 把它们标为待复核', ids: weakTraits.map((i) => i.id), fixable: true });
  }

  // Exact duplicates among live records of one scope and visibility.
  const seen = new Map<string, Item>();
  const dupes: string[] = [];
  for (const i of live) {
    const key = `${i.space}|${i.facet}|${i.visibility}|${fingerprint(i.body)}`;
    if (seen.has(key)) dupes.push(i.id); else seen.set(key, i);
  }
  if (dupes.length) findings.push({ severity: 'info', area: 'records', message: `${dupes.length} 条记录和同一空间里的另一条文字完全相同`, hint: '运行 zhiwo compact --apply 去重，或保留一条后 zhiwo forget', ids: dupes });

  // Stale or pending `now.md` working set.
  const proposedNow = statePath(vault.root, 'now.proposed.md');
  if (existsSync(proposedNow)) {
    findings.push({ severity: 'info', area: 'records', message: '有一份待应用的 now.md 工作集草案', hint: 'zhiwo now 查看原文件，zhiwo now --apply 应用草案' });
  } else {
    const recentSince = new Date(now.getTime() - 14 * DAY).toISOString();
    const hasRecentActive = live.some((i) => i.status === 'active' && !i.heldFor && i.updated >= recentSince);
    if (hasRecentActive) {
      const nowPath = join(vault.root, 'now.md');
      const nowBody = vault.readDoc('now').replace(/^#.*$/gm, '').trim();
      let nowAgeOk = true;
      try { nowAgeOk = statSync(nowPath).mtimeMs >= now.getTime() - 14 * DAY; } catch { nowAgeOk = false; }
      if (!nowBody || !nowAgeOk) {
        findings.push({ severity: 'info', area: 'records', message: 'now.md 已超过 14 天未更新或还是空的，但近期有新的活跃记录', hint: 'zhiwo now --propose 生成工作集更新草案' });
      }
    }
  }

  // ---------------------------------------------------------------- links
  const broken: string[] = [];
  const oneSided: string[] = [];
  for (const i of all) {
    if (i.supersedes && !byId.has(i.supersedes)) broken.push(i.id);
    if (i.supersededBy) {
      const next = byId.get(i.supersededBy);
      if (!next) broken.push(i.id);
      else if (next.supersedes !== i.id) oneSided.push(i.id);
    }
    if (i.status === 'superseded' && !i.supersededBy) oneSided.push(i.id);
  }
  if (broken.length) findings.push({ severity: 'error', area: 'links', message: `${broken.length} 条记录的替代关系指向不存在的记录（文件被手动删了？）`, hint: 'zhiwo history <id> 查看，必要时 zhiwo undo', ids: [...new Set(broken)] });
  if (oneSided.length) findings.push({ severity: 'warn', area: 'links', message: `${oneSided.length} 条记录的替代关系只有一头（时间线可能漏掉它们）`, ids: [...new Set(oneSided)] });
  const danglingEvidence = live.filter((i) => i.evidence.some((e) => e.ref.startsWith('item:') && !byId.has(e.ref.slice(5))));
  if (danglingEvidence.length) {
    findings.push({ severity: 'warn', area: 'links', message: `${danglingEvidence.length} 条记录引用了已不存在的记录作为依据`, hint: 'zhiwo doctor --fix 把它们标为待复核', ids: danglingEvidence.map((i) => i.id), fixable: true });
  }

  // ---------------------------------------------------------------- pipeline & capture
  const st = pipelineStatus(vault, { now: now.getTime() });
  if (st.failed) findings.push({ severity: 'error', area: 'pipeline', message: `${st.failed} 份来源抽取反复失败`, hint: 'zhiwo process --retry（原因见 zhiwo log）' });
  if (st.outdated) findings.push({ severity: 'info', area: 'pipeline', message: `${st.outdated} 份来源是用旧版提示词抽取的`, hint: 'zhiwo process --rerun' });
  if (st.pending && !isLlmConfigured()) findings.push({ severity: 'warn', area: 'pipeline', message: `${st.pending} 个窗口等着抽取，但没有配置 LLM`, hint: 'zhiwo status' });
  if (st.blockedLocalOnly) findings.push({ severity: 'info', area: 'pipeline', message: `${st.blockedLocalOnly} 份来源标为「仅本地模型处理」，当前未配置本地 LLM，已跳过云端抽取`, hint: '配置本地 ZHIWO_LLM_BASE_URL，或 zhiwo sources allow-cloud <来源>' });
  const failed = failedCaptures(vault.root).length;
  if (failed) findings.push({ severity: 'error', area: 'capture', message: `${failed} 个会话采集请求反复失败`, hint: '见 .zhiwo/queue/failed/ 和 zhiwo log' });
  const queued = pendingCaptures(vault.root);
  if (queued.length) {
    const oldest = Math.min(...queued.map((f) => { try { return Date.parse(JSON.parse(readFileSync(f, 'utf8')).at); } catch { return now.getTime(); } }));
    if (now.getTime() - oldest > 3600_000) {
      findings.push({ severity: 'warn', area: 'capture', message: `${queued.length} 个会话在队列里超过 1 小时没被处理（后台进程没启动？）`, hint: 'zhiwo process' });
    }
  }

  // ---------------------------------------------------------------- models
  if (!isLlmConfigured()) findings.push({ severity: 'info', area: 'models', message: '没有配置 LLM：自动抽取、导入消化、归纳特征都不可用', hint: 'zhiwo status' });
  if (embedConfigFromEnv()) {
    const cache = VectorCache.for(vault);
    try {
      const n = cache.count();
      const servable = live.filter((i) => i.visibility !== 'vault').length;
      if (n < servable * 0.8) findings.push({ severity: 'info', area: 'models', message: `向量只覆盖了大约 ${n}/${servable} 条记录`, hint: 'zhiwo embed' });
    } finally { cache.close(); }
  }

  // ---------------------------------------------------------------- config
  const cfgPath = configPath(vault.root);
  if (existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(cfgPath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('expected JSON object');
    } catch {
      findings.push({ severity: 'error', area: 'config', message: '.zhiwo/config.json 不是有效的 JSON：为保护客户端权限与采集排除规则，读写配置的操作已停用', hint: '手动修好这个文件' });
    }
  }

  const order: Record<Severity, number> = { error: 0, warn: 1, info: 2 };
  findings.sort((a, b) => order[a.severity] - order[b.severity]);
  return { findings, counts };
}

/** Apply the fixes that lose nothing: mark doubtful records for review. Returns what was done. */
export function repairHealth(vault: Vault, report: HealthReport, now = new Date()): string[] {
  const done: string[] = [];
  for (const f of report.findings) {
    if (!f.fixable || !f.ids?.length) continue;
    for (const id of f.ids) {
      const found = vault.get(id);
      if (!found || found.item.needsReview) continue;
      vault.flag(id, `doctor：${f.message}`, now);
      done.push(id);
    }
  }
  return done;
}
