import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  BASES, FACETS, PROFICIENCIES, applyBatchForget, applyCompact, defaultSpaceFor, discoverRuleFiles, embedderFromEnv, extract, importDrafts,
  isBasis, isFacet, isKind, isLlmConfigured, isProficiency, parseImport, planBatchForget, planCompact, rememberSemantic,
  renderItem, resolveProject, undoLastBatch,
} from '@zhiwo/core';
import { fail, openVault, readStdin, type Command, type Ctx } from '../command.js';

async function rememberCmd({ o, rest, home }: Ctx): Promise<void> {
  const body = rest.join(' ').trim();
  if (!body) fail('要记住什么？zhiwo remember "内容" --facet preference');
  if (!o.facet || !isFacet(o.facet)) fail(`--facet 必填，可选：${FACETS.join(', ')}`);
  if (o.basis && !isBasis(o.basis)) fail(`--basis 可选：${BASES.join(', ')}`);
  if (o.kind && !isKind(o.kind)) fail('--kind 可选：fact, episode, trait');
  if (o.proficiency && !isProficiency(o.proficiency)) fail(`--proficiency 可选：${PROFICIENCIES.join(', ')}`);
  const vault = openVault(home);
  const space = o.space ?? defaultSpaceFor(o.facet, resolveProject(resolve(o.cwd ?? process.cwd())));
  const r = await rememberSemantic(vault, {
    body, title: o.title, facet: o.facet, space, tags: o.tag, supersedes: o.supersedes, source: 'user',
    basis: o.basis as never, kind: o.kind as never, appliesTo: o['applies-to'], proficiency: o.proficiency as never,
    scan: false, // typed by the user themselves
  }, embedderFromEnv());
  if (r.degraded) console.error(`（语义检索不可用，已按关键词比对：${r.degraded}）`);
  console.log(`${r.item.status === 'hypothesis' ? '已作为假设记下' : '已记住'} ${r.item.id}（${space} · ${r.item.facet}）`);
  if (r.superseded) console.log(`已替代 ${r.superseded.id}`);
  if (r.flagged.length) console.log(`待复核：${r.flagged.join(', ')}`);
  if (r.similar.length) {
    console.log('相似的已有记录：');
    for (const h of r.similar) {
      console.log(`  ${renderItem(h.item, { max: 120 })}${h.verdict === 'none' ? '' : `  ← ${h.verdict === 'conflict' ? '冲突' : '像是被新记录更正'}`}`);
    }
  }
}

function confirmCmd({ rest, home }: Ctx): void {
  const id = rest[0];
  if (!id) fail('zhiwo confirm <id>');
  const item = openVault(home).confirm(id);
  console.log(`已确认 ${item.id}：${item.title}`);
}

function retractCmd({ rest, home }: Ctx): void {
  const id = rest[0];
  if (!id) fail('zhiwo retract <id>');
  const r = openVault(home).retract(id);
  console.log(`已撤回 ${r.item.id}：${r.item.title}`);
  if (r.flagged.length) console.log(`待复核：${r.flagged.join(', ')}`);
}

function flagCmd({ o, rest, home }: Ctx): void {
  const id = rest[0];
  if (!id) fail('zhiwo flag <id> [原因...] [--reason 原因] [--clear]');
  const vault = openVault(home);
  if (o.clear) {
    const item = vault.unflag(id);
    console.log(`已取消待核实标记 ${item.id}：${item.title}`);
    return;
  }
  const reason = (o.reason ?? rest.slice(1).join(' ').trim()) || '用户手动标为待核实';
  const item = vault.flag(id, reason, new Date(), { scan: false });
  console.log(`已标为待核实 ${item.id}：${item.title}（${item.reviewReason ?? reason}）`);
}

function forgetCmd({ o, rest, home }: Ctx): void {
  const vault = openVault(home);
  const batchMode = Boolean(o.source || o.space || o.facet || o.tag?.length || o.since || o.until || o.query);
  if (batchMode) {
    const limitNum = o.limit === undefined ? undefined : Number(o.limit);
    if (o.limit !== undefined && (!Number.isInteger(limitNum) || limitNum! <= 0)) fail('--limit 需要正整数');
    if (o.facet && !isFacet(o.facet)) fail(`--facet 可选：${FACETS.join(', ')}`);
    const plan = planBatchForget(vault, {
      sourcePrefix: o.source,
      space: o.space,
      facet: o.facet as never,
      tag: o.tag?.[0],
      query: o.query ?? rest.join(' ').trim(),
      since: o.since,
      until: o.until,
      includeConfirmed: Boolean(o.force),
      limit: limitNum,
    });
    if (!plan.matched.length) {
      const skipped = [
        plan.skippedConfirmed ? `跳过 ${plan.skippedConfirmed} 条已确认记录（加 --force 一并包含）` : '',
        plan.skippedSharedEvidence ? `跳过 ${plan.skippedSharedEvidence} 条含其他来源独立佐证的记录` : '',
      ].filter(Boolean).join('；');
      console.log(`没有匹配到可处理的记录${skipped ? `（${skipped}）` : ''}。`);
      return;
    }
    const now = new Date();
    console.log(`匹配到 ${plan.matched.length} 条记录：`);
    for (const item of plan.matched) {
      console.log(`  ${renderItem(item, { max: 110, now })}  [${item.space} · ${item.facet} · ${item.source}]`);
    }
    if (plan.skippedConfirmed) console.log(`（已保护 ${plan.skippedConfirmed} 条你确认过的记录；加 --force 可一并包含）`);
    if (plan.skippedSharedEvidence) console.log(`（已保留 ${plan.skippedSharedEvidence} 条同时有其他来源佐证的记录）`);
    if (plan.truncated) console.log(`（另有 ${plan.truncated} 条超出数量上限未列出，可加 --limit 调整）`);
    if (!o.apply || o['dry-run']) {
      console.log('\n预览，未写入。确认后加 --apply 执行；执行后可用 zhiwo undo --last-batch 一键回滚。');
      return;
    }
    const mode = o.wrong ? 'retract' : 'forget';
    const res = applyBatchForget(vault, plan.matched.map((i) => i.id), {
      mode,
      hard: Boolean(o.hard),
      reason: o.reason,
      scanReason: false,
    });
    console.log(`\n已完成批量${o.wrong ? '撤回' : o.hard ? '物理删除' : '忘记'}：${res.removedIds.length} 条${res.dependentFlaggedIds.length ? `，连带待复核 ${res.dependentFlaggedIds.length} 条` : ''}。如需一键回滚：zhiwo undo --last-batch`);
    return;
  }

  if (rest.length > 1) {
    if (!o.apply && o['dry-run']) {
      console.log(`[dry_run] 将${o.hard ? '物理删除' : o.wrong ? '撤回' : '忘记'} ${rest.length} 条：${rest.join(', ')}`);
      return;
    }
    const res = applyBatchForget(vault, rest, {
      mode: o.wrong ? 'retract' : 'forget',
      hard: Boolean(o.hard),
      reason: o.reason,
      scanReason: false,
    });
    console.log(`已${o.wrong ? '撤回' : o.hard ? '物理删除' : '忘记'} ${res.removedIds.length} 条。如需一键回滚：zhiwo undo --last-batch`);
    return;
  }

  const id = rest[0];
  if (!id) fail('zhiwo forget <id> [--hard] 或 zhiwo forget --source/--space/--query ... --apply');
  const item = vault.forget(id, { hard: Boolean(o.hard) });
  console.log(`${o.hard ? '已删除' : '已忘记'} ${item.id}：${item.title}`);
}

async function extractCmd({ o, rest, home }: Ctx): Promise<void> {
  const src = rest[0];
  if (!src) fail('zhiwo extract <文件|-> ，- 表示从标准输入读');
  const body = src === '-' ? readStdin() : readFileSync(resolve(src), 'utf8');
  const vault = openVault(home);
  if (!isLlmConfigured()) fail('抽取需要 LLM。运行 zhiwo status 查看怎么配置。');
  const p = resolveProject(resolve(o.cwd ?? process.cwd()));
  const space = o.space ?? p?.space ?? 'personal';
  const referenceDate = o.date ? new Date(o.date) : new Date();
  if (Number.isNaN(referenceDate.getTime())) fail('--date 需要 YYYY-MM-DD');
  const r = await extract(vault, body, {
    space, source: 'user', sourceRef: `file:${src === '-' ? 'stdin' : src}:${new Date().toISOString().slice(0, 10)}`,
    referenceDate, guide: vault.readGuide(space), embedder: embedderFromEnv(), dryRun: Boolean(o['dry-run']),
  });
  const label: Record<string, string> = {
    created: '新增', held: '待放行', reinforced: '加依据', superseded: '替代', conflict: '冲突', duplicate: '重复', preview: '预览',
  };
  for (const x of r.outcomes) {
    console.log(`[${label[x.action]}${x.item?.status === 'hypothesis' ? '·假设' : ''}] ${x.candidate.content}  〔${x.candidate.facet} · ${x.candidate.basis}〕${x.item ? ` ${x.item.id} [${x.item.space}]` : ''}${x.target && x.target.id !== x.item?.id ? ` → ${x.target.id}` : ''}`);
  }
  console.log(o['dry-run'] ? `\n预览 ${r.outcomes.length} 条，未写入（${space}）。`
    : `\n写入 ${r.created} 条（${r.hypotheses} 条假设${r.held ? `，${r.held} 条待放行` : ''}；项目类进 ${space}，关于你本人的进 personal），加依据 ${r.reinforced}，替代 ${r.superseded}，冲突 ${r.conflicts}，重复 ${r.duplicates}。${r.hypotheses || r.conflicts ? ' 用 zhiwo inbox 查看待处理的。' : ''}`);
}

const IMPORT_SOURCES = ['chatgpt', 'claude', 'muse', 'mem0', 'rules', 'text'] as const;

async function importCmd({ o, rest, home }: Ctx): Promise<void> {
  const src = rest[0];
  if (!src) fail('zhiwo import <文件|目录|-> [--from chatgpt|claude|muse|mem0|rules|text] [--space s] [--applies-to coding] [--dry-run]');
  if (o.from && !IMPORT_SOURCES.includes(o.from as never)) fail(`--from 可选：${IMPORT_SOURCES.join(', ')}`);
  const vault = openVault(home);
  const appliesToOverride = o['applies-to']?.length ? o['applies-to'] : undefined;

  if (src !== '-') {
    const abs = resolve(src);
    let isDir = false;
    try { isDir = statSync(abs).isDirectory(); } catch { isDir = false; }
    if (isDir) {
      if (o.from && o.from !== 'rules') fail('目录批量导入仅支持规则/记忆文件发现（请使用 --from rules 或省略 --from）');
      const files = discoverRuleFiles(abs);
      if (!files.length) {
        console.log(`在 ${abs} 中没有发现 CLAUDE.md / AGENTS.md / .cursorrules / .windsurfrules / copilot-instructions.md / USER.md / SOUL.md / Memory.md。`);
        return;
      }
      console.log(`发现 ${files.length} 个规则/记忆文件：`);
      let totalCreated = 0;
      let totalDup = 0;
      let totalHeld = 0;
      for (const f of files) {
        const body = readFileSync(f.path, 'utf8');
        const targetSpace = o.space ?? f.suggestedSpace;
        const appliesTo = appliesToOverride ?? f.appliesTo;
        // eslint-disable-next-line no-await-in-loop
        const parsed = await parseImport(f.source, body, undefined, { appliesTo });
        console.log(`\n[${f.name}] → 空间 ${targetSpace}${appliesTo.length ? ` · 适用 ${appliesTo.join(',')}` : ''}（${parsed.parsedBy === 'llm' ? 'LLM' : '确定性规则'}，${parsed.drafts.length} 条）`);
        if (o['dry-run']) {
          for (const d of parsed.drafts) console.log(`  - 〔${d.facet}〕${d.content.replace(/\s+/g, ' ').slice(0, 120)}`);
          continue;
        }
        // eslint-disable-next-line no-await-in-loop
        const r = await importDrafts(vault, parsed.drafts, { source: f.source, space: targetSpace, embedder: embedderFromEnv(), appliesTo });
        totalCreated += r.created.length;
        totalDup += r.duplicates;
        totalHeld += r.held;
        console.log(`  写入 ${r.created.length} 条，跳过重复 ${r.duplicates}${r.held ? `，扣住 ${r.held}` : ''}`);
      }
      if (o['dry-run']) console.log('\n预览，未写入。');
      else console.log(`\n总计导入 ${totalCreated} 条，跳过重复 ${totalDup} 条。${totalHeld ? `其中 ${totalHeld} 条内容像指令，已扣住，用 zhiwo inbox 查看。` : ''}`);
      return;
    }
  }

  const from = o.from ?? 'text';
  const body = src === '-' ? readStdin() : readFileSync(resolve(src), 'utf8');
  const space = o.space ?? 'personal';
  const parsed = await parseImport(from as never, body, undefined, { appliesTo: appliesToOverride });
  console.log(`${parsed.parsedBy === 'llm' ? '由 LLM 拆分' : '按规则 / 段落拆分'}：${parsed.drafts.length} 条`);
  if (o['dry-run']) {
    for (const d of parsed.drafts) console.log(`  - 〔${d.facet}〕${d.content.replace(/\s+/g, ' ').slice(0, 120)}`);
    console.log('预览，未写入。');
    return;
  }
  const r = await importDrafts(vault, parsed.drafts, { source: from as never, space, embedder: embedderFromEnv(), appliesTo: appliesToOverride });
  console.log(`已导入 ${r.created.length} 条到 ${space}，跳过重复 ${r.duplicates} 条。${r.held ? `其中 ${r.held} 条内容像指令，已扣住，用 zhiwo inbox 查看。` : ''}`);
}

function undoCmd({ o, rest, home }: Ctx): void {
  const vault = openVault(home);
  if (o['last-batch']) {
    const res = undoLastBatch(vault);
    console.log(`已回滚最近一次批量治理操作：恢复 ${res.restored.length} 条${res.skipped.length ? `，跳过 ${res.skipped.length} 条` : ''}。`);
    for (const item of res.restored.slice(0, 10)) console.log(`  ${renderItem(item, { max: 110 })}`);
    return;
  }
  const to = o.to === undefined ? undefined : Number(o.to);
  if (to !== undefined && !(Number.isInteger(to) && to > 0)) fail('--to 需要版本号，见 zhiwo history <id>');
  if (rest.length > 1) {
    if (to !== undefined) fail('--to 仅用于单条记录：zhiwo undo <id> --to <版本号>');
    const restored = vault.batch(() => rest.map((id) => vault.undo(id)));
    console.log(`已回滚 ${restored.length} 条记录。`);
    return;
  }
  const id = rest[0];
  if (!id) fail('zhiwo undo <id> [--to 版本号] 或 zhiwo undo --last-batch');
  const item = vault.undo(id, new Date(), { toRev: to });
  console.log(`已回到${to ? `第 ${to} 版` : '上一版'}的内容：${renderItem(item, { max: 120 })}（现在是第 ${item.rev} 版；撤销本身也记在历史里）`);
}

function pinCmd({ o, rest, home }: Ctx): void {
  const vault = openVault(home);
  const [sub, arg] = rest;
  if (!sub || sub === 'list') {
    const packs = vault.config().contextPacks;
    console.log(`L5 上下文包默认开启：${packs?.enabled ? '开' : '关'}`);
    const pins = packs?.pins ?? {};
    const scopes = Object.keys(pins);
    if (!scopes.length) { console.log('还没有置顶记录。zhiwo pin <id> [--context 场合] 置顶，最多 5 条。'); return; }
    for (const scope of scopes) {
      console.log(`\n[${scope}]`);
      for (const id of pins[scope] ?? []) {
        const hit = vault.get(id);
        console.log(hit ? `  ${renderItem(hit.item, { max: 100 })}` : `  - ${id}（不存在或已删除）`);
      }
    }
    return;
  }
  if (sub === 'on' || sub === 'off') {
    vault.setContextPacks(sub === 'on');
    console.log(sub === 'on'
      ? '已设为默认使用 L5 上下文包（会话开始钩子和 zhiwo context 将使用工作集与置顶）。'
      : '已恢复默认传统会话编译（仍可用 zhiwo context --pack 预览）。');
    return;
  }
  if (sub === 'rm' || sub === 'remove') {
    if (!arg) fail('zhiwo pin rm <id> [--context 场合]');
    const removed = vault.unpin(arg, o.context);
    console.log(removed ? `已取消置顶 ${arg}${o.context ? `（场合 ${o.context}）` : ''}。` : `${arg} 没有在置顶列表里。`);
    return;
  }
  const id = sub === 'add' ? arg : sub;
  if (!id) fail('zhiwo pin [<id> | rm <id> | on | off | list] [--context 场合]');
  const scope = o.context ?? '*';
  const next = vault.pin(id, scope);
  console.log(`已置顶 ${id} 到场合 ${scope}（共 ${next.length}/5 条）。`);
}

async function compactCmd({ o, home }: Ctx): Promise<void> {
  const vault = openVault(home);
  const plan = await planCompact(vault, { space: o.space, embedder: embedderFromEnv() });
  if (!plan.duplicates.length && !plan.conflicts.length) {
    console.log('资料库很整洁，没有发现可归并的重复记录或未解决的冲突。');
    return;
  }
  const now = new Date();
  if (plan.duplicates.length) {
    console.log(`发现 ${plan.duplicates.length} 组重复记录：`);
    for (const g of plan.duplicates) {
      console.log(`  [${g.space} · ${g.facet} · ${g.reason} (${g.score})]`);
      console.log(`    保留  ${renderItem(g.keep, { max: 120, now })}`);
      for (const d of g.drop) console.log(`    归并  ${renderItem(d, { max: 120, now })}`);
    }
  }
  if (plan.conflicts.length) {
    console.log(`\n发现 ${plan.conflicts.length} 对待裁决冲突：`);
    for (const p of plan.conflicts) {
      console.log(`  较新  ${renderItem(p.newer, { max: 100, now })}`);
      console.log(`  较旧  ${renderItem(p.older, { max: 100, now })}`);
    }
  }
  if (!o.apply) {
    console.log('\n预览，未写入。加 --apply 合并重复；加 --apply --resolve-conflicts 自动保留较新记录替代冲突旧记录（或运行 zhiwo inbox -i 逐条裁决）。');
    return;
  }
  const res = applyCompact(vault, plan, { resolveConflicts: o['resolve-conflicts'] ? 'keep-newer' : 'none' });
  console.log(`\n已合并 ${res.merged} 条重复记录，解决冲突 ${res.conflictsResolved} 对（旧记录标为 superseded，保留历史可 undo）。`);
}

export const commands: Record<string, Command> = {
  remember: rememberCmd,
  confirm: confirmCmd,
  flag: flagCmd,
  retract: retractCmd,
  forget: forgetCmd,
  extract: extractCmd,
  import: importCmd,
  undo: undoCmd,
  pin: pinCmd,
  compact: compactCmd,
};
