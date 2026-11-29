#!/usr/bin/env node
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { BASES, FACETS, TARGETS, defaultHome } from '@zhiwo/core';
import { FLAGS, fail, type Command } from './command.js';
import { commands as ingest } from './commands/ingest.js';
import { commands as library } from './commands/library.js';
import { commands as read } from './commands/read.js';
import { commands as serve } from './commands/serve.js';
import { commands as setup } from './commands/setup.js';
import { commands as write } from './commands/write.js';

// node:sqlite prints an ExperimentalWarning on some Node versions. It goes to
// stderr, but hooks and MCP hosts sometimes surface stderr as an error.
process.removeAllListeners('warning');
process.on('warning', (w) => { if (w.name !== 'ExperimentalWarning') console.error(w); });

const HELP = `zhiwo — 知我：让每个 AI 都知道你是谁

用法:
  zhiwo init                         创建资料库（默认 ~/zhiwo，可用 --home 或 ZHIWO_HOME 指定）
  zhiwo onboard [--non-interactive]  交互式冷启动向导：填核心档案、检测模型、接入工具并回填预览
  zhiwo connect <tool...> [--dry-run]  接入 AI 工具：${TARGETS.join(' | ')} | all
  zhiwo context [--client c] [--cwd dir] [--context 场合] [--pack] [--task 文本] [--budget tokens]
                                     预览会话开始时 AI 会看到什么（或按 L5 上下文包预编译）
  zhiwo me | now [--propose|--apply [--days 14]] | glossary
                                     预览「你是谁」「当下」「个人词汇表」；now 支持从近期活跃记录生成和写入工作集草案
  zhiwo pin [<id>|rm <id>|on|off|list] [--context 场合]
                                     管理 L5 上下文包置顶（每个场合最多 5 条）及默认开关
  zhiwo remember <内容> --facet <f> [--space s] [--basis b] [--kind k] [--proficiency expert|familiar|learning] [--applies-to 场合] [--tag t] [--supersedes id]
  zhiwo recall <关键词> [--facet f] [--space s] [--context 场合] [--as-of 日期]
  zhiwo timeline <主题>              一个主题随时间的变化（包括被替代的旧说法）
  zhiwo journal [YYYY-MM-DD] [--days n] [--space s] [--write]
                                     按日期查看或生成 L1 日记视图（journal/yyyy/mm/dd.md）
  zhiwo reads [--client c] [--since 日期] [--id id]   AI 读了你的什么
  zhiwo show <id>                    查看一条记录的依据、可信度和状态
  zhiwo inbox [-i|--interactive]     待你处理的：待放行、假设、冲突、待复核（-i 进入单键交互式审阅）
  zhiwo confirm <id>                 确认一条记录是对的（也用来放行被扣住的记录）
  zhiwo flag <id> [原因] [--clear]   随手把一条记录标为待核实（进 inbox）；--clear 取消标记
  zhiwo compact [--space s] [--apply] [--resolve-conflicts]
                                     聚合同义/重复记录与待裁决冲突对；--apply 合并去重
  zhiwo trust [<客户端> trusted|untrusted]   查看或设置客户端的信任等级
  zhiwo scan [--hold]                检查已生效的记录里有没有像指令的内容；--hold 把它们扣住
  zhiwo retract <id>                 这条记录是错的
  zhiwo forget (<id...> | --source p|--space s|--facet f|--tag t|--query q|--since d|--until d [--apply [--wrong|--hard]]) [--force]
                                     忘记单条或按条件批量遗忘/撤回（默认预览，加 --apply 执行）
  zhiwo extract <文件|-> [--space s] [--date YYYY-MM-DD] [--dry-run]   用 LLM 从对话或文字里抽取记录
  zhiwo import <文件|目录|-> [--from chatgpt|claude|muse|mem0|rules|text] [--space s] [--applies-to 场合] [--dry-run]
                                     导入记忆 / 规则文件（支持 Mem0 JSON 与目录扫描 CLAUDE.md/.cursorrules/USER.md 等）
  zhiwo status                       查看 LLM 和嵌入模型的配置
  zhiwo voice [--from 客户端,…] [--context 场合] [--all-contexts] [--write] [--accept 1,3,…]
                                     从你自己写的话统计语言风格（支持按场合分卡）；--write 存成风格卡与派生页，--accept 把选中的原句作为样本给 AI
  zhiwo skill [list|proposed|show|add|approve|reject|rm|search] [名字|文件|目录]
                                     技能库：你做某类事的固定步骤（SKILL.md）。AI 写的只是提议，你批准后才生效
  zhiwo entity [list|add <名字> [--kind person|project|tool|place|org|topic] [--alias 别名]|show <名字> [--write]|rm|suggest|consolidate [名字] [--force]]
                                     人物、项目、工具等实体：别名合并、按实体归纳特征，一页看到所有相关记录
  zhiwo doctor [--fix]               健康检查：冲突、积压、断掉的关联、失败的抽取和采集、模型配置
  zhiwo reindex                      重建索引
  zhiwo embed                        查看语义检索的配置，并为还没有向量的记录补建
  zhiwo mcp [--client c]             启动 MCP 服务（stdio），供 AI 工具调用
  zhiwo serve [--port 8787] [--host 127.0.0.1] [--public-url https://…]
                                     启动 HTTP 服务（远程 MCP + OAuth + /v1/ingest + /v1/sync），供网页端和个人 agent 接入
  zhiwo sync [<地址>] [--token t] [--pull|--push] [--include-sources] [--dry-run]
                                     多设备经 HTTP 增量同步非 vault 记录与非 local-only 来源
  zhiwo ui [--port 8789] [--no-open] 启动仅限本机 127.0.0.1 访问的轻量管理页（收件箱、去重、检索、回执、当下草案）
  zhiwo proxy --upstream https://api.openai.com/v1 [--client 名字] [--port 8788] [--inject]
                                     日志代理：把客户端的接口地址改成它，转发的同时记下对话原文（OpenAI / Anthropic 兼容）
  zhiwo token [list|create <客户端名>|revoke <编号|客户端名>]   管理 HTTP 服务的访问 token
  zhiwo connect --remote [--url 地址]  各个网页端 / 个人 agent 的接入步骤
  zhiwo export user-md|soul-md|instructions|agent-skill [--out 路径] [--sync] [--client c]
                                     导出给接不了 MCP 的客户端；--sync 登记后随记录自动更新（zhiwo export sync|list|unsync）
  zhiwo hook session-start --client c  会话开始钩子（由 AI 工具调用）
  zhiwo hook capture --client c      会话采集钩子（由 AI 工具调用）

会话和来源：
  zhiwo capture [on|off] [--project slug]   查看或开关会话自动采集
  zhiwo backfill [--from claude-code,codex] [--days 30] [--since 日期] [--project 关键词] [--dry-run] [--extract] [--local-only]
                                     把磁盘上的历史会话存进来源层（默认最近 30 天，只存不抽取）
  zhiwo import-chats <导出文件> [--since 日期] [--dry-run] [--extract] [--local-only] [--from deepseek|grok|markdown-chat|twitter|wechat|muse|meta-ai | --format generic] [--client c] [--me 你的名字]
                                     导入 ChatGPT / Claude / Gemini / DeepSeek / Grok / Markdown / Twitter(X) / 微信对话导出（微信默认仅本地模型）；
                                     Meta Muse 等按结构识别，Memory.md 作为记忆导入
  zhiwo import-docs <文件|目录|zip> [--from auto|feishu|notion|obsidian|minutes] [--space s] [--team] [--me 你的名字] [--local-only] [--extract] [--dry-run]
                                     导入飞书 Docx/MD/妙记(.txt/.srt)、Notion 导出（去 UUID 后缀/嵌套 zip）与 Obsidian Vault
  zhiwo feishu [status|config|sync] [--app-id id] [--app-secret s] [--user-token t] [--wiki id] [--folder tok] [--doc url] [--space s] [--team] [--me 你的名字] [--dry-run] [--force]
                                     配置并增量同步飞书开放平台知识库、云盘目录、文档与妙记（支持断点续传与定时运行）
  zhiwo internalize [--dry-run] [--budget token数] [--min-score n] [--from chatgpt,gemini] [--consolidate-only] [--force]
                                     消化导入的对话：挑出值得读的、按时间抽取、跨对话归纳特征
  zhiwo watch [目录…] [--once] [--interval 秒] [--internalize --budget n] [--local-only]
                                     发现新的导出包就自动导入（默认 ~/Downloads）
  zhiwo process [--status] [--include-backfill] [--limit n] [--max-tokens n] [--retry] [--rerun]
                                     从来源层抽取记录（需要 LLM）
  zhiwo sources [list|show|search|rm|extract|park|share|unshare|local-only|allow-cloud] [来源|关键词]   查看和管理来源层

历史和审计：
  zhiwo history <id>                 一条记录的所有版本
  zhiwo undo (<id> [--to 版本号] | --last-batch)   回到上一版、指定版本或一键回滚最近批量治理操作（也能恢复 --hard 删除的记录）
  zhiwo log [--security] [--id id] [--limit n]   活动日志

维度 facet: ${FACETS.join(', ')}
依据 basis: ${BASES.join(', ')}（observed / inferred 先作为假设，不会给 AI）
空间 space: personal | work | projects/<slug>
`;

/** Adding a command: write it in the matching `commands/*.ts`, register it there, describe it in HELP. */
const COMMANDS: Record<string, Command> = { ...setup, ...read, ...write, ...library, ...ingest, ...serve };

async function main(argv: string[]): Promise<void> {
  const { values: o, positionals } = parseArgs({ args: argv, allowPositionals: true, options: FLAGS });
  const [cmd, ...rest] = positionals;
  if (!cmd || o.help || cmd === 'help') { process.stdout.write(HELP); return; }
  const run = Object.hasOwn(COMMANDS, cmd) ? COMMANDS[cmd]! : fail(`未知命令 ${cmd}。运行 zhiwo --help 查看用法。`);
  await run({ o, rest, home: o.home ? resolve(o.home) : defaultHome(), client: o.client ?? 'cli' });
}

main(process.argv.slice(2)).catch((err: Error) => fail(err.message));
