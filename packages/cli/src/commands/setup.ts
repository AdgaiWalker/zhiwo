import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LLM_CONFIG, Vault, checkHealth, repairHealth, VectorCache, pipelineStatus, extract, isLlmConfigured, recall, embedConfigFromEnv, embedderFromEnv, ensureEmbedded, scanMemoryText } from '@zhiwo/core';
import { TARGETS, connect, type Target } from '../connect.js';
import { captureCommand } from '../ops.js';
import { remoteGuide } from '../remote.js';
import { fail, openVault, selfLaunch, type Command, type Ctx } from '../command.js';

function initCmd({ home }: Ctx): void {
  const { created } = Vault.init(home);
  console.log(`Zhiwo 资料库：${home}`);
  console.log(created.length ? `新建：${created.join(', ')}` : '已存在，未改动任何文件。');
  console.log('\n下一步：\n  1. 编辑 me.md，写几句关于你自己的话\n  2. zhiwo connect all   接入 Claude Code / Codex / Cursor\n  3. zhiwo context       预览 AI 会看到什么');
}

function connectCmd({ o, rest, home }: Ctx): void {
  if (o.remote) { console.log(remoteGuide((o.url ?? 'http://127.0.0.1:8787').replace(/\/+$/, ''))); return; }
  if (!Vault.exists(home)) fail(`没有找到资料库 ${home}，先运行 zhiwo init`);
  // `all` = the tools installed here; Gemini CLI only when it has a config directory.
  const wanted = rest.includes('all')
    ? TARGETS.filter((t) => (t !== 'gemini-cli' || existsSync(join(homedir(), '.gemini')))
      && (t !== 'dsh' || existsSync(process.env.DSH_HOME || join(homedir(), '.dsh'))))
    : rest;
  // The dsh plugin ships next to this CLI (workspace) or as an installed package.
  const dshPluginPath = (() => {
    try { return fileURLToPath(import.meta.resolve('@zhiwo/dsh-plugin')); } catch { return ''; }
  })();
  if (!wanted.length) fail(`指定要接入的工具：${TARGETS.join(' | ')} | all`);
  const { bin } = selfLaunch();
  const dryRun = Boolean(o['dry-run']);
  for (const t of wanted) {
    if (!(TARGETS as readonly string[]).includes(t)) fail(`不支持的工具：${t}`);
    console.log(`\n[${t}]${dryRun ? '（dry run，未写入）' : ''}`);
    if (t === 'dsh' && !dshPluginPath) fail('找不到 @zhiwo/dsh-plugin（npm i -g @zhiwo/dsh-plugin 后再试）');
    for (const c of connect(t as Target, { node: process.execPath, bin, home }, { dryRun, dshPluginPath })) {
      console.log(`  ${c.file}: ${c.action}`);
      if (c.preview) console.log(`    ${c.preview}`);
    }
  }
  if (!dryRun) console.log('\n被改动的文件都留了 .bak-zhiwo 备份。重启对应工具后生效。');
}

function doctorCmd({ o, home }: Ctx): void {
  const vault = openVault(home);
  const report = checkHealth(vault);
  const c = report.counts;
  console.log(`记录：生效 ${c.active}，假设 ${c.hypotheses}，扣住 ${c.held}，已被替代 ${c.superseded}，变淡 ${c.fading}，特征 ${c.traits}`);
  if (!report.findings.length) { console.log('没有发现问题。'); return; }
  const mark = { error: '✗', warn: '!', info: '·' } as const;
  for (const f of report.findings) {
    console.log(`${mark[f.severity]} ${f.message}${f.hint ? `\n    → ${f.hint}` : ''}`);
    if (f.ids?.length) console.log(`    ${f.ids.slice(0, 5).join(' ')}${f.ids.length > 5 ? ` …（共 ${f.ids.length} 条）` : ''}`);
  }
  if (o.fix) {
    const fixed = repairHealth(vault, report);
    console.log(fixed.length ? `\n已把 ${fixed.length} 条记录标为待复核（zhiwo inbox 里处理）。` : '\n没有能自动修复的问题。');
  } else if (report.findings.some((f) => f.fixable)) console.log('\n加 --fix 自动处理标了「--fix」的项（只标记待复核，不删改内容）。');
  if (report.findings.some((f) => f.severity === 'error')) process.exitCode = 1;
}

function trustCmd({ rest, home }: Ctx): void {
  const vault = openVault(home);
  const [name, level] = rest;
  if (name && level) {
    if (level !== 'trusted' && level !== 'untrusted') fail('信任等级只能是 trusted 或 untrusted');
    vault.setTrust(name, level);
    console.log(`${name} → ${level}`);
    if (level === 'trusted') console.log('它写入的记录会按依据直接生效，也可以删除和撤回记录。只对你自己电脑上、不读取不可信内容的工具这样设置。');
    return;
  }
  if (name) fail('zhiwo trust <客户端> trusted|untrusted');
  const names = new Set(['claude-code', 'codex', 'cursor', ...Object.keys(vault.config().clients)]);
  console.log('客户端的信任等级（没列出的客户端一律 untrusted）：\n');
  for (const n of names) {
    const p = vault.policy(n);
    const perms = Object.entries(p.can!).filter(([, v]) => v).map(([k]) => k).join(', ');
    console.log(`  ${n.padEnd(16)} ${p.trust!.padEnd(10)} ${perms}`);
  }
  console.log('\ntrusted：写入按依据直接生效，可以删除。untrusted：写入的记录先扣住，你确认后才给 AI；不能删除。');
  console.log('无论哪个等级，AI 写入的内容像指令（外发数据、读取凭据、执行命令、绕过规则）时都会被扣住。');
}

function scanCmd({ o, home }: Ctx): void {
  const vault = openVault(home);
  const active = vault.list({ statuses: ['active'], limit: 100_000 }).map((h) => h.item);
  let hits = 0;
  for (const i of active) {
    if (i.confirmedAt) continue; // the user already looked at it
    const f = scanMemoryText([i.title, i.body, ...i.evidence.map((e) => e.quote ?? '')].join('\n'))[0];
    if (!f) continue;
    hits += 1;
    console.log(`${i.id}  [${i.space} · ${i.facet} · ${i.source}]  ${f.pattern}\n    ${f.excerpt}`);
    if (o.hold) vault.hold(i.id, `injection:${f.pattern}`);
  }
  console.log(hits ? `\n${hits} 条已生效的记录内容像指令。${o.hold ? '已全部扣住，用 zhiwo inbox 处理。' : '加 --hold 把它们扣住；或逐条 zhiwo show / forget。'}`
    : `检查了 ${active.length} 条已生效的记录，没有发现像指令的内容。`);
}

function statusCmd({ home }: Ctx): void {
  const vault = openVault(home);
  const live = vault.list({ statuses: ['active', 'hypothesis'], limit: 100_000 });
  console.log(`资料库    ${home}（${live.length} 条记录）`);
  console.log(`配置文件  ${home}/.zhiwo/.env（不进 git；环境变量优先）`);
  const src = vault.sources.size();
  const st = pipelineStatus(vault);
  console.log(`来源层    ${src.count} 份会话（${(src.bytes / 1e6).toFixed(1)} MB）；待抽取 ${st.pending} 个窗口，只存不抽取 ${st.parked} 份${st.failed ? `，失败 ${st.failed} 份` : ''}`);
  captureCommand(vault, [], {}, (l = '') => console.log(l.startsWith('  ') ? `  ${l.trim()}` : `采集      ${l.replace(/^会话采集：/, '')}`));
  console.log('');
  const provider = LLM_CONFIG.provider;
  console.log(`LLM（抽取、导入、归纳）  ${isLlmConfigured() ? `已配置：${provider}${LLM_CONFIG.model ? ` / ${LLM_CONFIG.model}` : '（默认模型）'}${LLM_CONFIG.baseUrl ? ` @ ${LLM_CONFIG.baseUrl}` : ''}` : '未配置'}`);
  if (!isLlmConfigured()) {
    console.log('  ZHIWO_LLM_PROVIDER=anthropic | openai | gemini     # openai 表示任何 OpenAI 兼容接口');
    console.log('  ZHIWO_LLM_API_KEY=…');
    console.log('  ZHIWO_LLM_MODEL=…                                  # 可选');
    console.log('  ZHIWO_LLM_BASE_URL=…                               # 可选：兼容接口或本地模型的地址');
    console.log('  没有 LLM 时：remember / recall / 注入照常可用；extract 不可用，import 按行拆分。');
  }
  const ecfg = embedConfigFromEnv();
  console.log(`\n嵌入模型（语义检索）     ${ecfg ? `已配置：${embedderFromEnv()!.id}` : '未配置'}`);
  if (!ecfg) {
    console.log('  ZHIWO_EMBED_API_KEY=…');
    console.log('  ZHIWO_EMBED_BASE_URL=…                             # 任何 OpenAI 兼容的 /embeddings 地址');
    console.log('  ZHIWO_EMBED_MODEL=…');
    console.log('  没有嵌入模型时：recall 只按关键词查找。');
  }
}

async function embedCmd({ home }: Ctx): Promise<void> {
  const vault = openVault(home);
  const cfg = embedConfigFromEnv();
  if (!cfg) {
    console.log('语义检索未开启。运行 zhiwo status 查看怎么配置嵌入模型。');
    return;
  }
  const embedder = embedderFromEnv()!;
  console.log(`嵌入模型：${embedder.id}`);
  const items = vault.list({ statuses: ['active', 'hypothesis'], limit: 100_000 }).map((h) => h.item);
  const cache = VectorCache.for(vault);
  console.log(cache.indexed ? '近邻查询：sqlite-vec（在 SQLite 里做）' : '近邻查询：逐条比对（没有装 sqlite-vec；记录到几万条会变慢）');
  let done = 0;
  try {
    for (;;) {
      const p = await ensureEmbedded(cache, embedder, items, 100);
      done += p.embedded;
      if (p.skipped && !done && !p.pending) console.log(`跳过 ${p.skipped} 条 vault 级记录（不发给云端）。`);
      if (!p.pending) { console.log(`已为 ${done} 条记录建立向量，共 ${items.length - p.skipped} 条可检索${p.skipped ? `，${p.skipped} 条 vault 级记录未发送` : ''}。`); break; }
      console.log(`  已处理 ${done}，剩余 ${p.pending}…`);
    }
    const pruned = cache.prune(embedder.id, new Set(items.map((i) => i.id)));
    if (pruned) console.log(`清掉 ${pruned} 条已不再生效的记录的向量。`);
  } finally { cache.close(); }
}

function reindexCmd({ home }: Ctx): void {
  const vault = openVault(home);
  vault.index.db.exec('DELETE FROM items; DELETE FROM items_fts; DELETE FROM evidence;');
  const r = vault.index.sync();
  console.log(`索引了 ${r.added} 条记录。`);
  for (const s of r.skipped) console.log(`跳过：${s}`);
}

export const commands: Record<string, Command> = {
  init: initCmd,
  connect: connectCmd,
  doctor: doctorCmd,
  trust: trustCmd,
  scan: scanCmd,
  status: statusCmd,
  embed: embedCmd,
  reindex: reindexCmd,
};
