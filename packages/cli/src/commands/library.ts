import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { SkillStore, importSkillDir, EntityStore, ENTITY_KINDS, consolidateEntities, entityPage, isLlmConfigured, writeEntityPage, suggestEntities, analyzeVoice, listVoiceContexts, writeVoiceCard, writeVoicePage, acceptVoiceSamples } from '@zhiwo/core';
import { fail, openVault, readStdin, type Command, type Ctx } from '../command.js';

function voiceCmd({ o, home }: Ctx): void {
  const vault = openVault(home);
  const clients = typeof o.from === 'string' ? o.from.split(',') : undefined;
  if (o['all-contexts']) {
    const contexts = listVoiceContexts(vault).filter((c) => c.messages >= 5);
    if (!contexts.length) {
      console.log('未发现可按场合切分的对话（每个场合至少需要 5 条你自己写的消息）。');
      return;
    }
    for (const entry of contexts) {
      const card = analyzeVoice(vault, { clients, context: entry.context });
      console.log(`\n=== 场合：${entry.context}（${card.messages} 条消息，${card.conversations} 段对话）===`);
      console.log(card.text);
      if (o.write) {
        const item = writeVoiceCard(vault, card);
        const page = writeVoicePage(vault, card);
        console.log(`\n已存成风格卡 ${item.id}（${item.status === 'active' ? '已生效' : '假设'}），派生页 ${page}`);
      }
    }
    return;
  }
  const context = typeof o.context === 'string' ? o.context : undefined;
  const card = analyzeVoice(vault, { clients, context });
  const minMessages = context ? 5 : 20;
  if (card.messages < minMessages) {
    console.log(`只找到 ${card.messages} 条${context ? `「${context}」场合` : ''}你自己写的消息，太少了。先导入或采集更多对话。`);
    if (!context) {
      const contexts = listVoiceContexts(vault);
      if (contexts.length) console.log(`可用场合：${contexts.map((c) => `${c.context}(${c.messages})`).join(' · ')}`);
    }
    return;
  }
  console.log(card.text);
  if (o.write) {
    const item = writeVoiceCard(vault, card);
    const page = writeVoicePage(vault, card);
    console.log(`\n已存成风格卡 ${item.id}（${item.status === 'active' ? '已生效' : '假设：对话跨度还不够，旧的风格卡（如果有）仍然有效；zhiwo confirm 后生效'}），派生页 ${page}。`);
  }
  if (typeof o.accept === 'string') {
    const picks = o.accept.split(',').map((x) => Number.parseInt(x, 10)).filter((x) => x >= 1 && x <= card.samples.length);
    const items = acceptVoiceSamples(vault, picks.map((i) => card.samples[i - 1]!), undefined, { context });
    console.log(`\n已加入 ${items.length} 条原句样本，AI 会看到它们。`);
    return;
  }
  if (card.samples.length) {
    console.log('\n候选原句（你自己写的，只有你选中的才会给 AI）：');
    card.samples.forEach((x, i) => console.log(`  ${String(i + 1).padStart(2)}. ${x.text}`));
    console.log(`\n选中：zhiwo voice${context ? ` --context ${context}` : ''} --accept 1,4,7（顺序不变，前提是期间没有新的对话进来）`);
  }
  if (!context) {
    const contexts = listVoiceContexts(vault);
    if (contexts.length) {
      console.log(`\n已识别场合：${contexts.map((c) => `${c.context}(${c.messages}条)`).join(' · ')}`);
      console.log('按场合生成风格卡：zhiwo voice --context <场合> --write（或 --all-contexts --write）');
    }
  }
}

function skillCmd({ rest, home }: Ctx): void {
  const vault = openVault(home);
  const store = new SkillStore(vault);
  const [sub = 'list', arg] = rest;
  const warn = (f: { pattern: string; excerpt: string }[]) => (f.length ? `  ⚠ 像指令注入的写法：${f.map((x) => `${x.pattern}「${x.excerpt}」`).join('；')}` : '');
  if (sub === 'list' || sub === 'proposed') {
    const list = store.list(sub === 'list' ? 'active' : 'proposed');
    if (!list.length) { console.log(sub === 'list' ? '技能库是空的。zhiwo skill add <SKILL.md 或技能目录> 添加。' : '没有待批准的技能。'); return; }
    for (const k of list) console.log(`${k.slug.padEnd(24)} ${k.description}${k.proposedBy ? `  （${k.proposedBy} 提议）` : ''}${warn(k.findings)}`);
    if (sub === 'list' && store.list('proposed').length) console.log(`\n另有 ${store.list('proposed').length} 个待批准：zhiwo skill proposed`);
    return;
  }
  if (sub === 'search') {
    const q = rest.slice(1).join(' ');
    if (!q) fail('zhiwo skill search <关键词>');
    for (const k of store.search(q)) console.log(`${k.slug.padEnd(24)} ${k.description}`);
    return;
  }
  if (!arg) fail(`zhiwo skill ${sub} <${sub === 'add' ? '文件、目录或 -' : '名字'}>`);
  if (sub === 'show') {
    const k = store.get(arg) ?? store.get(arg, 'proposed');
    if (!k) fail(`没有技能 ${arg}`);
    console.log(`# ${k!.name}（${k!.status === 'active' ? '已生效' : `待批准${k!.proposedBy ? `，${k!.proposedBy} 提议` : ''}`}）\n${k!.description}\n\n${k!.body}${warn(k!.findings) ? `\n\n${warn(k!.findings)}` : ''}`);
    return;
  }
  if (sub === 'add') {
    if (arg !== '-' && existsSync(resolve(arg)) && statSync(resolve(arg)).isDirectory()) {
      const dir = resolve(arg);
      const added = existsSync(join(dir, 'SKILL.md')) ? [store.save(readFileSync(join(dir, 'SKILL.md'), 'utf8'), 'user')] : importSkillDir(vault, dir);
      console.log(added.length ? `已添加 ${added.length} 个技能：${added.map((k) => k.slug).join('、')}` : '这个目录里没有 SKILL.md。');
      for (const k of added) if (k.findings.length) console.log(`${k.slug}${warn(k.findings)}`);
      return;
    }
    const textIn = arg === '-' ? readStdin() : readFileSync(resolve(arg), 'utf8');
    const k = store.save(textIn, 'user');
    console.log(`已添加技能 ${k.slug}。${warn(k.findings)}`);
    return;
  }
  if (sub === 'approve') {
    const pending = store.get(arg, 'proposed');
    if (pending?.findings.length) console.log(`注意：${warn(pending.findings)}`);
    const k = store.approve(arg);
    console.log(`已批准技能 ${k.slug}，AI 现在能找到并加载它。`);
    return;
  }
  if (sub === 'reject') { store.remove(arg, 'proposed'); console.log(`已拒绝 ${arg}。`); return; }
  if (sub === 'rm') { store.remove(arg); console.log(`已删除技能 ${arg}（旧版本留在 skills/<名字>/.history/）。`); return; }
  fail('zhiwo skill [list|proposed|show|add|approve|reject|rm|search]');
}

async function entityCmd({ o, rest, home, client }: Ctx): Promise<void> {
  const vault = openVault(home);
  const store = new EntityStore(vault);
  const [sub = 'list', ...names] = rest;
  const name = names.join(' ').trim();
  if (sub === 'list') {
    const list = store.list();
    if (!list.length) { console.log('还没有实体。zhiwo entity suggest 看看记录里常提到谁，或 zhiwo entity add <名字>。'); return; }
    for (const e of list) console.log(`${e.name.padEnd(16)} ${e.kind.padEnd(8)} ${e.aliases.join('、')}`);
    return;
  }
  if (sub === 'suggest') {
    const s = await suggestEntities(vault);
    if (!s.length) { console.log('没有发现反复出现、还不是实体的名字。'); return; }
    console.log('记录里反复出现的名字（加入：zhiwo entity add <名字> --kind …）：');
    for (const x of s) console.log(`  ${x.name.padEnd(16)} ${x.kind.padEnd(8)} ${x.records} 条记录${x.aliases.length ? `  别名：${x.aliases.join('、')}` : ''}`);
    return;
  }
  if (sub === 'consolidate') {
    if (!isLlmConfigured()) fail('归纳实体特征需要 LLM。运行 zhiwo status 查看怎么配置。');
    const results = await consolidateEntities(vault, { entity: name || undefined, force: o.force === true });
    if (!results.length) { console.log('还没有实体。先 zhiwo entity add <名字> 或 zhiwo entity suggest。'); return; }
    for (const r of results) {
      if (r.skipped === 'too-few') { console.log(`${r.entity}（${r.kind}）：相关记录太少，跳过`); continue; }
      if (r.skipped === 'unchanged') { console.log(`${r.entity}（${r.kind}）：记录没有变化（--force 强制重跑）`); continue; }
      console.log(`${r.entity}（${r.kind} → ${r.space}/${r.facet}）：新特征 ${r.created}（成立 ${r.established}），加强 ${r.reinforced}${r.flagged ? `，待复核 ${r.flagged}` : ''}`);
    }
    return;
  }
  if (!name) fail(`zhiwo entity ${sub} <名字>`);
  if (sub === 'add') {
    const kind = o.kind as string | undefined;
    if (kind && !(ENTITY_KINDS as readonly string[]).includes(kind)) fail(`--kind 只能是 ${ENTITY_KINDS.join(' / ')}`);
    const e = store.save({ name, kind: kind as never, aliases: (o.alias ?? []).flatMap((a) => a.split(/[,，、]/)) });
    console.log(`已保存实体 ${e.name}（${e.kind}）${e.aliases.length ? `，别名：${e.aliases.join('、')}` : ''}。笔记写在 entities/${e.slug}.md。`);
    return;
  }
  if (sub === 'rm') { store.remove(name); console.log(`已删除实体 ${name}（记录本身不受影响）。`); return; }
  if (sub === 'show') {
    const e = store.find(name);
    if (!e) fail(`没有实体 ${name}`);
    const p = entityPage(vault, vault.policy(client), e!, { receipt: false, budgetTokens: 1_000_000 });
    console.log(p.text);
    if (o.write) console.log(`\n已写入 ${writeEntityPage(vault, e!, p.text)}`);
    return;
  }
  fail('zhiwo entity [list|add|show|rm|suggest|consolidate]');
}

export const commands: Record<string, Command> = {
  voice: voiceCmd,
  skill: skillCmd,
  skills: skillCmd,
  entity: entityCmd,
  entities: entityCmd,
};
