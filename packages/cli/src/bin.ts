#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  FACETS, Vault, compileContext, compileMe, compileSession, defaultHome, isFacet, renderItem,
  resolveProject, servedFilter,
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
  zhiwo remember <内容> --facet <f> [--space s] [--tag t] [--supersedes id]
  zhiwo recall <关键词> [--facet f] [--space s]
  zhiwo forget <id> [--hard]
  zhiwo reindex                      重建索引
  zhiwo mcp [--client c]             启动 MCP 服务（stdio），供 AI 工具调用
  zhiwo hook session-start --client c  会话开始钩子（由 AI 工具调用）

维度 facet: ${FACETS.join(', ')}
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
      const s = compileSession(vault, policy, { cwd });
      process.stdout.write(`${s.text}\n`);
      console.error(`\n(${s.ids.length} 条记录，${s.text.length} 字符；客户端 ${client}；项目 ${resolveProject(cwd)?.space ?? '无'})`);
      return;
    }

    case 'me': {
      const vault = Vault.open(home);
      process.stdout.write(`${compileMe(vault, vault.policy(client)).text}\n`);
      return;
    }

    case 'now': {
      const vault = Vault.open(home);
      process.stdout.write(`${compileContext(vault, vault.policy(client), { cwd: resolve(o.cwd ?? process.cwd()) }).text}\n`);
      return;
    }

    case 'remember': {
      const body = rest.join(' ').trim();
      if (!body) fail('要记住什么？zhiwo remember "内容" --facet preference');
      if (!o.facet || !isFacet(o.facet)) fail(`--facet 必填，可选：${FACETS.join(', ')}`);
      const vault = Vault.open(home);
      const p = resolveProject(resolve(o.cwd ?? process.cwd()));
      const space = o.space ?? (p && ['decision', 'convention', 'fact'].includes(o.facet) ? p.space : 'personal');
      const r = vault.remember({
        body, title: o.title, facet: o.facet, space, tags: o.tag, supersedes: o.supersedes, source: 'user',
      });
      console.log(`已记住 ${r.item.id}（${space} · ${r.item.facet}）`);
      if (r.superseded) console.log(`已替代 ${r.superseded.id}`);
      if (r.similar.length) {
        console.log('相似的已有记录：');
        for (const h of r.similar) console.log(`  ${renderItem(h.item, 120)}`);
      }
      return;
    }

    case 'recall': {
      const q = rest.join(' ').trim();
      if (!q) fail('要找什么？zhiwo recall "关键词"');
      const vault = Vault.open(home);
      const hits = vault.search(q, servedFilter(vault.policy(client), {
        facets: o.facet ? [o.facet] : undefined,
        spaces: o.space ? [o.space] : undefined,
        limit: 20,
      }));
      if (!hits.length) { console.log('没有找到。'); return; }
      for (const h of hits) console.log(`${renderItem(h.item, 200)}  [${h.item.space} · ${h.item.facet}]`);
      return;
    }

    case 'forget': {
      const id = rest[0];
      if (!id) fail('zhiwo forget <id>');
      const item = Vault.open(home).forget(id, { hard: Boolean(o.hard) });
      console.log(`${o.hard ? '已删除' : '已忘记'} ${item.id}：${item.title}`);
      return;
    }

    case 'reindex': {
      const vault = Vault.open(home);
      vault.index.db.exec('DELETE FROM items; DELETE FROM items_fts;');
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
        vault.receipt({ client, tool: 'session-start', ids: s.ids });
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
