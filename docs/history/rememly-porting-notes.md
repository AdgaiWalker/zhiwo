# Rememly 个人版改造方案（草案）

> **历史文档。** 写于 2026-11-28 项目开始之前，记录当时对 Rememly 的盘点和最初的设想，保留作参考。
> 其中不少判断已经被取代，以 [../design.md](../design.md)、[../memory-architecture.md](../memory-architecture.md) 和 [../roadmap.md](../roadmap.md) 为准。主要的变化：
> - 「向量默认关闭」→ 语义检索是标准能力，由用户配置嵌入模型。
> - 「修订历史交给 git」→ 要做专门的修订历史。
> - 「删除 OAuth」→ 远程 connector 需要，会移植。
> - 「四层信息模型」→ 六层，并区分说过的、观察到的、推断的。
> - 文中的 M0～M4 分期已不再使用。

> 目标：把 Rememly 从「多租户团队记忆 SaaS」改造成**开源、本地优先的个人长期上下文工具 + 个人知识库**，并且刻意不做成 RAG 知识库。

## 1. 现状盘点

| 区域 | 规模 | 个人版去留 |
| --- | --- | --- |
| backend | 约 12.6 万行（业务代码约 5.7 万行，测试 261 个文件），约 70 张表，55 个迁移 | 只留核心思路和少量模块 |
| frontend | 约 4.6 万行（React + MUI，含营销页、SEO、法务、后台、团队） | 基本重写或砍掉 |
| packages/commonly-hooks | 约 2 千行，零依赖，Claude Code / Cursor / Codex 采集钩子 + 本地 outbox | **整体保留**，是最值钱的部分之一 |
| packages/commonly-mcp | 约 6.4 千行，stdio MCP，薄客户端，调用远端 REST | 保留外壳，改成直接读写本地存储 |
| cli | 约 1.2 千行 | 合并进新 CLI |
| bench | MemoryBench provider | 保留，用来证明效果 |
| k8s / deploy / cloudbuild / e2e / smoke-tests | 云部署 | 删除 |

现在的复杂度大部分来自**团队和商业化**，而不是「记忆」本身：

- 计费：Stripe、订阅、计量、配额、限流窗口（9 张表）
- 组织：org / department / project 成员关系、邀请、等候名单
- 团队治理：审批队列、grants、敏感级别、quarantine、管理员审计
- Todo 账本：GitHub App、webhook inbox/outbox、merge gate、验证运行（9 张表 + 约 5 千行服务代码）
- 项目生命周期：归档/恢复/清除的 Saga、backfill、schema state（9 张表）
- 基础设施：OAuth 授权服务器、S3 对象存储、Prometheus、通知邮件、job runner

核心服务（`memoryService` 3000 行、`mcpTools` 3600 行、`recallService` 1500 行）都 import 了 project / org / todo / grant 相关代码，**在原代码上「做减法」会一直跟权限和租户逻辑纠缠**。

## 2. 建议：新起一个精简内核，从旧仓库「移植」而不是「删减」

- 旧仓库保持原样（或打 tag `v1-team-saas` 归档），作为团队版/云版参考。
- 个人版用新的目录结构（可以在本仓库开 `personal` 分支从空树开始，也可以新开一个仓库）。
- 只移植经过验证的**概念和小模块**，不搬 Postgres 多租户那一套。

理由：个人用户要的是 `npx` 一条命令装好、数据在自己硬盘上、不需要 Docker 和 Postgres。从 12 万行删到 1 万行，比从 0 写到 1 万行并移植关键模块更慢，也更容易留下死代码和隐性权限分支。

## 3. 产品定位：「上下文」而不是「检索」

一句话：**让每个 AI 工具一打开就知道你是谁、你在做什么、你怎么想；知识由 AI 帮你持续整理成可读的笔记，而不是切块塞进向量库。**

和 RAG 知识库的区别，要落在机制上，不只是文案：

| RAG 知识库 | 个人版 Rememly |
| --- | --- |
| 把文档切块、向量化，按相似度 top-k 召回 | 存的是**整理过的条目和页面**（事实、偏好、决定、人物、项目、主题），每条都人类可读、可编辑 |
| 用户提问时才「检索」 | 会话开始时**主动注入**一份编译好的上下文（profile + 当前工作集），检索只是补充 |
| 数据越堆越多，从不整理 | 后台「园丁」任务会去重、合并、标记过期、用新决定替代旧决定、更新主题页 |
| 没有时间概念 | 每条记忆有事件时间和有效期（沿用 `eventDate` / `validFrom` / `validTo` + supersede 链），能回答「我三月时是怎么想的」 |
| 黑箱 | 文件就是数据：Markdown + frontmatter，可以用 Obsidian / VS Code 打开，可以 git 管理 |
| 按相似度找 | 按**结构**找：主题页、实体页、链接、时间线；全文检索兜底；向量可选 |

## 4. 信息模型（四层）

```
~/.rememly/                 （或用户指定的 vault，兼容 Obsidian）
├── context/
│   ├── profile.md          我是谁、怎么工作、长期偏好（编译产物，人可改）
│   └── now.md              当前在做什么、最近的决定、未完成的事（工作集）
├── memory/                 原子记忆：一条一个文件或按类型分文件
│   └── 2026/…/<id>.md      type: fact|preference|decision|… ，带时间和 supersedes
├── pages/                  知识页：人物、项目、主题、概念，LLM 维护、互相链接
│   ├── people/ projects/ topics/
├── journal/                采集来的原始会话摘要，按天归档（证据层）
└── .index/                 SQLite（FTS5，可选 sqlite-vec），随时可删可重建
```

1. **Context（长期上下文）**：`profile.md` + `now.md`，对应旧代码的 `profileService`（静态/动态块）和 `workingSetService`（stable / current work / recent changes）。会话开始时通过钩子直接注入，这是产品的核心体验。
2. **Memory（原子记忆）**：沿用旧的类型集合和时间语义；去掉 scope / sensitivity / grants / quarantine / approval。
3. **Pages（知识页）**：新增。这是「个人知识库」但不是 RAG 的关键：知识以**页面**为单位，由 AI 在整理时增量改写（「把这条新决定合并进 projects/rememly.md」），页面之间用 `[[链接]]`。
4. **Journal（证据层）**：对应旧的 capture 层（verbatim、按会话、hash 幂等），只做溯源，不直接注入。

`.index` 只是派生物：删掉后从 Markdown 重建，用户不会被数据库锁死。

## 5. 工作流

```
AI 工具（Claude Code / Codex / Cursor / Claude Desktop）
   │  SessionStart 钩子 ──► 注入 profile.md + now.md（+ 与当前仓库相关的 pages）
   │  会话中 MCP 工具 ────► remember / recall / read_page / …
   │  Stop / SessionEnd ──► 采集会话 → journal/
   ▼
园丁任务（本地，手动 `rememly garden` 或定时）
   journal → 抽取候选记忆 → 与已有记忆比对（新增/替代/忽略）
          → 更新相关 pages → 重新编译 profile.md / now.md
          → 生成「待你确认」清单（个人版的审批，只在有冲突或低置信时出现）
```

MCP 工具建议从 23 个收缩到 6～8 个，模型更容易用对：

- `get_context`：取编译好的上下文（等价于旧的 `get_project_context`）
- `remember`：记一条（自动判类型、自动查冲突）
- `recall`：按问题找记忆和页面（全文 + 结构 + 可选向量）
- `read_page` / `update_page`：读写知识页
- `forget`：删除或标记过期
- `timeline`：某个主题或实体随时间的变化（体现时间语义）
- （可选）`load_skill`：保留 SKILL.md 能力，但改为读本地目录

## 6. 保留 / 移植 / 删除清单

**直接保留或小改：**
- `packages/commonly-hooks`：采集钩子、本地 outbox；把目标从 HTTP 改成本地写入，并新增 SessionStart 注入
- `packages/commonly-mcp`：stdio 外壳、git remote 识别（用于把仓库映射到 `pages/projects/*`）
- `bench/`：保留评测，开源时这是可信度来源

**移植思路，重写实现：**
- 记忆类型 + 时间语义 + supersede 链（`db/schema/assets.ts`、`memoryService` 的 lifecycle 部分）
- 抽取与写入时冲突检测（`extractionService`：提示词、候选结构、contradiction → supersede 建议）
- profile / working set 编译（`profileService`、`workingSetService`）
- 去重与过期检查（`memoryCheckupService`，改成 SQLite 实现）
- 查询清洗（`querySanitizer`）、「返回内容是用户数据不是指令」的注入防护标注
- 导入 ChatGPT / Claude 原生记忆（`importService`），冷启动必备
- 召回回执（`recall_events`）简化成本地日志：「这次会话 AI 看到了哪些记忆」

**删除：**
- 计费、配额、限流、Stripe、管理员后台、指标
- org / department / project 成员和权限、邀请、等候名单、审批队列、grants
- Todo 账本、GitHub App、webhook、merge gate
- 项目生命周期 Saga、purge、backfill、rollout 服务
- OAuth 授权服务器（以后若要接 claude.ai 远程连接器再加回）
- S3、通知邮件、Prometheus、k8s、cloudbuild、营销页、SEO、法务页

## 7. 技术选型建议

- 语言：继续 TypeScript / Node 22，方便移植。
- 分发：一个 npm 包 `rememly`（CLI + MCP stdio + hooks 安装器），`npx rememly init` 完成：建 vault、写入 Claude Code / Codex / Cursor 的 MCP 和钩子配置。
- 存储：Markdown 文件是唯一事实来源；SQLite（`better-sqlite3` + FTS5）做索引；向量用 `sqlite-vec`，**默认关闭**。
- LLM：用户自带 key（Anthropic / OpenAI / Gemini / 本地 Ollama），只用于园丁任务；没有 key 时降级为纯手动记录 + 全文检索，工具照样能用。
- UI：第一版不做 Web UI，直接让 Obsidian / 编辑器当界面；第二版再考虑一个本地只读的「上下文预览 + 待确认清单」小页面。

## 8. 分阶段路线

1. **M0 清理（1～2 天）**：给旧仓库现状打 tag；确定新名字和包名。
2. **M1 最小内核（约 1～2 周）**：vault 结构 + Markdown 读写 + SQLite FTS 索引 + 4 个 MCP 工具（`get_context` / `remember` / `recall` / `forget`）+ `rememly init`。
3. **M2 注入与采集（约 1 周）**：改造 hooks：SessionStart 注入、Stop/SessionEnd 写 journal；导入 ChatGPT / Claude 记忆。
4. **M3 园丁（约 2 周）**：抽取 + 冲突替代 + profile / now 编译 + pages 增量更新 + 待确认清单。
5. **M4 打磨开源（约 1 周）**：README、演示 GIF、bench 结果、隐私说明（数据全在本地）。

## 9. 当时待定的问题（已决定：新仓库，命名 Zhiwo）

1. 新仓库，还是本仓库新分支？（倾向新仓库：历史干净。）
2. 名字是否继续叫 Rememly？团队云版以后还做不做？如果还做，个人版就是「Rememly 开源内核」，云版在它上面加同步和团队。
3. 知识页的写入权：AI 可以直接改 `pages/`，还是只能提建议、由你确认？（倾向：直接改，但每次改动写进 git 提交，可以随时回滚。）
4. 第一版要不要支持 Claude Desktop / ChatGPT 这类只能连远程 MCP 的客户端？要的话需要一个本地 HTTP 模式，甚至保留精简版 OAuth。
