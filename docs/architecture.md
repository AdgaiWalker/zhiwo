# 架构地图

这份文档回答：代码分成哪几块、谁依赖谁、每种状态归谁管、同一条规则写在哪里、要加东西该加在哪。
其中标了「测试守住」的规则由 `test/architecture.test.ts` 检查，改规则要连同测试一起改。
记忆模型本身见 [memory-architecture.md](memory-architecture.md)，文件格式和命令见 [reference.md](reference.md)。

## 包

```
desktop ──▶ app-api ──▶ server ──▶ core ◀── dsh-plugin（跑在别的工具进程里）
   │           └────────────────────▲
   ├───────────────────▶ server ────┤
cli ───────────────────▶ server ────┴──▶ core
```

| 包 | 职责 | 公开接口 |
| --- | --- | --- |
| `@zhiwo/core` | 记录模型、资料库、检索、交付、抽取、导入、来源层、流式对话与本机工具接入 | `src/index.ts` 按名字列出的函数、常量、类，加上全部类型 |
| `@zhiwo/server` | 把 core 暴露给 AI：MCP（stdio 和 HTTP）、OAuth（含桌面端实时请求授权挂钩）、接入与同步 API、记录代理、本地管理控制台 | `createServer`、`serveStdio`、`startHttpServer`、`startUiServer`、`startProxy`、`AuthStore` |
| `@zhiwo/app-api` | 无 UI 依赖的应用服务层：对话首页、治理与观测、记忆管理、连接与 Connector 向导、设置 RPC 动作分发 | `createAppApi`、`dispatchAppAction`、`AppApi`、`AppRuntimeHooks` |
| `@zhiwo/desktop` | Electron 桌面客户端：托管 `zhiwo serve` / `proxy` / `fs.watch` / 内网穿透、隔离 `utilityProcess` 后台任务、`contextBridge` 预加载与 React 渲染界面 | 应用入口 `dist/main/entry.js` |
| `zhiwo`（cli） | 命令行；`connect` 复用 core 对接本机配置 | 二进制 `zhiwo` |
| `@zhiwo/dsh-plugin` | DeepSeek Harness 的原生插件；用 core 做脱敏和读采集设置，通过子进程调用 `zhiwo` | Cordis 插件入口 |

规则（测试守住）：依赖只能沿箭头方向；不许用相对路径伸进别的包；包内代码不引用自己的 `index.ts`；包内没有循环依赖。

## core 的分层

下层不知道上层。新模块放进它依赖的最高一层的上面一层。

| 层 | 模块 | 说明 |
| --- | --- | --- |
| 0 基础 | `types` `tools` `layout` `lock` `fsutil` `sqlite` `redact` `zip` `history` `templates` `lib/*` | 不依赖 core 里的其他模块 |
| 1 格式 | `lifecycle` `markdown` `project` `sources` `transcripts` `index-db` `guard` `config` | 记录和来源怎么读写、怎么判断成立 |
| 2 资料库 | `vault` `capture` | 所有对记录的读写；写入都在写锁里并留修订历史 |
| 3 出口 | `delivery` `compile` `semantic` | 交给 AI 的唯一出口 `deliver()`、会话上下文编译、向量检索 |
| 4 加工 | `extract` `pipeline` `time` `skills` | 抽取、流水线、回看、技能库 |
| 5 用例 | `recall` `context-pack` `compact` `sync` `entities` `internalize` `voice` `backfill` `exports` `feishu` `watch` `doctor` `connect` | 一件完整的事；CLI、server 和 app-api 主要调用这一层 |

`lib/` 是从前身项目移植来的模块，保持行为和测试不变，在调用处适配。

## 一条规则只写一处

| 规则 | 唯一实现 | 调用方 |
| --- | --- | --- |
| 「Zhiwo 知道 X 的什么」：清洗查询 → 关键词 + 向量 → 实体别名 → `deliver()` | `recall()`（`core/recall.ts`） | CLI `recall`、MCP `recall`、只读 `search` |
| 会话上下文选传统编译还是 L5 上下文包 | `compileSessionOrPack()`（`core/context-pack.ts`） | CLI `context`、CLI `hook session-start` |
| 没指定空间时写到哪 | `defaultSpaceFor()`（`project.ts`） | CLI `remember`、MCP `remember` |
| 只知道 slug 的项目 | `projectFromSlug()`（`project.ts`） | MCP `get_context`、HTTP `/v1/context` |
| 「那时候」的日期含义（只有日期 = 当天结束） | `parseAsOf()`（`time.ts`） | CLI、MCP |
| 策略是否覆盖某个空间（`*`、精确、`前缀/*`） | `policyCoversSpace()` / `policyCovers()`（`delivery.ts`） | 交付、来源查找、接入 API |
| 交给 AI 的任何内容 | `deliver()`（`delivery.ts`） | 所有读取路径 |
| 一条记录现在能不能交给这个客户端（策略、成立性、场合） | `refusal()`（`delivery.ts`） | `deliver()`；需要先挑出 N 条能交付的候选的调用方（`recall()`） |
| 写入是否要先扣下 | `heldFor` + `guard.ts`，在 `Vault.remember` 里执行 | 所有写入路径 |
| 客户端给的对话 id 怎么变成来源 id | `cleanConversationId()`（`server/conversation.ts`） | MCP `checkpoint`、接入 API、代理 |
| `.zhiwo/` 这个目录名、写锁的路径 | `statePath()` / `writeLockPath()`（`layout.ts`） | 所有读写状态文件的模块 |
| 客户端策略怎么从配置算出来、配置怎么改 | `config.ts`（`policyFor`、`updateConfig`）。改配置的函数不对包外导出 | 只有 `Vault.policy` / `setTrust` / `setCapture`（加写锁、记活动日志） |
| 怎么打开 SQLite 文件（WAL、遇到别的进程在写就等） | `openDatabase()`（`core/sqlite.ts`） | 索引、向量缓存、修订历史、流水线进度、server 的凭据库 |
| 先写临时文件再改名的原子写入 | `atomicWrite()`（`fsutil.ts`） | 记录、来源、采集队列、配置 |
| 本机有哪些工具（`connect` 的目标、可采集的客户端、默认可信的客户端） | `LOCAL_TOOLS` / `CONNECT_TARGETS`（`core/tools.ts`） | `core/connect.ts`、`core/transcripts.ts`、`core/guard.ts`、`app-api/connections.ts` |
| 每个工具的目录在哪 | `toolHome` / `ANTIGRAVITY_DIRS`（`core/tools.ts`） | `core/connect.ts`、`core/transcripts.ts`、dsh 插件 |
| CLI 自己在磁盘上的位置 | `selfLaunch()`（`cli/command.ts`） | 钩子、后台进程、CLI `connect` |
| `connect all` 包括哪些工具 | `installedTargets()`（`core/connect.ts`） | CLI `connect`、自动化接入 |
| 命令行选项 | `FLAGS`（`cli/command.ts`） | 所有命令 |

前五行、状态目录名、写锁路径、`config.json` 的位置、`atomicWrite`、`cleanConversationId` 和 `selfLaunch` 由测试守住：这些写法出现在别的文件里测试会失败。

## 状态归谁管

Markdown 是事实来源；`.zhiwo/` 里的东西要么能重建，要么是特意列出的例外（见 AGENTS.md）。

| 位置 | 是什么 | 归属模块 | 能否重建 |
| --- | --- | --- | --- |
| `me.md` `now.md` `glossary.md` | 用户自己写的 | 用户；程序只读 | — |
| `spaces/**.md` | 记录 | `vault` | 事实来源 |
| `sources/**` | 对话原文（已脱敏） | `sources` | 事实来源 |
| `skills/` `entities/` | 技能、实体 | `skills` `entities` | 事实来源 |
| `pages/`、`journal/` 和同步的导出文件 | 编译产物 | `entities`、`voice`、`journal`、`cli/remote` | 能 |
| `.zhiwo/index.sqlite` | 记录与来源层全文索引（`items_fts` + `source_turns_fts`） | `index-db`（经 `vault` / `searchSources`） | 能 |
| `.zhiwo/vectors.sqlite` | 向量缓存 | `semantic` | 能 |
| `.zhiwo/history.sqlite` `activity.jsonl`（含 `.1` 归档） | 修订历史、滚动活动日志 | `history`（经 `vault`） | 不能（例外） |
| `.zhiwo/receipts.jsonl`（含 `.1` 归档） | 滚动读取回执 | 写：`vault.receipt`；读：`time` | 不能（例外） |
| `.zhiwo/auth.sqlite` | token、OAuth 客户端 | `server/auth` | 不能（例外） |
| `.zhiwo/ops.sqlite` | 流水线进度 | `pipeline` | 能（重跑） |
| `.zhiwo/queue/` `process.lock` | 采集队列、后台进程锁 | `capture`、`cli/ops` | 临时 |
| `.zhiwo/config.json` | 客户端策略、信任、采集开关、置顶与上下文包 | `config`（经 `vault` 加锁和记日志） | 用户配置 |
| `.zhiwo/.env` | 模型配置 | `vault`（启动时载入环境） | 用户配置 |
| `.zhiwo/now.proposed.md` `now.bak.md` | 工作集生成草案与覆盖前备份 | `context-pack` | 能 / 临时 |
| `.zhiwo/sync.json` | 跨设备同步游标（按远端 URL） | `sync` | 进度（可删全量同步） |
| `.zhiwo/consolidate.json` `watch.json` `exports.json` `feishu.json` | 消化进度、已见的导出包、导出同步目标、飞书同步配置与游标 | `internalize` `watch` `cli/remote` `feishu` | 进度 / 配置 |
| `.zhiwo/transcripts/dsh/` | dsh 插件暂存的对话，采集后删除 | 写：`dsh-plugin`；读和删：`capture`、`sources`（路径在 `layout.dshTranscriptsPath`） | 临时 |
| `.zhiwo/write.lock` | 资料库写锁 | `lock`（经 `vault`、`sources`、`skills`、`entities`） | 临时 |

## 模块接口（测试守住）

函数、常量、类只有在别的文件用到时才导出；只在本文件用的是实现细节，不加 `export`。类型不受此限（选项和结果类型是函数签名的一部分）。

`@zhiwo/core` 的对外接口是 `core/src/index.ts` 里按名字列出的那些：一个函数、常量或类只有在别的包或脚本用到时才列进去，不许 `export *`。core 自己的测试要用内部函数，直接从所在模块引用（`./sources.js`），不经过 `index`。别的包要用一个还没列出的函数时，把它加进 `index.ts` 对应模块的那一行。

## 文档就是契约（测试守住）

- 每个 CLI 命令都在 `--help` 和 reference.md 里。
- 每个 MCP 工具都在 reference.md 里。
- 代码读取的每个环境变量都在 reference.md 里。

## 要加东西，加在哪

| 要加 | 改哪里 |
| --- | --- |
| 一个命令 | `packages/cli/src/commands/` 里对应的那组文件：写函数、登记到该文件的 `commands`；新选项加进 `FLAGS`；写进 `HELP` 和 reference.md |
| 一个 MCP 工具 | `packages/server/src/tools/` 里对应的那组（`read` / `write` / `skills` / `readonly`）里 `registerTool`，需要的东西从 `ToolContext` 取；读取必须走 `deliver()` 或 core 的用例函数；写进 reference.md |
| 一种读取方式 | 在 core 第 5 层写一个用例函数，内部调用 `deliver()`；CLI 和 server 只调用它 |
| 一条写入路径 | 走 `Vault.remember` / `extract`，不可信的调用方必须传 `heldFor` |
| 一种对话导出格式 | `core/exports.ts` 里加解析函数 |
| 交互向导与单键审阅 | `cli/interactive.ts`（`runOnboard` / `runInteractiveInbox`） |
| 本地控制台接口 | `server/ui.ts`（仅回环 `127.0.0.1`，要求启动 token 与 CSRF 校验） |
| 一个要接入的工具 | 先把名字加进 `core/tools.ts` 的 `LOCAL_TOOLS`（若仅 MCP 不采集则加进 `CONNECT_TARGETS`），然后按编译器指出的几处补：`core/transcripts.ts` 的解析器和会话查找、`core/connect.ts` 的配置写入。目录写进 `toolHome` |
| `.zhiwo/` 下的一个新文件 | 先在上面的表里写清归属和能否重建，再写代码；路径用 `statePath(root, '文件名')` |

治理的进度、任务池和等你定的事在 [plans/entropy-progress.md](plans/entropy-progress.md)。
