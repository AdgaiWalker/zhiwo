# 知我 Zhiwo：设计文档 v2

> 在 v1（[Rememly 移植笔记](history/rememly-porting-notes.md)）基础上，按新的要求调整：新仓库；同时支持本地 MCP、AI 网页客户端 connector 和个人 agent；把「你是谁」拆成语言、行为、知识、思维等维度；工程项目和个人内容分开；接入推特、飞书知识库、微信聊天记录等来源，用户逐项决定哪些可见。
>
> 文中「旧仓库」指 [QingJ01/Rememly](https://github.com/QingJ01/Rememly)。

## 0. 名字

| 候选 | 含义 | npm | GitHub 同名仓库 |
| --- | --- | --- | --- |
| **知我 Zhiwo**（推荐） | 「知我者谓我心忧」，名字就是产品承诺：让 AI 知道你。中文用户一眼懂，英文也好念 | 空 | 约 48 个，无知名项目 |
| Soulfile | 你的「灵魂文件」，类比 Dockerfile；和 agent 圈的 `SOUL.md` / `USER.md` 习惯呼应 | 空 | 约 33 个 |
| Selfhood | 自我、自性，偏英文社区 | 空 | 约 24 个 |

推荐 **Zhiwo / 知我**：仓库 `zhiwo`，命令 `zhiwo`，核心文件 `me.md`。
（只查过 npm 和 GitHub 同名仓库，商标和域名没查。）

## 1. 「你是谁」：自我模型（Self Model）

不是一堆零散记忆，而是按维度组织、每条都有证据和时间的模型：

| 维度 | 回答的问题 | 典型来源 | 产物 |
| --- | --- | --- | --- |
| **语言 Voice** | 你怎么说话、怎么写东西 | 推特、公众号、飞书文档、你自己发的微信消息 | 风格描述（用词、句式、语气、中英混用、标点习惯），分场景（推特 / 长文 / 私聊 / 工作群），加精选原句样本 |
| **行为 Behavior** | 你平时怎么做事 | AI 编程会话、git 提交、日历、工具使用 | 作息、工作流、常用工具、做事顺序、反复出现的习惯 |
| **知识 Knowledge** | 你懂什么、懂多深 | 飞书知识库、笔记、文章、会话 | 主题页 + 熟练度（精通 / 了解 / 正在学）；AI 据此决定解释到什么深度 |
| **思维 Thinking** | 你怎么想问题、看重什么 | 长文、决策记录、讨论 | 价值观、常用思维模型、对具体问题的立场（带时间，能看到观点变化）、决策时的取舍习惯 |
| **偏好 Preferences** | 你喜欢 / 不喜欢什么 | 所有来源 | 明确偏好（「回答别太长」「代码用 TS」） |
| **关系 People** | 你和谁打交道、关系如何 | 微信、飞书、会话 | 人物页（默认最高隐私，见第 4 节） |
| **当下 Now** | 你最近在忙什么 | 最近 7～14 天的一切 | `now.md` 工作集 |

每一条特征（trait）的结构：

```yaml
facet: thinking            # voice | behavior | knowledge | thinking | preference | people | now
claim: 倾向先做最小可用版本，再决定是否扩展
confidence: 0.8            # 证据越多越高；只出现一次的进「待观察」
evidence: [src:feishu/…#3, src:session/2026-11-02/…]   # 可溯源
valid_from: 2026-03-01     # 时间语义沿用旧 Rememly 的 validFrom / validTo / supersede
space: personal            # 见第 2 节
visibility: agents         # 见第 4 节
```

编译产物是一份按维度分节的 `me.md`（人可读、可改），以及每个维度的详细页。AI 拿到的是「编译好的你」，不是一堆检索片段。**你改 `me.md` 的权重最高**，园丁任务不会覆盖你手写的内容，只能提建议。

## 2. 工程和个人分开：空间（Space）

```
spaces/
├── personal/            我这个人：自我模型、生活、关系、个人知识
├── work/                职业身份：专业领域、工作方式、职业观点（不绑定具体仓库）
└── projects/<repo>/     工程项目：架构决定、约定、术语、踩过的坑（绑定 git remote）
```

- **项目空间**按 git remote 自动识别（沿用旧仓库的 repo 识别代码）。内容偏客观、可共享：以后想给团队或开源项目贡献者用，只导出这个目录即可，个人内容不会被带出去。
- **注入规则按场景决定**：
  - 在某个仓库里用 Claude Code / Codex：`projects/<repo>` + `work` + 自我模型中「编码相关」的部分（语言维度只取技术写作风格）。
  - 在 claude.ai / ChatGPT 闲聊：`personal` + `work`，不带项目细节。
  - 让 agent 替你写推特：语言维度里的推特风格 + 相关知识页。
- 一条内容只属于一个空间；跨空间只用链接引用，不复制。

## 3. 数据来源（Ingest Connectors）

原则：**原始数据只进本地，从不直接给 AI**。AI 看到的只有加工后的特征、页面和摘要，每条都能追溯到原始出处。

| 来源 | 接入方式 | 难点 / 风险 |
| --- | --- | --- |
| AI 编程会话 | 沿用旧仓库 `commonly-hooks`（Claude Code / Codex / Cursor） | 已有，改成写本地 |
| X / 推特 | **官方数据归档 zip 导入**（设置 → 下载数据存档）；增量可选用户自己的 API key | 官方 API 贵且限额严，第一版只做归档导入 |
| 飞书知识库 / 云文档 | 飞书开放平台，用户自建应用 + 用户授权，拉取指定知识空间的文档；按空间 / 目录勾选 | 需要用户自己建应用拿 app id；文档转 Markdown |
| 微信聊天记录 | **只接受用户导出的文件**（例如开源导出工具生成的 txt / csv / html，或手动导出），逐个会话勾选 | 没有官方接口。**不内置解密微信数据库**：违反微信条款，也有法律和安全风险 |
| 公众号 / 知乎 / 博客 | RSS 或文章链接、HTML 导入 | 简单 |
| Obsidian / Notion / Markdown 目录 | 目录监听 / 导出包 | 简单 |
| git 历史 | 本地仓库扫描（提交信息、改动类型、时间分布） | 只取元数据，适合行为维度 |
| 日历 | ICS 导入 / Google Calendar | 行为维度 |
| ChatGPT / Claude 原生记忆 | 沿用旧 `importService` | 已有 |

每个来源是一个插件：`fetch → normalize（统一成消息 / 文档 / 事件）→ 选择 → 抽取`。新增来源只需要写前两步。

## 4. 可见性：用户控制什么能被谁看到

三道闸门，从粗到细：

1. **导入时选择**：哪些微信会话、哪些飞书空间、推特要不要回复和转发。没勾选的从不进库。
2. **每条内容的可见级别**：
   - `vault`：只存档，不参与加工，也不给任何 AI（例如完整聊天原文）
   - `derive`：可以拿来提炼特征，但原文永不外发
   - `agents`：加工后的结果可以给 AI 用
   - `public`：可以出现在导出的公开档案里（比如以后的「AI 名片」）
3. **按客户端授权**：每个 connector 一个 token，token 绑定「空间 × 维度」。例如：
   - Claude Code：`projects/*` + `work` + 偏好 + 语言（技术写作）
   - ChatGPT：`personal` + `work`，**不含** people 维度
   - 个人 agent：全部 `agents` 级内容 + 写权限（可以帮你记）

**他人信息的处理**：
- 微信和群聊里别人的话，只用来理解上下文，不提炼成「那个人的特征」，人物页只记**你和他的关系**以及你主动写下的内容。
- 语言维度只学**你自己发的消息**。
- 抽取时默认把手机号、身份证、地址、金额等打码。

每次 AI 读取都记一条本地回执（沿用旧 `recall_events` 的思路），可以查「ChatGPT 昨天看到了我的哪些东西」。

## 5. 给 AI 用的出口（Egress Connectors）

| 客户端 | 方式 |
| --- | --- |
| Claude Code / Codex / Cursor / Gemini CLI 等本地工具 | stdio MCP + 会话开始钩子自动注入 `me.md` / `now.md` / 项目上下文 |
| claude.ai、Claude 桌面版、ChatGPT（connector / app）、其他网页客户端 | **远程 MCP（Streamable HTTP）+ OAuth 2.1**。旧仓库的 `routes/oauth.ts`（动态客户端注册 + PKCE）和 `mcp-readonly.ts`（ChatGPT 风格 `search` / `fetch`）可以直接精简后移植 |
| 个人 agent（OpenClaw、Hermes 之类，以及你自己的 agent） | 远程 MCP；另外提供**文件导出**：生成 `USER.md` / `SOUL.md` / `AGENTS.md` 等 agent 惯用文件，并保持同步 |
| 不支持 MCP 的地方 | 一键生成「自定义指令」文本（ChatGPT 自定义指令、Claude Project 指令、Gemini Gem） |

**网页客户端要求公网 HTTPS 地址**，和「数据在本地」有冲突。解决办法是同一个程序两种运行方式：

- **本地模式**：笔记本上运行，服务本地工具。
- **服务器模式**：同一套代码，用 Docker 部署在自己的 VPS / NAS 上，单用户 + SQLite，提供远程 MCP 和 OAuth。
- 两端靠 vault 同步（第一版用 git，之后再考虑端到端加密同步）。
- 临时方案：本地模式加 Cloudflare Tunnel 之类的内网穿透，也能让网页客户端连上。

MCP 工具（约 8 个）：
- `get_me(context)`：按当前场景返回编译好的自我模型
- `get_context(project?)`：当下状态和项目上下文
- `recall(query, facets?)`
- `remember(claim, facet?)`
- `read_page` / `update_page`
- `timeline(topic)`：观点或事情随时间的变化
- `forget`
- 再加一个 MCP prompt：`write_like_me(platform)`，用语言维度加原句样本，帮 agent 用你的口吻写东西

## 6. 内部结构

```
zhiwo/
├── packages/
│   ├── core/          vault 读写、自我模型、空间、可见性、SQLite 索引、园丁任务
│   ├── sources/       各数据来源插件：x-archive、feishu、wechat-export、git、ics、chatgpt-memory …
│   ├── server/        MCP（stdio + HTTP）、OAuth、REST、回执
│   ├── hooks/         从 commonly-hooks 移植
│   └── cli/           zhiwo init / import / garden / connect / export
└── apps/console/      （第二阶段）本地网页：来源勾选、可见性、待确认、回执查看
```

vault 目录：

```
~/zhiwo/
├── me.md  now.md
├── self/        voice.md behavior.md knowledge.md thinking.md preferences.md
├── spaces/      personal/ work/ projects/<repo>/
├── people/
├── journal/     会话和事件摘要（证据）
├── sources/     原始导入（vault 级，默认不外发，建议 .gitignore 或加密）
└── .zhiwo/      index.sqlite、回执、配置、token
```

## 7. 路线（调整后）

1. **M1 内核 + 本地 MCP**（已完成，2026-11-28）：vault、空间、`remember` / `recall` / `get_me` / `get_context`、`zhiwo init` 自动配置 Claude Code / Codex / Cursor，以及会话开始注入。
2. **M2 采集与自我模型 v0**：hooks 会话采集；导入 ChatGPT / Claude 记忆；园丁任务产出 `me.md` 的偏好、知识、当下三个维度。
3. **M3 远程 connector**：服务器模式 + OAuth，接 claude.ai 和 ChatGPT；按客户端授权的 token；导出 `USER.md` / `SOUL.md` 给个人 agent。
4. **M4 数据来源**：推特归档 → 语言维度；飞书知识库 → 知识维度；微信导出文件 + 逐会话勾选 → 语言、关系维度。
5. **M5 控制台**：来源勾选、可见性、待确认清单、回执查看。

先做 M1 到 M3 的原因：不接任何外部数据，光靠 AI 会话本身就能让工具变得有用；数据来源越多，隐私设计越要先跑通。

## 8. 还要定的

- 名字定 Zhiwo 吗？GitHub 仓库建在 `QingJ01/zhiwo`，还是单独建一个组织？
- 服务器模式第一版只给自己用，还是从一开始就按「任何人都能自部署」做文档和安装？
- 园丁任务用哪个模型：默认让用户自带 key，是否内置本地模型（Ollama）选项？
