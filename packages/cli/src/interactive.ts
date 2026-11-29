import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import {
  SkillStore, TRANSCRIPT_CLIENTS, Vault, applyProposedNow, compileSessionOrPack, connect, embedConfigFromEnv,
  installedTargets, isLlmConfigured, planBackfill, planCompact, readProposedNow, renderItem, runBackfill,
  type Target,
} from '@zhiwo/core';
import { resolveDshPluginPath } from './connect.js';
import { selfLaunch } from './command.js';

export interface InteractiveIO {
  ask(prompt: string): Promise<string>;
  print(line?: string): void;
}

export function createStdIO(): { io: InteractiveIO; close(): void } {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const it = rl[Symbol.asyncIterator]();
  return {
    io: {
      async ask(prompt: string): Promise<string> {
        process.stdout.write(prompt);
        const next = await it.next();
        return next.done ? 'q' : next.value.trim();
      },
      print(line = '') { console.log(line); },
    },
    close() { rl.close(); },
  };
}

export interface InboxTuiResult {
  confirmed: number;
  merged: number;
  conflictsResolved: number;
  retracted: number;
  forgotten: number;
  skillsApproved: number;
  skillsRejected: number;
  nowApplied: boolean;
}

/**
 * Interactive single-key triage across held records, hypotheses, conflict pairs,
 * duplicate clusters, needs-review records, proposed skills, and pending `now.md` drafts.
 */
export async function runInteractiveInbox(vault: Vault, io: InteractiveIO): Promise<InboxTuiResult> {
  const res: InboxTuiResult = {
    confirmed: 0, merged: 0, conflictsResolved: 0, retracted: 0, forgotten: 0,
    skillsApproved: 0, skillsRejected: 0, nowApplied: false,
  };
  const box = vault.inbox();
  const compact = await planCompact(vault);
  const skills = new SkillStore(vault);
  const proposedSkills = skills.list('proposed');
  const nowDraft = readProposedNow(vault);
  const total = box.held.length + box.hypotheses.length + compact.conflicts.length
    + compact.duplicates.length + box.review.length + proposedSkills.length + (nowDraft ? 1 : 0);
  if (!total) {
    io.print('没有待处理的内容。');
    return res;
  }

  const now = new Date();
  let quit = false;
  const handledConflict = new Set<string>();

  for (const item of box.held) {
    if (quit) break;
    io.print(`\n[待放行] ${renderItem(item, { max: 200, now })} (${item.space} · ${item.facet})`);
    const ans = (await io.ask('操作 [c]放行 [f]忘记 [s]跳过 [q]退出: ')).toLowerCase();
    if (ans === 'q') { quit = true; break; }
    if (ans === 'c') { vault.confirm(item.id); res.confirmed += 1; io.print(`  → 已放行 ${item.id}`); }
    else if (ans === 'f') { vault.forget(item.id); res.forgotten += 1; io.print(`  → 已忘记 ${item.id}`); }
  }

  for (const item of box.hypotheses) {
    if (quit) break;
    io.print(`\n[假设] ${renderItem(item, { max: 200, now })} (${item.space} · ${item.facet})`);
    const ans = (await io.ask('操作 [c]确认对 [r]标错撤回 [f]忘记 [s]跳过 [q]退出: ')).toLowerCase();
    if (ans === 'q') { quit = true; break; }
    if (ans === 'c') { vault.confirm(item.id); res.confirmed += 1; io.print(`  → 已确认 ${item.id}`); }
    else if (ans === 'r') { vault.retract(item.id); res.retracted += 1; io.print(`  → 已撤回 ${item.id}`); }
    else if (ans === 'f') { vault.forget(item.id); res.forgotten += 1; io.print(`  → 已忘记 ${item.id}`); }
  }

  for (const pair of compact.conflicts) {
    if (quit) break;
    io.print('\n[冲突对]');
    io.print(`  [1] ${renderItem(pair.newer, { max: 180, now })}`);
    io.print(`  [2] ${renderItem(pair.older, { max: 180, now })}`);
    const ans = (await io.ask('操作 [1]保留1替代2 [2]保留2替代1 [b]并存清除冲突 [s]跳过 [q]退出: ')).toLowerCase();
    if (ans === 'q') { quit = true; break; }
    if (ans === '1') {
      vault.resolveConflictPair(pair.newer.id, pair.older.id, 'supersede');
      res.conflictsResolved += 1;
      handledConflict.add(pair.newer.id); handledConflict.add(pair.older.id);
      io.print(`  → 保留 ${pair.newer.id}，已替代 ${pair.older.id}`);
    } else if (ans === '2') {
      vault.resolveConflictPair(pair.older.id, pair.newer.id, 'supersede');
      res.conflictsResolved += 1;
      handledConflict.add(pair.newer.id); handledConflict.add(pair.older.id);
      io.print(`  → 保留 ${pair.older.id}，已替代 ${pair.newer.id}`);
    } else if (ans === 'b') {
      vault.resolveConflictPair(pair.newer.id, pair.older.id, 'keep-both');
      res.conflictsResolved += 1;
      handledConflict.add(pair.newer.id); handledConflict.add(pair.older.id);
      io.print('  → 已清除冲突标记（两条并存）');
    }
  }

  for (const group of compact.duplicates) {
    if (quit) break;
    io.print(`\n[重复归并 · ${group.reason} (${group.score})]`);
    io.print(`  保留：${renderItem(group.keep, { max: 180, now })}`);
    for (const d of group.drop) io.print(`  归并：${renderItem(d, { max: 180, now })}`);
    const ans = (await io.ask('操作 [c]合并去重 [s]跳过 [q]退出: ')).toLowerCase();
    if (ans === 'q') { quit = true; break; }
    if (ans === 'c') {
      for (const d of group.drop) {
        vault.mergeDuplicate(group.keep.id, d.id);
        res.merged += 1;
      }
      io.print(`  → 已合并 ${group.drop.length} 条到 ${group.keep.id}`);
    }
  }

  for (const item of box.review) {
    if (quit || handledConflict.has(item.id)) continue;
    io.print(`\n[待复核] ${renderItem(item, { max: 200, now })} (${item.space} · ${item.facet})${item.reviewReason ? `\n  原因：${item.reviewReason}` : ''}`);
    const ans = (await io.ask('操作 [c]确认有效 [r]撤回 [f]忘记 [s]跳过 [q]退出: ')).toLowerCase();
    if (ans === 'q') { quit = true; break; }
    if (ans === 'c') { vault.confirm(item.id); res.confirmed += 1; }
    else if (ans === 'r') { vault.retract(item.id); res.retracted += 1; }
    else if (ans === 'f') { vault.forget(item.id); res.forgotten += 1; }
  }

  for (const sk of proposedSkills) {
    if (quit) break;
    io.print(`\n[待批技能] ${sk.slug} — ${sk.description}`);
    const ans = (await io.ask('操作 [c]批准生效 [r]拒绝删除 [s]跳过 [q]退出: ')).toLowerCase();
    if (ans === 'q') { quit = true; break; }
    if (ans === 'c') { skills.approve(sk.slug); res.skillsApproved += 1; }
    else if (ans === 'r') { skills.remove(sk.slug, 'proposed'); res.skillsRejected += 1; }
  }

  if (!quit && nowDraft) {
    io.print('\n[now.md 工作集草案]');
    io.print(nowDraft);
    const ans = (await io.ask('应用到 now.md? [c]应用 [s]跳过: ')).toLowerCase();
    if (ans === 'c') {
      applyProposedNow(vault);
      res.nowApplied = true;
      io.print('  → 已更新 now.md');
    }
  }

  io.print(`\n处理完成：确认/放行 ${res.confirmed}，解决冲突 ${res.conflictsResolved}，去重合并 ${res.merged}，撤回/拒批 ${res.retracted + res.skillsRejected}，忘记 ${res.forgotten}，批准技能 ${res.skillsApproved}${res.nowApplied ? '，已应用 now.md' : ''}。`);
  return res;
}

function writeInitialMe(mePath: string, prev: string, answers: { name: string; work: string; style: string }): void {
  const privateBlocks = prev.match(/<!--\s*private\s*-->[\s\S]*?<!--\s*\/private\s*-->/gi) ?? [];
  const parts = [
    '# 我',
    '',
    '<!-- 这是你写给所有 AI 的自我介绍，AI 会在每次会话开始时读到它。Zhiwo 不会自动改写这个文件。HTML 注释不会发给 AI。 -->',
    ...(privateBlocks.length ? ['', ...privateBlocks] : []),
    '',
    '## 基本',
    `- 称呼与背景：${answers.name || ''}`,
    '',
    '## 我在做什么',
    answers.work ? `- ${answers.work}` : '-',
    '',
    '## 希望 AI 怎么和我协作',
    answers.style ? `- ${answers.style}` : '-',
    '',
  ];
  writeFileSync(mePath, parts.join('\n'));
}

export async function runOnboard(
  home: string,
  opts: { nonInteractive?: boolean; connectTools?: boolean },
  io: InteractiveIO,
): Promise<void> {
  if (!Vault.exists(home)) {
    const init = Vault.init(home);
    io.print(`已创建资料库：${home}（${init.created.join(', ')}）`);
  } else {
    io.print(`使用已有资料库：${home}`);
  }
  const vault = Vault.open(home);
  try {
    const meBlank = !vault.readDoc('me').replace(/^#.*$/gm, '').trim();
    if (meBlank && !opts.nonInteractive) {
      io.print('\n先写几句核心信息（直接回车跳过某项）：');
      const name = await io.ask('1. 希望 AI 怎么称呼你（及常驻身份/城市）：');
      const work = await io.ask('2. 最近主要在做什么（技术栈 / 项目方向）：');
      const style = await io.ask('3. 最希望 AI 遵循的沟通偏好（例如先给结论、少客套）：');
      if (name === 'q' && !work && !style) return;
      const clean = (s: string) => (s === 'q' ? '' : s);
      const ans = { name: clean(name), work: clean(work), style: clean(style) };
      if (ans.name || ans.work || ans.style) {
        const mePath = join(home, 'me.md');
        writeInitialMe(mePath, readFileSync(mePath, 'utf8'), ans);
        io.print('  → 已写入 me.md');
        if (ans.style) vault.remember({ body: ans.style, facet: 'preference', space: 'personal', source: 'user', scan: false });
        if (ans.work) vault.remember({ body: ans.work, facet: 'fact', space: 'work', source: 'user', scan: false });
      }
    } else if (meBlank) {
      io.print('提示：me.md 还是模板，建议稍后编辑补充几句自我介绍。');
    }

    io.print(`\n模型状态：LLM ${isLlmConfigured() ? '已配置' : '未配置（可选，配置后可自动抽取）'} · 嵌入 ${embedConfigFromEnv() ? '已配置' : '未配置（关键词检索照常可用）'}`);
    const targets = installedTargets();
    io.print(`检测到本机 AI 工具：${targets.length ? targets.join(', ') : '暂未检测到'}`);
    let shouldConnect = opts.connectTools === true;
    if (targets.length && !opts.nonInteractive && !shouldConnect) {
      const ans = (await io.ask('是否立即接入这些工具的 MCP 和会话钩子？[y/N] ')).toLowerCase();
      shouldConnect = ans === 'y' || ans === 'yes';
    }
    if (shouldConnect && targets.length) {
      const { node, bin } = selfLaunch();
      const dshPluginPath = resolveDshPluginPath();
      for (const t of targets) {
        if (t === 'dsh' && !dshPluginPath) continue;
        const changes = connect(t as Target, { node, bin, home }, { dshPluginPath });
        io.print(`  [${t}] ${changes.map((c) => `${c.file}:${c.action}`).join(', ')}`);
      }
    }

    const bf = await planBackfill({ clients: [...TRANSCRIPT_CLIENTS] });
    io.print(`\n最近 30 天本地会话：发现 ${bf.sessions.length} 段可回填对话。`);
    if (bf.sessions.length && !opts.nonInteractive) {
      const ans = (await io.ask('是否先将它们脱敏存进来源层（只存不消耗 token 抽取）？[y/N] ')).toLowerCase();
      if (ans === 'y' || ans === 'yes') {
        const done = runBackfill(vault, bf, { extract: false });
        const created = done.results.filter((r) => r.created).length;
        io.print(`  → 已存入 ${created} 段新增会话（共 ${done.results.length} 段）到 sources/。`);
      }
    }

    const preview = compileSessionOrPack(vault, vault.policy('cli'), { cwd: process.cwd(), receipt: false });
    io.print(`\n预览准备就绪（当前交付 ${preview.ids.length} 条记录，${preview.text.length} 字符）。`);
    io.print('常用下一步：zhiwo context（预览注入） · zhiwo ui（打开本地管理页）');
  } finally {
    vault.close();
  }
}
