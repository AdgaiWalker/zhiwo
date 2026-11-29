# 待办清单：对比 Rememly 后值得加的

> 2026-11-29 整理。「旧项目」指 Zhiwo 的前身 Rememly。每项标了来源（旧项目里可参考的文件）和它依赖什么。
> 已完成的内容和各项的先后顺序见 [roadmap.md](roadmap.md)。

## A. 优先做：没有它们，工具不能自己积累记忆

| # | 做什么 | 为什么 | 旧项目里可搬的 | 依赖 |
| --- | --- | --- | --- | --- |
| A1 | **已完成**：来源层 `sources/`，一份会话一个文件，存之前脱敏 | 采集、导入推特和飞书、查原话都靠它；证据现在只能指到「某次对话」，指不到原文 | `captureService.ts`（会话解析、按语义切分、槽位幂等）、`assetKind: source` 的字段语义 | 无 |
| A2 | **已完成**：Claude Code / Codex 钩子 → 队列 → 后台 `zhiwo process` | 最大的缺口。现在只能靠 AI 想起来调用工具 | `packages/commonly-hooks/`（Claude Code / Codex / Cursor 钩子 + outbox，约 2100 行，零依赖） | A1 |
| A3 | **已完成**：`.zhiwo/ops.sqlite`，按窗口记进度和提示词版本 | 采集后自动抽取必须可恢复、可重跑，不能重复写 | 旧项目审计里的 durable operation 设计；`capture_extraction_windows` 表的思路 | A1 |
| A4 | **已完成**：`history.sqlite`、`rev`、`zhiwo history` / `undo`、回执记 `id@rev` | 现在原地修改不留痕迹，无法回答「AI 当时看到的是什么」，也无法撤销 | `memory_revisions` 表、`recall_events` 里按修订记录的做法 | 无 |
| A5 | **已完成**：`zhiwo reads`、MCP `explain_usage`；回执里有当时给出的版本 | 回执已经在记，只差入口。「用户决定什么可见」要能核对 | `explain_memory_usage`、`TracePage.tsx` 的展示逻辑 | A4 更准，但可先做 |
| A6 | **已完成**：`recall --as-of`、`zhiwo timeline` / MCP `timeline` | 生效 / 失效时间已经在数据里，只差查询入口 | `recall_as_of` | A4（原地修改的历史靠它） |
| A7 | **已完成**：MCP `lookup_source`（只查分享过的对话）、`zhiwo sources search` | 需要原话时用；这是唯一「像 RAG」的地方，单独成工具 | `get_source_window`、`list_sources`；`serving.ts` 的窗口逻辑已经搬了 | A1 |
| A8 | **向量存储换成 `sqlite-vec`**（见下方评估）：向量放进 SQLite 的向量表，由扩展做最近邻查询；仍是可删可重建的缓存。同时把「全文索引」和「向量存储」各收成一个接口 | 现在每次查询逐条取向量再用 JS 比对，记录到几万条会变慢；给原始来源建向量后会到几十万条，撑不住 | 无（新写）；旧项目 `embeddingConfigService.ts` 的「维度锁定」思路可参考 | 给 A1 的原文建向量之前必须完成 |
| A9 | **已完成**：`activity.jsonl`、`zhiwo log [--security]` | 现在只有 AI 的读取和 MCP 写入有记录；命令行操作、改信任等级、手改文件都不留痕迹 | 旧项目的 `auditService.ts`、`AuditPage.tsx`；与 A4 的修订历史共用「谁在什么时候改了什么」 | 和 A4 一起做 |

## B. 接着做：覆盖你最初要的所有客户端

| # | 做什么 | 为什么 | 旧项目里可搬的 | 依赖 |
| --- | --- | --- | --- | --- |
| B1 | **服务器模式**：同一套代码以 HTTP 方式提供 MCP（Streamable HTTP） | claude.ai、ChatGPT、个人 agent 只能连远程地址 | `routes/mcp.ts` 的传输部分 | 无 |
| B2 | **OAuth 登录**（动态客户端注册 + PKCE），单用户化 | claude.ai 自定义 connector 要求 | `routes/oauth.ts`、`oauthService.ts` | B1 |
| B3 | **ChatGPT 只读接口**（`search` / `fetch`） | ChatGPT connector 的约定 | `routes/mcp-readonly.ts`（旧项目审计认为它是四条读取链路里唯一做对的） | B1 |
| B4 | **按客户端发 token**，绑定可见的空间和维度 | 现在权限按客户端名字配置，本地够用，远程必须有凭据 | `cm_*` token 只存哈希的做法 | B1 |
| B5 | **导出给 agent 的文件**：生成并同步 `USER.md` / `SOUL.md` / 自定义指令文本 | 不支持 MCP 的地方也能用 | 无（新写） | 无 |

## E. 接入与写入通道（详见 [integrations.md](integrations.md)）

和 A、B 两组交叉：E1 是 A1 的一部分，E3 依赖 B1。

| # | 做什么 | 为什么 | 旧项目里可搬的 | 依赖 |
| --- | --- | --- | --- | --- |
| E1 | **已完成**：`SourceStore.ingest`，按会话文件名幂等，只追加 | 通道会很多，落点只能有一个 | `captureIngressService.ts` 的入口思路 | A1 |
| E2 | **已完成**：`zhiwo backfill`，默认 30 天、只存不抽取 | 把装 Zhiwo 之前的历史也补进来，全是原文 | `captureService.ts` 的 JSONL 解析 | A1 |
| E3 | **`checkpoint` 工具 + HTTP 入口**（`POST /v1/ingest`、`GET /v1/context`） | 网页端和个人 agent 只能靠模型主动提交；自建 bot 没有 MCP | 旧项目的 `checkpoint` 工具 | B1 |
| E4 | **已完成**：`zhiwo import-chats`：ChatGPT、Claude、Gemini、DeepSeek、Grok、Markdown 对话、Twitter/X (`tweets.js`)、微信导出与 Muse | 网页端、社交与历史聊天原文，可靠 | 无（新写） | A1 |
| E5 | **个人 agent 的技能和常驻指令模板**：Claude Duet、OpenAI Dots、Meta Muse、Grok Bot、豆包 | 这类 agent 常驻且能定时执行，写入不再靠模型临时想起来 | 无（新写） | E3 |
| E6 | **日志代理**：OpenAI 兼容的本地代理，转发时记录对话 | 自建 bot 和所有能改接口地址的客户端，原文 | 无（新写） | A1 |
| E7 | **浏览器扩展**：读网页端对话页面发给本机，也能注入上下文 | 网页端实时原文；覆盖不支持 connector 的产品 | 无（新写） | E3 |
| E8 | **`zhiwo connect` 扩充**：更多本地 MCP 客户端；远程 connector 的接入向导 | 接入要一条命令 | `clientConfigs.ts`、`connectToolCatalog.ts` | B1 |
| E9 | **DeepSeek Harness 插件**（`@zhiwo/dsh-plugin`）：会话开始注入上下文，每轮对话原文写入来源层，注册 Zhiwo 的工具 | 插件能直接看到对话，是除钩子外唯一全自动拿原文的方式；也是其他插件式 agent 的样板 | 无（新写）；采集逻辑复用 A2 | A1、A2 |

## F. 可靠性与安全（来自 [review-2026-11-29.md](review-2026-11-29.md)）

| # | 做什么 | 为什么 | 旧项目里可搬的 | 依赖 |
| --- | --- | --- | --- | --- |
| F1 | ~~写入信任和注入扫描~~ **已完成**：客户端分 `trusted` / `untrusted`，不受信任的写入一律扣住；AI 写入的内容过注入检查；权限拆成读 / 提议 / 写入 / 删除；不受信任的客户端不能替代、确认、删除 | 实测：任何接入的 AI 都能写入一条指令式记录，并被注入到之后所有会话 | `skillMd.scanForInjection`（已接入，另加中文和外发类规则） | — |
| F2 | **已完成**：资料库写锁；索引同步先只读判断、有变化才加锁写 | 多个进程同时改同一条记录会丢更新 | 无 | 无。必须在 A2 之前 |
| F3 | **按对话 id 记依据**，不按进程 | 常驻的服务和远程模式下，所有对话共用一个依据引用 | 无 | 必须在 B1 之前 |
| F4 | **已完成**：`vault.batch`、全文表按行号、一个命令内只遍历一次 | 每次操作都遍历整个目录；批量导入随记录数变慢 | 无 | 必须在 E4 之前 |
| F5 | **部分完成**：CI 已加（Node 22 / 24，Ubuntu / macOS）。还差发布到 npm、Windows 验证 | 开源项目的基本条件；现在只在 macOS 上跑过 | 旧项目的 `.github/` 可参考 | 无 |
| F6 | **已完成**：用 Cloudflare Workers AI 跑通；`eval/extraction/` 6 个样例和 `npm run eval` | 两条模型通路只用模拟服务测过 | `bench/` 的 fixtures 思路 | 无 |
| F7 | **已完成**：`me.md` 6000 字、`now.md` 3000 字上限；篇幅预算对中文按每字 1.5 token 估 | 预算只管记录；按英文估算 token 对中文偏低 | 无 | 无 |
| F8 | **已完成**：**云端处理的逐项同意**：来源可标为「仅本地模型处理」（`local_only`） | `derive` 级内容会发给云端模型；聊天记录里有别人说的话 | 无 | 必须在 D3 之前 |
| F9 | **已完成**：同一批写入之间、事件类记录之间、日期不同的记录之间不标冲突 | 实测：模板化内容几乎全被标成冲突 | 旧项目 `contradictionGuards` 注释里列的已知局限 | E4、D3 之前 |

## C. 自我模型：让它真的「了解你」

| # | 做什么 | 为什么 | 旧项目里可搬的 | 依赖 |
| --- | --- | --- | --- | --- |
| C1 | **技能库**：`skills/<名字>/SKILL.md` 的保存、查找、加载 | 对应「动作」：你做某件事的固定步骤 | `skillMd.ts` 已搬；`skillService.ts`、`skillIndexService.ts` 的逻辑 | 无 |
| C2 | **实体与页面（L4）**：人物、项目、主题各一页，带别名和链接 | 知识要围绕实体沉淀；recall 多一路「实体邻居」 | `entityMentionService.ts` | A1 |
| C3 | **已完成**：**特征归纳（L3）**：跨对话与按实体归纳成特征，列出证据，证据变了就重算（`person` 类仅归纳关系） | 现在特征只能由 AI 当场提出 | `consolidationService.ts` | A3、C2 |
| C4 | **语言风格卡 + 原句样本**，按场合（含 MCP `write_like_me` 与 `glossary.md`） | 一句「喜欢短句」学不会口吻 | 无（新写） | A1 |
| C5 | **已完成**：**上下文包和工作集**：L5 场合预编译（置顶 / 稳定 / 进行中 / 任务召回 / 最近变化）、`now.md` 工作集分层、每场合最多 5 条置顶 | 注入现在是每次现算，没有置顶 | `profileService.ts`、`workingSetService.ts`、`CONTEXT_PRIORITY_EXPERIMENT.md` | 无 |
| C6 | **健康检查**：重复、过期、证据缺口、来源已提炼，进 `inbox` | `inbox` 现在只有假设、冲突、待复核 | `memoryCheckupService.ts`、`memoryHealthService.ts` 的建议类型 | 嵌入模型时效果更好 |

## D. 之后

| # | 做什么 | 说明 |
| --- | --- | --- |
| D1 | **已完成**：批量忘记/撤回与一键回滚（`forget_matching` / `zhiwo forget --source/--space ... --apply` / `zhiwo undo --last-batch`）、存疑标记（`flag_memory` / `zhiwo flag`） | 小功能，导入一批不想要的内容后有用 |
| D2 | 评测（`bench/`） | 采集和抽取接上真实模型后再搬，是开源时证明效果的依据 |
| D3 | **已完成核心与桌面导入/同步**：推特归档（`tweets.js`）、微信导出（JSON/CSV/TXT，默认 `local_only`）、飞书（本地 `.docx`/妙记 `.txt`/`.srt` + 开放平台增量同步）、Notion（嵌套 ZIP / UUID 清洗）、Obsidian Vault 与 Mem0/AI 规则文件导入 | 依赖 A1、A3；微信及飞书妙记默认 `local_only` 仅本地模型处理 |
| D4 | 落盘加密 | `sources/` 开始存聊天原文时再加；`encryption.ts` 可参考 |
| D5 | 桌面客户端应用：默认首页是对话，左侧四工作区（对话 / 治理与观测 / 记忆 / 连接）配全局实时心跳与设置；支持本机多 Agent 自动探测与分项接入、Claude / ChatGPT 双通道远程 Connector | 交互设计见 [client-app.md](client-app.md)，实施架构与里程碑（M0～M6）见 [plans/desktop-app.md](plans/desktop-app.md)。需要流式输出 `streamChat` 及本机工具接耦 |

## 三项重新评估

### 修订历史表：之前判断错了，应该加（已列为 A4）

之前说「交给 git」。核实后不成立：

- 资料库默认不是 git 仓库，Zhiwo 也不会自动提交。
- 所以现在**没有任何修订历史**。替代旧记录时旧的会保留，这部分有历史；但原地的改动没有：你手改正文、加依据、确认、标待复核，都是直接覆盖文件。
- 后果：回执只记了记录 id，记录后来被改过的话，就查不出 AI 当时看到的是哪个版本；也没法撤销一次错误的修改；时间点查询对原地修改无效。

做法：

- 每条记录的文件头加 `rev`（修订号），索引里存内容哈希。
- 旧版本写进 `.zhiwo/history.sqlite`（只追加）。手改文件也能记到：同步索引时，索引里还留着上一版内容，先归档再更新。
- 回执记 `id@rev`。
- 历史库和回执一样，是少数不能从 Markdown 重建的状态，要在文档里写明、备份时带上。
- git 仍然可以用，作为用户自己的额外保险，但不能当成系统的修订机制。

### pgvector：不加，改用 sqlite-vec（已列为 A8）

pgvector 的价值是数据量大时的近似最近邻索引。Zhiwo 现在的向量检索有两个问题会在量大时暴露：

- 每次查询逐条从 SQLite 取向量，记录到几万条时会变慢。
- 一旦把原始来源（聊天记录、推特）也向量化，量会到几十万条，纯 JS 逐条比对撑不住。

替代方案是 `sqlite-vec`（SQLite 的向量扩展，有预编译包，不用自己编译）。实测：

- 它能直接加载进 Node 自带的 SQLite，不需要换数据库驱动。
- 20 万条 1024 维向量，取最近 10 条耗时 43 毫秒。

做法：

- 向量表用 `sqlite-vec` 的 `vec0` 虚拟表，放在现有的 `.zhiwo/vectors.sqlite` 里，按嵌入模型分表（不同模型的向量不能混比）。
- 查询时由扩展取最近的若干条，再和关键词那一路按排名合并，合并逻辑不变。
- 过滤条件（空间、状态、可见级别）先在索引里筛出候选 id，再在向量表里限定范围查询。
- 扩展加载失败（平台没有预编译包）时退回现在的 JS 比对，并在 `zhiwo status` 里说明。
- 它仍然是可删可重建的缓存，不改变「Markdown 是唯一事实来源」。

时机：现在的记录量（几千到几万条）不急；给原始来源建向量之前必须完成。

### Postgres：不加，除非重新做云端多用户版

Postgres 在旧项目里解决的是四件事，逐项看 Zhiwo 需不需要：

| Postgres 解决的 | Zhiwo 的情况 |
| --- | --- |
| 多租户隔离和权限 | 单用户，没有这个问题 |
| 多个写入方并发 | 有：Claude Code、Cursor 各自起一个 MCP 进程，可能同时写。文件是原子写入，SQLite 开了 WAL，目前够用；A3 的进度表要注意加锁 |
| 事务（写入、索引、审计一起成功或失败） | 文件是事实来源，索引可重建，所以索引写失败不丢数据。A4 的历史库和回执是例外，要保证先写历史再改文件 |
| 全文和向量检索 | SQLite 的 FTS5 加向量已经覆盖 |

加 Postgres 的代价：安装从「一条命令」变成「先装数据库」；更严重的是会出现两个事实来源（文件和数据库），正是 Zhiwo 设计上要避免的。

服务器模式（B1）也不需要它：单用户、单进程，SQLite 足够。

重新考虑的条件只有一个：要做托管的多用户云端版。那时候应该直接以 Postgres 为事实来源，旧项目的表结构和迁移可以直接用，而且那基本是另一个产品形态。

为了不把路堵死，A1 做来源层时，把「索引」和「向量存储」各自收成一个接口，以后要换后端只改一处。
