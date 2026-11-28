#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  BASES, FACETS, LLM_CONFIG, Vault, VectorCache, extract, importDrafts, isLlmConfigured, parseImport, compileContext, compileMe, compileSession, confidence, defaultHome, deliver,
  embedConfigFromEnv, embedderFromEnv, ensureEmbedded, hybridRecall, isBasis, isFacet, isKind, rememberSemantic,
  renderItem, resolveProject, sanitizeQuery, servedFilter, standing, type Item,
} from '@zhiwo/core';
import { TARGETS, connect, type Target } from './connect.js';

// node:sqlite prints an ExperimentalWarning on some Node versions. It goes to
// stderr, but hooks and MCP hosts sometimes surface stderr as an error.
process.removeAllListeners('warning');
process.on('warning', (w) => { if (w.name !== 'ExperimentalWarning') console.error(w); });

const HELP = `zhiwo — 知我：让每个 AI 都知道你是谁

用法:
  zhiwo init                         创建资料库（默认 ~/zhiwo，可用 --home 或 ZHIWO_HOME 指定）
  zhiwo connect <tool...> [--dry-run]  接入 AI 工具：${TARGETS.join(' | ')} | all
  zhiwo context [--client c] [--cwd dir]  预览会话开始时 AI 会看到什么
  zhiwo remember <内容> --facet <f> [--space s] [--basis b] [--kind k] [--applies-to 场合] [--tag t] [--supersedes id]
  zhiwo recall <关键词> [--facet f] [--space s] [--context 场合]
  zhiwo show <id>                    查看一条记录的依据、可信度和状态
  zhiwo inbox                        待你处理的：假设、冲突、依据变化
  zhiwo confirm <id>                 确认一条记录是对的
  zhiwo retract <id>                 这条记录是错的
  zhiwo forget <id> [--hard]
  zhiwo extract <文件|-> [--space s] [--date YYYY-MM-DD] [--dry-run]   用 LLM 从对话或文字里抽取记录
  zhiwo import <文件|-> --from chatgpt|claude|text [--space s] [--dry-run]   导入其他 AI 工具里的记忆
  zhiwo status                       查看 LLM 和嵌入模型的配置
  zhiwo reindex                      重建索引
  zhiwo embed                        查看语义检索的配置，并为还没有向量的记录补建
  zhiwo mcp [--client c]             启动 MCP 服务（stdio），供 AI 工具调用
  zhiwo hook session-start --client c  会话开始钩子（由 AI 工具调用）

维度 facet: ${FACETS.join(', ')}
依据 basis: ${BASES.join(', ')}（observed / inferred 先作为假设，不会给 AI）
空间 space: personal | work | projects/<slug>
`;

function fail(msg: string): never {
  console.error(`zhiwo: ${msg}`);
  process.exit(1);
}

function readStdin(): string {
  if (process.stdin.isTTY) return '';
  try { return readFileSync(0, 'utf8'); } catch { return ''; }
}

async function main(argv: string[]): Promise<void> {
  const { values: o, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      home: { type: 'string' },
      client: { type: 'string' },
      cwd: { type: 'string' },
      facet: { type: 'string' },
      space: { type: 'string' },
      tag: { type: 'string', multiple: true },
      title: { type: 'string' },
      supersedes: { type: 'string' },
      basis: { type: 'string' },
      kind: { type: 'string' },
      context: { type: 'string' },
      from: { type: 'string' },
      date: { type: 'string' },
      'applies-to': { type: 'string', multiple: true },
      hard: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [cmd, ...rest] = positionals;
  const home = o.home ? resolve(o.home) : defaultHome();
  const client = o.client ?? 'cli';

  if (!cmd || o.help || cmd === 'help') { process.stdout.write(HELP); return; }

  switch (cmd) {
    case 'init': {
      const { created } = Vault.init(home);
      console.log(`Zhiwo 资料库：${home}`);
      console.log(created.length ? `新建：${created.join(', ')}` : '已存在，未改动任何文件。');
      console.log('\n下一步：\n  1. 编辑 me.md，写几句关于你自己的话\n  2. zhiwo connect all   接入 Claude Code / Codex / Cursor\n  3. zhiwo context       预览 AI 会看到什么');
      return;
    }

    case 'connect': {
      if (!Vault.exists(home)) fail(`没有找到资料库 ${home}，先运行 zhiwo init`);
      const wanted = rest.includes('all') ? [...TARGETS] : rest;
      if (!wanted.length) fail(`指定要接入的工具：${TARGETS.join(' | ')} | all`);
      const bin = realpathSync(fileURLToPath(import.meta.url));
      const dryRun = Boolean(o['dry-run']);
      for (const t of wanted) {
        if (!(TARGETS as readonly string[]).includes(t)) fail(`不支持的工具：${t}`);
        console.log(`\n[${t}]${dryRun ? '（dry run，未写入）' : ''}`);
        for (const c of connect(t as Target, { node: process.execPath, bin, home }, { dryRun })) {
          console.log(`  ${c.file}: ${c.action}`);
          if (c.preview) console.log(`    ${c.preview}`);
        }
      }
      if (!dryRun) console.log('\n被改动的文件都留了 .bak-zhiwo 备份。重启对应工具后生效。');
      return;
    }

    case 'context': {
      const vault = Vault.open(home);
      const policy = vault.policy(client);
      const cwd = resolve(o.cwd ?? process.cwd());
      const s = compileSession(vault, policy, { cwd, context: o.context, receipt: false });
      process.stdout.write(`${s.text}\n`);
      console.error(`\n(${s.ids.length} 条记录，${s.text.length} 字符，未列出 ${s.dropped.filter((d) => d.reason === 'budget').length} 条；客户端 ${client}；项目 ${resolveProject(cwd)?.space ?? '无'})`);
      return;
    }

    case 'me': {
      const vault = Vault.open(home);
      process.stdout.write(`${compileMe(vault, vault.policy(client), { context: o.context, receipt: false }).text}\n`);
      return;
    }

    case 'now': {
      const vault = Vault.open(home);
      process.stdout.write(`${compileContext(vault, vault.policy(client), { cwd: resolve(o.cwd ?? process.cwd()), context: o.context, receipt: false }).text}\n`);
      return;
    }

    case 'remember': {
      const body = rest.join(' ').trim();
      if (!body) fail('要记住什么？zhiwo remember "内容" --facet preference');
      if (!o.facet || !isFacet(o.facet)) fail(`--facet 必填，可选：${FACETS.join(', ')}`);
      if (o.basis && !isBasis(o.basis)) fail(`--basis 可选：${BASES.join(', ')}`);
      if (o.kind && !isKind(o.kind)) fail('--kind 可选：fact, episode, trait');
      const vault = Vault.open(home);
      const p = resolveProject(resolve(o.cwd ?? process.cwd()));
      const space = o.space ?? (p && ['decision', 'convention', 'fact'].includes(o.facet) ? p.space : 'personal');
      const r = await rememberSemantic(vault, {
        body, title: o.title, facet: o.facet, space, tags: o.tag, supersedes: o.supersedes, source: 'user',
        basis: o.basis as never, kind: o.kind as never, appliesTo: o['applies-to'],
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
      return;
    }

    case 'recall': {
      const q = sanitizeQuery(rest.join(' ').trim());
      if (!q.query) fail('要找什么？zhiwo recall "关键词"');
      const vault = Vault.open(home);
      const policy = vault.policy(client);
      const r = await hybridRecall(vault, q.query, servedFilter(policy, {
        facets: o.facet ? [o.facet] : undefined,
        spaces: o.space ? [o.space] : undefined,
        limit: 20,
      }), embedderFromEnv());
      if (r.degraded) console.error(`（语义检索不可用，只按关键词查找：${r.degraded}）`);
      const d = deliver(vault, policy, r.hits, { tool: 'recall', query: q.query, context: o.context, receipt: false });
      if (!d.items.length) { console.log('没有找到。'); return; }
      const now = new Date();
      for (const i of d.items) console.log(`${renderItem(i, { max: 200, now })}  [${i.space} · ${i.facet}]`);
      return;
    }

    case 'show': {
      const id = rest[0];
      if (!id) fail('zhiwo show <id>');
      const found = Vault.open(home).get(id);
      if (!found) fail(`没有找到 ${id}`);
      const i = found.item;
      const now = new Date();
      console.log(`${i.title}\n${i.body === i.title ? '' : `${i.body}\n`}`);
      console.log(`文件      ${found.path}`);
      console.log(`层 / 维度 ${i.kind} / ${i.facet}（${i.space}）`);
      console.log(`依据类型  ${i.basis}${i.confirmedAt ? `，已于 ${i.confirmedAt.slice(0, 10)} 确认` : ''}`);
      console.log(`状态      ${standing(i, now)}，可信度 ${confidence(i, now)}，稳定性 ${i.stability}`);
      if (i.appliesTo.length) console.log(`适用场合  ${i.appliesTo.join(', ')}`);
      if (i.conflicts.length) console.log(`冲突      ${i.conflicts.join(', ')}`);
      if (i.needsReview) console.log('待复核    它依据的记录已变化');
      if (i.supersedes) console.log(`替代了    ${i.supersedes}`);
      if (i.supersededBy) console.log(`被替代    ${i.supersededBy}`);
      if (i.evidence.length) {
        console.log('依据：');
        for (const e of i.evidence) console.log(`  ${e.at?.slice(0, 10) ?? ''} ${e.ref}${e.quote ? ` — “${e.quote}”` : ''}`);
      }
      return;
    }

    case 'inbox': {
      const box = Vault.open(home).inbox();
      const now = new Date();
      const print = (title: string, items: Item[], hint: string) => {
        if (!items.length) return;
        console.log(`\n${title}（${items.length}）  ${hint}`);
        for (const i of items) console.log(`  ${renderItem(i, { max: 120, now })}  [${i.space} · ${i.facet}]`);
      };
      print('假设', box.hypotheses, '对的话：zhiwo confirm <id>；不对：zhiwo retract <id>');
      print('冲突', box.conflicts, '用 zhiwo show <id> 看冲突对象，确认对的那条，撤回错的那条');
      print('待复核', box.review, '它依据的记录被替代或撤回了');
      if (!box.hypotheses.length && !box.conflicts.length && !box.review.length) console.log('没有待处理的内容。');
      return;
    }

    case 'confirm': {
      const id = rest[0];
      if (!id) fail('zhiwo confirm <id>');
      const item = Vault.open(home).confirm(id);
      console.log(`已确认 ${item.id}：${item.title}`);
      return;
    }

    case 'retract': {
      const id = rest[0];
      if (!id) fail('zhiwo retract <id>');
      const r = Vault.open(home).retract(id);
      console.log(`已撤回 ${r.item.id}：${r.item.title}`);
      if (r.flagged.length) console.log(`待复核：${r.flagged.join(', ')}`);
      return;
    }

    case 'forget': {
      const id = rest[0];
      if (!id) fail('zhiwo forget <id>');
      const item = Vault.open(home).forget(id, { hard: Boolean(o.hard) });
      console.log(`${o.hard ? '已删除' : '已忘记'} ${item.id}：${item.title}`);
      return;
    }

    case 'status': {
      const vault = Vault.open(home);
      const live = vault.list({ statuses: ['active', 'hypothesis'], limit: 100_000 });
      console.log(`资料库    ${home}（${live.length} 条记录）`);
      console.log(`配置文件  ${home}/.zhiwo/.env（不进 git；环境变量优先）\n`);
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
      return;
    }

    case 'extract': {
      const src = rest[0];
      if (!src) fail('zhiwo extract <文件|-> ，- 表示从标准输入读');
      const body = src === '-' ? readStdin() : readFileSync(resolve(src), 'utf8');
      const vault = Vault.open(home);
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
        created: '新增', reinforced: '加依据', superseded: '替代', conflict: '冲突', duplicate: '重复', preview: '预览',
      };
      for (const x of r.outcomes) {
        console.log(`[${label[x.action]}${x.item?.status === 'hypothesis' ? '·假设' : ''}] ${x.candidate.content}  〔${x.candidate.facet} · ${x.candidate.basis}〕${x.item ? ` ${x.item.id}` : ''}${x.target ? ` → ${x.target.id}` : ''}`);
      }
      console.log(o['dry-run'] ? `\n预览 ${r.outcomes.length} 条，未写入（${space}）。`
        : `\n写入 ${r.created} 条到 ${space}（${r.hypotheses} 条假设），加依据 ${r.reinforced}，替代 ${r.superseded}，冲突 ${r.conflicts}，重复 ${r.duplicates}。${r.hypotheses || r.conflicts ? ' 用 zhiwo inbox 查看待处理的。' : ''}`);
      return;
    }

    case 'import': {
      const src = rest[0];
      const from = o.from ?? 'text';
      if (!src) fail('zhiwo import <文件|-> --from chatgpt|claude|text');
      if (!['chatgpt', 'claude', 'text'].includes(from)) fail('--from 可选：chatgpt, claude, text');
      const body = src === '-' ? readStdin() : readFileSync(resolve(src), 'utf8');
      const vault = Vault.open(home);
      const space = o.space ?? 'personal';
      const parsed = await parseImport(from as never, body);
      console.log(`${parsed.parsedBy === 'llm' ? '由 LLM 拆分' : '按行 / 段落拆分（未配置 LLM）'}：${parsed.drafts.length} 条`);
      if (o['dry-run']) {
        for (const d of parsed.drafts) console.log(`  - 〔${d.facet}〕${d.content.replace(/\s+/g, ' ').slice(0, 120)}`);
        console.log('预览，未写入。');
        return;
      }
      const r = await importDrafts(vault, parsed.drafts, { source: from as never, space, embedder: embedderFromEnv() });
      console.log(`已导入 ${r.created.length} 条到 ${space}，跳过重复 ${r.duplicates} 条。`);
      return;
    }

    case 'embed': {
      const vault = Vault.open(home);
      const cfg = embedConfigFromEnv();
      if (!cfg) {
        console.log('语义检索未开启。运行 zhiwo status 查看怎么配置嵌入模型。');
        return;
      }
      const embedder = embedderFromEnv()!;
      console.log(`嵌入模型：${embedder.id}`);
      const items = vault.list({ statuses: ['active', 'hypothesis'], limit: 100_000 }).map((h) => h.item);
      const cache = VectorCache.for(vault);
      let done = 0;
      try {
        for (;;) {
          const p = await ensureEmbedded(cache, embedder, items, 100);
          done += p.embedded;
          if (p.skipped && !done && !p.pending) console.log(`跳过 ${p.skipped} 条 vault 级记录（不发给云端）。`);
          if (!p.pending) { console.log(`已为 ${done} 条记录建立向量，共 ${items.length - p.skipped} 条可检索${p.skipped ? `，${p.skipped} 条 vault 级记录未发送` : ''}。`); break; }
          console.log(`  已处理 ${done}，剩余 ${p.pending}…`);
        }
      } finally { cache.close(); }
      return;
    }

    case 'reindex': {
      const vault = Vault.open(home);
      vault.index.db.exec('DELETE FROM items; DELETE FROM items_fts; DELETE FROM evidence;');
      const r = vault.index.sync();
      console.log(`索引了 ${r.added} 条记录。`);
      for (const s of r.skipped) console.log(`跳过：${s}`);
      return;
    }

    case 'mcp': {
      const { serveStdio } = await import('@zhiwo/server');
      const vault = Vault.open(home);
      await serveStdio({ vault, client: o.client ?? 'mcp', cwd: process.cwd() });
      return;
    }

    case 'hook': {
      if (rest[0] !== 'session-start') fail('未知的 hook，目前只有 session-start');
      // A hook must never break the host tool: on any error, print nothing and exit 0.
      try {
        if (process.env.ZHIWO_OFF) return;
        const payload = (() => { try { return JSON.parse(readStdin() || '{}'); } catch { return {}; } })();
        const cwd = payload.cwd ?? payload.workspace_roots?.[0] ?? process.cwd();
        const vault = Vault.open(home);
        const s = compileSession(vault, vault.policy(client), { cwd });
        const out = client === 'cursor'
          ? { additional_context: s.text }
          : { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: s.text } };
        process.stdout.write(JSON.stringify(out));
      } catch (err) {
        if (process.env.ZHIWO_DEBUG) console.error(err);
      }
      return;
    }

    default:
      fail(`未知命令 ${cmd}。运行 zhiwo --help 查看用法。`);
  }
}

main(process.argv.slice(2)).catch((err: Error) => fail(err.message));
