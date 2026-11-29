import { resolve } from 'node:path';
import {
  applyProposedNow, compileContext, compileJournalDay, compileMe, compileSessionOrPack, confidence,
  embedderFromEnv, listJournalDays, parseAsOf, policyCovers, proposeNow, recall, recallAsOf,
  renderItem, resolveProject, sanitizeQuery, standing, timeline, whenOf, writeJournalViews, type Item,
} from '@zhiwo/core';
import { historyCommand, logCommand, readsCommand } from '../ops.js';
import { fail, openVault, print, type Command, type Ctx } from '../command.js';
import { createStdIO, runInteractiveInbox } from '../interactive.js';

function contextCmd({ o, home, client }: Ctx): void {
  const vault = openVault(home);
  const policy = vault.policy(client);
  const cwd = resolve(o.cwd ?? process.cwd());
  const budgetTokens = o.budget === undefined ? undefined : Number(o.budget);
  if (o.budget !== undefined && (!/^\d+$/.test(o.budget) || !Number.isSafeInteger(budgetTokens))) fail('--budget 需要非负整数');
  const s = compileSessionOrPack(vault, policy, {
    cwd, context: o.context, receipt: false, pack: o.pack, task: o.task, budgetTokens,
  });
  process.stdout.write(`${s.text}\n`);
  console.error(`\n(${s.ids.length} 条记录，${s.text.length} 字符，未列出 ${s.dropped.filter((d) => d.reason === 'budget').length} 条；客户端 ${client}；项目 ${resolveProject(cwd)?.space ?? '无'})`);
}

function meCmd({ o, home, client }: Ctx): void {
  const vault = openVault(home);
  process.stdout.write(`${compileMe(vault, vault.policy(client), { context: o.context, receipt: false }).text}\n`);
}

async function nowCmd({ o, home, client }: Ctx): Promise<void> {
  const vault = openVault(home);
  if (o.propose) {
    const days = o.days ? Number(o.days) : undefined;
    if (o.days !== undefined && (!Number.isInteger(days) || days! <= 0)) fail('--days 需要正整数');
    const p = await proposeNow(vault, { days });
    console.log(p.text);
    console.error(`\n已生成草案 ${p.file}（基于 ${p.basedOn} 条记录${p.usedLlm ? '，经 LLM 归纳' : ''}）。确认后运行 zhiwo now --apply。`);
    return;
  }
  if (o.apply) {
    const applied = applyProposedNow(vault);
    console.log(`已应用草案到 ${applied.path}${applied.backup ? `（原文件已备份至 ${applied.backup}）` : ''}。`);
    return;
  }
  process.stdout.write(`${compileContext(vault, vault.policy(client), { cwd: resolve(o.cwd ?? process.cwd()), context: o.context, receipt: false }).text}\n`);
}

function glossaryCmd({ home, client }: Ctx): void {
  const vault = openVault(home);
  const policy = vault.policy(client);
  const allowed = policy.can?.read !== false
    && (policyCovers(policy, 'personal', 'preference') || policyCovers(policy, 'personal', 'knowledge') || policyCovers(policy, 'personal', 'voice'));
  const text = allowed ? vault.readDoc('glossary').trim() : '';
  process.stdout.write(`${text}\n`);
}

async function recallCmd({ o, rest, home, client }: Ctx): Promise<void> {
  const q = sanitizeQuery(rest.join(' ').trim());
  if (!q.query) fail('要找什么？zhiwo recall "关键词"');
  const vault = openVault(home);
  const policy = vault.policy(client);
  if (o['as-of']) {
    const at = parseAsOf(o['as-of']) ?? fail('--as-of 需要日期，例如 2026-03-01');
    const d = await recallAsOf(vault, policy, q.query, at, { context: o.context, limit: 20, receipt: false, embedder: embedderFromEnv() });
    if (!d.items.length) { console.log(`在 ${o['as-of']} 那时没有找到相关记录。`); return; }
    const now = new Date();
    console.log(`在 ${o['as-of']} 那时成立的记录：`);
    for (const i of d.items) console.log(`${renderItem(i, { max: 200, now })}  [${i.space} · ${i.facet}]`);
    return;
  }
  const d = await recall(vault, policy, q.query, {
    facets: o.facet ? [o.facet] : undefined,
    spaces: o.space ? [o.space] : undefined,
    context: o.context, limit: 20, receipt: false, embedder: embedderFromEnv(),
  });
  if (d.degraded) console.error(`（语义检索不可用，只按关键词查找：${d.degraded}）`);
  if (!d.items.length) { console.log('没有找到。'); return; }
  const now = new Date();
  for (const i of d.items) console.log(`${renderItem(i, { max: 200, now })}  [${i.space} · ${i.facet}]`);
}

async function timelineCmd({ o, rest, home, client }: Ctx): Promise<void> {
  const topic = rest.join(' ').trim();
  if (!topic) fail('zhiwo timeline <主题>');
  const vault = openVault(home);
  const d = await timeline(vault, vault.policy(client), topic, { context: o.context, receipt: false, embedder: embedderFromEnv() });
  if (!d.items.length) { console.log('没有找到相关记录。'); return; }
  const now = new Date();
  for (const i of d.items) console.log(`${whenOf(i).slice(0, 10)}  ${renderItem(i, { max: 160, now }).slice(2)}  [${i.space}]`);
}

function readsCmd({ o, home }: Ctx): void {
  readsCommand(openVault(home), o, print);
}

function showCmd({ rest, home }: Ctx): void {
  const id = rest[0];
  if (!id) fail('zhiwo show <id>');
  const found = openVault(home).get(id);
  if (!found) fail(`没有找到 ${id}`);
  const i = found.item;
  const now = new Date();
  console.log(`${i.title}\n${i.body === i.title ? '' : `${i.body}\n`}`);
  console.log(`文件      ${found.path}`);
  console.log(`层 / 维度 ${i.kind} / ${i.facet}（${i.space}）`);
  console.log(`依据类型  ${i.basis}${i.confirmedAt ? `，已于 ${i.confirmedAt.slice(0, 10)} 确认` : ''}`);
  console.log(`状态      ${standing(i, now)}，可信度 ${confidence(i, now)}，稳定性 ${i.stability}`);
  if (i.proficiency) console.log(`熟练度    ${i.proficiency}`);
  if (i.appliesTo.length) console.log(`适用场合  ${i.appliesTo.join(', ')}`);
  if (i.heldFor) console.log(`待放行    ${i.heldFor}`);
  console.log(`写入者    ${i.source}`);
  if (i.conflicts.length) console.log(`冲突      ${i.conflicts.join(', ')}`);
  if (i.needsReview) console.log(`待复核    ${i.reviewReason ?? '它依据的记录已变化'}`);
  if (i.supersedes) console.log(`替代了    ${i.supersedes}`);
  if (i.supersededBy) console.log(`被替代    ${i.supersededBy}`);
  if (i.evidence.length) {
    console.log('依据：');
    for (const e of i.evidence) console.log(`  ${e.at?.slice(0, 10) ?? ''} ${e.ref}${e.quote ? ` — “${e.quote}”` : ''}`);
  }
}

async function inboxCmd({ o, home }: Ctx): Promise<void> {
  const vault = openVault(home);
  if (o.interactive) {
    const stdio = createStdIO();
    try { await runInteractiveInbox(vault, stdio.io); } finally { stdio.close(); }
    return;
  }
  const box = vault.inbox();
  const now = new Date();
  const printList = (title: string, items: Item[], hint: string) => {
    if (!items.length) return;
    console.log(`\n${title}（${items.length}）  ${hint}`);
    for (const i of items) {
      const reason = title === '待复核' && i.reviewReason ? `  ← ${i.reviewReason}` : '';
      console.log(`  ${renderItem(i, { max: 120, now })}  [${i.space} · ${i.facet}]${reason}`);
    }
  };
  printList('待放行', box.held, '由不受信任的客户端写入，或内容像指令。确认无误：zhiwo confirm <id>；否则：zhiwo forget <id>');
  printList('假设', box.hypotheses, '对的话：zhiwo confirm <id>；不对：zhiwo retract <id>');
  printList('冲突', box.conflicts, '用 zhiwo show <id> 看冲突对象，确认对的那条，撤回错的那条');
  printList('待复核', box.review, '它依据的记录被替代或撤回了');
  if (!box.held.length && !box.hypotheses.length && !box.conflicts.length && !box.review.length) console.log('没有待处理的内容。');
}

function historyCmd({ rest, home }: Ctx): void {
  historyCommand(openVault(home), rest, print);
}

function logCmd({ o, home }: Ctx): void {
  logCommand(openVault(home), o, print);
}

function journalCmd({ o, rest, home, client }: Ctx): void {
  const vault = openVault(home);
  const policy = vault.policy(client);
  const date = rest[0];
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) fail('日期格式应为 YYYY-MM-DD');
  const daysNum = o.days ? Number(o.days) : undefined;
  if (o.days !== undefined && (!Number.isInteger(daysNum) || daysNum! <= 0)) fail('--days 需要正整数');
  const since = daysNum ? new Date(Date.now() - daysNum * 86_400_000).toISOString().slice(0, 10) : undefined;
  if (o.write) {
    const written = writeJournalViews(vault, { date, since, space: o.space });
    console.log(written.written.length
      ? `已写入 ${written.written.length} 份 L1 日记视图（覆盖 ${written.days} 天）：\n${written.written.map((p) => `  ${p}`).join('\n')}`
      : '没有匹配到可写入的日期视图。');
    return;
  }
  if (date) {
    const view = compileJournalDay(vault, policy, date, { space: o.space, receipt: false });
    console.log(view.text || `${date} 没有可见的经历或带日期的决定。`);
    return;
  }
  const days = listJournalDays(vault, policy, { space: o.space, since, limit: 30 });
  if (!days.length) { console.log('还没有按日期归档的经历或带日期的决定。'); return; }
  for (const d of days) {
    console.log(`${d.date}（${d.count} 条：${d.spaces.join(', ')}）  ${d.titles.slice(0, 3).join(' · ')}`);
  }
}

export const commands: Record<string, Command> = {
  context: contextCmd,
  me: meCmd,
  now: nowCmd,
  glossary: glossaryCmd,
  recall: recallCmd,
  timeline: timelineCmd,
  journal: journalCmd,
  reads: readsCmd,
  show: showCmd,
  inbox: inboxCmd,
  history: historyCmd,
  log: logCmd,
};
