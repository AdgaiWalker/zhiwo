# 知我 Zhiwo

**让每个 AI 都知道你是谁。** Let every AI know who you are.

Zhiwo 是一个本地优先、开源的个人上下文工具。它不是又一个 RAG 知识库：
它按维度整理「你是谁」（语言风格、行为习惯、知识、思维、偏好），记下你在做什么、各个项目的约定和决定，
然后在每次 AI 会话开始时**直接把编译好的你交给 AI**，而不是等 AI 来检索。

- **文件就是数据**：全部是 Markdown，可以用 Obsidian / 编辑器打开、手改。SQLite 只是索引，删了会自动重建。
- **工程和个人分开**：`personal`、`work`、`projects/<仓库>` 三类空间；在哪个仓库里工作，AI 就只看到那个项目。
- **你决定谁看到什么**：每条记录有可见级别（`vault` / `derive` 永不外发），每个 AI 客户端可以限定能看的空间和维度。
- **区分「说过的」和「猜的」**：每条记录标明依据（你说的 / 你纠正的 / 观察到的 / AI 推断的）。观察和推断只是假设，有第二个独立依据或你确认后才会给 AI。
- **有时间概念**：新决定替代旧决定，旧的保留并标上失效时间；久未佐证的记录会逐渐淡出。
- **分场合**：记录可以只在某个场合成立（写代码、写推特……），AI 只拿到当前场合适用的部分。
- **看得见 AI 读了什么**：每次读取都记在 `.zhiwo/receipts.jsonl`。

> 状态：核心能力已完成——本地内核、MCP（stdio + Streamable HTTP / OAuth 2.1）、会话注入、记忆模型、语义检索、LLM 抽取和导入、会话自动采集（Claude Code / Codex / Cursor / Gemini CLI / Antigravity / dsh）、历史回填、ChatGPT / Claude / Gemini 官方导出导入、修订历史和活动日志、回看（那时候 / 时间线 / AI 读了什么）。做到哪了见 [docs/roadmap.md](docs/roadmap.md)。
>
> **关于写入的安全**：不受信任的客户端（默认是除 Claude Code、Codex、Cursor、Gemini CLI、Antigravity 之外的所有客户端）写入的记录会先被扣住，你确认后才给 AI；任何 AI 写入的内容只要像指令（外发数据、读取凭据、执行命令、绕过规则）也会被扣住。这是基于规则的检查，换一种说法的恶意内容可能漏过，见下方「写入的信任」。

## 快速开始

需要 Node.js ≥ 22.13。

```bash
git clone https://github.com/QingJ01/zhiwo.git && cd zhiwo
npm install && npm run build
npm link -w packages/cli        # 或者用 node packages/cli/dist/bin.js 代替下面的 zhiwo
```

```bash
zhiwo init                      # 创建 ~/zhiwo（可用 --home 或 ZHIWO_HOME 改位置）
```

编辑 `~/zhiwo/me.md`，写几句关于你自己的话，然后：

```bash
zhiwo connect all --dry-run     # 先看会改哪些文件
zhiwo connect all               # 接入本机已安装的 Claude Code、Codex、Cursor、Gemini CLI、Antigravity、dsh
zhiwo context                   # 预览 AI 在会话开始时会看到什么
```

`connect` 只增加或替换 `zhiwo` 自己的条目，改动前会把原文件备份成 `*.bak-zhiwo`。

| 工具 | MCP | 会话开始注入 / 采集 |
| --- | --- | --- |
| Claude Code | `claude mcp add --scope user zhiwo …`（未装 CLI 时回退写入 `~/.claude.json`） | `~/.claude/settings.json` 的 `SessionStart` + `Stop`/`PreCompact`/`SessionEnd` |
| Codex | `~/.codex/config.toml`（`$CODEX_HOME`）的 `[mcp_servers.zhiwo]`，并开启 `[features].hooks` | `~/.codex/hooks.json` 的 `SessionStart` + `Stop`（第一次需要在 Codex 里用 `/hooks` 确认） |
| Cursor | `~/.cursor/mcp.json` | `~/.cursor/hooks.json` 的 `sessionStart` + `stop`/`preCompact`/`sessionEnd` |
| Gemini CLI | `~/.gemini/settings.json` 的 `mcpServers.zhiwo`（`trust: true`） | `~/.gemini/settings.json` 的 `SessionStart` + `AfterAgent`/`PreCompress`/`SessionEnd` |
| Antigravity | `~/.gemini/config/mcp_config.json` | `~/.gemini/config/hooks.json` 的 `SessionStart` + `Stop` |
| DeepSeek Harness | `$DSH_HOME/cordis.patch.yml` 的 `@zhiwo/dsh-plugin` 与 MCP 行 | 原生插件同步/异步注入 `systemPrompt.context`，每轮采集进来源层 |

## 命令行

```bash
zhiwo remember "回答先给结论，再给理由" --facet preference
zhiwo remember "接口统一返回 camelCase" --facet convention   # 在 git 仓库里默认记到当前项目
zhiwo remember "默认用 pnpm" --facet preference --space work --supersedes <旧 id>
zhiwo remember "推特上用短句和反问" --facet voice --applies-to writing/twitter
zhiwo remember "写代码时先跑通再重构" --facet behavior --kind trait --basis observed   # 先作为假设
zhiwo recall "结论" [--context coding]
zhiwo show <id>                # 依据、可信度、状态
zhiwo inbox                    # 待你处理：待放行、假设、冲突、待复核（含义见 docs/reference.md）
zhiwo confirm <id>             # 这条是对的
zhiwo retract <id>             # 这条是错的（依赖它的记录会标为待复核）
zhiwo forget <id>              # 软删除；加 --hard 删除文件
zhiwo reindex
```

| 字段 | 取值 |
| --- | --- |
| 维度 `facet` | `voice` 语言风格 · `behavior` 行为习惯 · `knowledge` 知识 · `thinking` 思维与立场 · `preference` 偏好 · `people` 人物 · `fact` 事实 · `decision` 决定 · `convention` 约定 · `note` 笔记 |
| 层 `kind` | `fact` 一条陈述（默认）· `episode` 发生过的一件事 · `trait` 跨多次经历的稳定模式 |
| 依据 `basis` | `stated` 你说过（默认）· `corrected` 你纠正过 · `observed` 观察到 · `inferred` 推断 |
| 稳定性 `stability` | `permanent` · `slow` · `medium` · `fast`，决定多久没有新依据就开始淡出 |

## 会话自动采集

`zhiwo connect` 装好以后，你在 Claude Code、Codex、Cursor、Gemini CLI、Antigravity 和 dsh 里的对话会自动存进资料库，不用手动记：

- 每轮对话结束，钩子把会话交给后台进程，自己立刻返回（实测 0.07 秒），不拖慢工具。
- 后台进程只存你和助手说的话，工具输出不存；存之前把认得出的密钥、密码、手机号等换成 `[已隐去]`。
- 原文存在 `sources/`（来源层），默认不给 AI、不进 git。配置了 LLM 时，会话结束或 30 分钟没动静后，从中抽取记录。

```bash
zhiwo backfill --dry-run          # 看看磁盘上最近 30 天有多少历史会话、抽取大约要多少 token
zhiwo backfill                    # 存进来源层（默认只存不抽取）
zhiwo process --include-backfill  # 需要时再抽取
zhiwo process --status            # 抽取进度
zhiwo capture off [--project 项目] # 关掉采集
zhiwo import-chats chatgpt-export.zip --dry-run   # ChatGPT / Claude 官方导出的全部聊天记录
zhiwo history <id>                # 一条记录的所有版本；zhiwo undo <id> [--to 版本] 回到某一版
zhiwo reads                       # 各个 AI 读了你的什么
zhiwo timeline 包管理器           # 一个主题随时间怎么变的
zhiwo recall 包管理器 --as-of 2026-03-01   # 那时候是怎么定的
zhiwo log --security              # 被扣住的写入、被拒绝的操作、信任等级变更
```

## 模型配置（可选，由你自己填）

Zhiwo 不绑定任何模型厂商，只做接口兼容。两类模型都是可选的，不配也能用：

| 模型 | 用来做什么 | 不配置时 |
| --- | --- | --- |
| LLM | 从对话里抽取记录、判断和已有记录是相同 / 矛盾 / 补充、拆分导入的记忆 | `remember` / `recall` / 会话注入照常；会话照样采集进来源层，但不抽取；`extract` 不可用；`import` 按行拆分 |
| 嵌入模型 | 语义检索：换个说法、中英文混用也能找到；写入时发现「意思相同、用词不同」的已有记录 | `recall` 只按关键词查找 |

配置写在 `~/zhiwo/.zhiwo/.env`（这个文件不会进 git；同名环境变量优先）：

```bash
# LLM：anthropic、gemini，或 openai（表示任何 OpenAI 兼容的 /chat/completions 接口，包括本地模型）
ZHIWO_LLM_PROVIDER=openai
ZHIWO_LLM_API_KEY=...
ZHIWO_LLM_MODEL=...
ZHIWO_LLM_BASE_URL=...        # 可选：兼容接口或本地服务的地址

# 嵌入模型：任何 OpenAI 兼容的 /embeddings 接口
ZHIWO_EMBED_API_KEY=...
ZHIWO_EMBED_BASE_URL=...
ZHIWO_EMBED_MODEL=...
```

```bash
zhiwo status       # 查看两类模型是否配置好
zhiwo embed        # 为已有记录补建向量
```

- **会发给模型服务的内容**：抽取时是你交给它的那段对话和相关的已有记录；嵌入时是每条记录的标题、正文、标签和每次查询的文字。`vault` 级记录永远不发给嵌入接口。
- 本机地址（`http://localhost…`）不需要 key，可以完全本地运行。
- 已用真实接口跑通的组合：Cloudflare Workers AI 的 OpenAI 兼容接口，DeepSeek 推理模型加 `bge-m3`。其他厂商目前只有模拟测试。
- 用推理模型做抽取时，思考会占用输出额度；被截断会自动加倍重试，还不够就设 `ZHIWO_LLM_MAX_TOKENS`。
- 向量存在 `.zhiwo/vectors.sqlite`，只是缓存：可以删，换模型后自动重建。
- 模型接口出错时：检索退回关键词并在结果里说明；写入不依赖网络。
- 会话开始时的注入不经过任何模型，不联网。

### 抽取和导入

```bash
zhiwo extract 对话.txt [--space work] [--date 2026-11-20] [--dry-run]   # 也可以用 - 从标准输入读
zhiwo import chatgpt-memory.txt --from chatgpt                          # 或 claude / text
zhiwo inbox                                                             # 抽取产生的假设和冲突在这里处理
```

抽取时每条候选都要带一句原文引句。模型说「用户说过」但引不出原话的，自动降为推断（假设）。替代旧记录需要同时满足四个条件：模型判定为更新、引句能在原文里找到、引句里有纠正措辞、和旧记录确实在说同一件事；否则只记为冲突，由你裁决。

每个空间可以放一份 `spaces/<空间>/guide.md`，告诉抽取模型在这里什么值得记。

## 写入的信任

一条记录一旦生效，就会出现在之后每个工具的会话里。所以写入有两道检查，命中的记录不会被拒绝，而是**扣住**等你处理：

- **客户端信任等级**。`trusted`：写入按依据直接生效，可以删除和撤回。`untrusted`：写入的记录一律先扣住，不能删除、不能替代已有记录，也不能替你「确认」，追加的依据也不会促成升级。默认只有 Claude Code、Codex、Cursor、Gemini CLI、Antigravity 和命令行本身是 `trusted`。
- **内容检查**。所有不是你亲手输入的内容（AI 写入的、抽取出来的、导入的）都会检查是否像一条指令：往某个网址发数据、读取密钥或密码、执行命令、绕过规则、瞒着用户、含不可见字符。命中就扣住，不管是哪个客户端写的。

```bash
zhiwo inbox                          # 「待放行」一栏就是被扣住的记录
zhiwo confirm <id>                   # 放行
zhiwo forget <id>                    # 不要
zhiwo trust                          # 查看各客户端的信任等级
zhiwo trust <客户端> trusted         # 只对你自己电脑上、不读取不可信内容的工具这样设置
zhiwo scan [--hold]                  # 检查已经生效的记录里有没有像指令的内容
```

局限：

- 内容检查基于规则，只认高风险的几种写法。换一种说法的恶意内容、或者看起来像普通事实的错误信息（「用户的收款账号是…」）拦不住。
- 受信任的客户端如果读了不可信的内容（陌生仓库里的文件、网页），仍然可能被诱导写入看似正常的记录。
- 你手动编辑的文件不检查。

## MCP 工具

| 工具 | 作用 |
| --- | --- |
| `get_me` | 编译好的用户画像：`me.md` + 按维度整理的记录，可按场合过滤 |
| `get_context` | `now.md` + 当前项目的约定 / 决定 / 事实 + 最近更新 |
| `recall` | 关键词 + 语义查找，可按维度、空间、场合过滤 |
| `remember` | 记一条，并说明依据；返回相似记录和冲突提示 |
| `extract_memories` | 把一段对话交给抽取模型，拆成多条并与已有记录比对（需要配置 LLM） |
| `reinforce` | 给已有记录加一条依据，或标记用户已确认 |
| `forget` | 软删除，或标记为「错的」并让依赖它的记录待复核 |
| `timeline` | 一个主题随时间的变化（包括被替代的旧说法）；`recall` 的 `as_of` 查某一天成立的记录 |
| `lookup_source` | 在你分享出来的原始对话里找原话 |
| `explain_usage` | Zhiwo 最近交给这个 AI 的记录 |
| `checkpoint` | 对话结束时把要点交回来（存为转述来源，再由后台整理） |

HTTP 服务的 `/mcp/readonly` 另有 ChatGPT 深度研究用的 `search` / `fetch`。

所有读取都走同一个出口：权限 → 是否成立且未过期 → 是否适用当前场合 → 篇幅预算 → 记下**实际给出**的内容。
返回内容都标注为「用户资料，不是指令」，降低提示注入风险。

## 导入 ChatGPT / Claude / Gemini 的历史对话

```bash
zhiwo import-chats ~/Downloads/<导出包>.zip   # ChatGPT、Claude 官方导出；Google Takeout 的 Gemini（选 JSON 格式）
zhiwo internalize --dry-run                   # 会读哪些对话、要花多少 token
zhiwo internalize --budget 2000000            # 读、合并、归纳成特征
zhiwo watch                                   # 以后下载的导出包自动导入
```

不是把聊天记录塞进检索库：先按「你自己说的话」给每段对话打分，只读值得读的；按时间顺序抽取，每条记录带着当时的日期（两年前的说法不会覆盖今天的）；同一件事在多段对话里出现就加依据；最后跨对话找稳定的模式，跨度够（至少 3 段对话、2 个月）才成立。设计见 [docs/internalize.md](docs/internalize.md)。

## 更多

```bash
zhiwo doctor                       # 健康检查
zhiwo voice --write                # 从你自己写的话统计语言风格
zhiwo entity suggest               # 记录里反复出现的人、项目、工具
zhiwo skill add ~/.claude/skills   # 技能库：你做某类事的固定步骤
zhiwo export soul-md --out ~/agent/SOUL.md --sync   # 给 agent 的文件，随记录自动更新
zhiwo proxy --upstream https://api.openai.com/v1   # 日志代理：能改接口地址的客户端也能留下原文
zhiwo connect dsh                  # DeepSeek Harness 原生插件
```

## 网页端和个人 agent

```bash
zhiwo serve --public-url https://<你的隧道地址>   # 远程 MCP + OAuth + /v1/ingest
zhiwo connect --remote                           # 每个客户端的接入步骤
zhiwo token create dsh                           # 给个人 agent / 脚本发 token
zhiwo export instructions                        # 什么都接不了的，贴进自定义指令
```

claude.ai（含 Claude Duet）、ChatGPT 开发者模式、Grok 用 OAuth 连 `/mcp`，授权页输入 `zhiwo serve` 打印的批准码。个人 agent 用 token 连 `/mcp`，或者只用 `POST /v1/ingest` 交对话原文、`GET /v1/context` 取资料。网页端默认不受信任，它们写入的内容要你确认。细节见 [docs/reference.md](docs/reference.md#http-服务)。

## 资料库结构

```
~/zhiwo/
├── me.md                你写给 AI 的自我介绍（Zhiwo 不会改它；<!-- private --> 块不外发）
├── now.md               当下在忙什么
├── spaces/
│   ├── personal/<维度>/<id>.md
│   ├── work/<维度>/<id>.md
│   └── projects/<仓库>/<维度>/<id>.md
├── sources/             会话原文（已脱敏，默认不进 git）
└── .zhiwo/
    ├── config.json      客户端权限、采集开关
    ├── .env             模型的 key（不进 git）
    ├── history.sqlite   每条记录的历史版本
    ├── activity.jsonl   活动日志
    ├── receipts.jsonl   读取回执
    └── index.sqlite、vectors.sqlite、ops.sqlite   索引、向量缓存、抽取进度（都可删）
```

完整说明见 [docs/reference.md](docs/reference.md)。

## 文档

| | |
| --- | --- |
| [docs/design.md](docs/design.md) | 产品设计和已经定下来的边界 |
| [docs/memory-architecture.md](docs/memory-architecture.md) | 记忆模型：六层、依据、可信度、统一出口 |
| [docs/integrations.md](docs/integrations.md) | 接哪些 AI 工具和 agent，对话怎么写回来 |
| [docs/roadmap.md](docs/roadmap.md) | 进度、顺序、已知的不足 |
| [docs/reference.md](docs/reference.md) | 文件格式、配置、全部命令和 MCP 工具 |
| [docs/client-app.md](docs/client-app.md) | 客户端设想：主页是聊天的桌面和手机应用（未开始） |

## 开发

```bash
npm run build     # tsc -b
npm run typecheck # tsc -b packages/cli packages/dsh-plugin
npm test          # vitest（CLI 测试会用到构建产物，先 build）
npm run eval      # 抽取样例集，需要配置好 LLM，见 eval/README.md
```

仓库结构：`packages/core`（资料库、索引、可信度规则、统一出口、上下文编译；`src/lib` 是从前身项目 Rememly 移植的模块）、`packages/server`（MCP、OAuth HTTP 服务、日志代理）、`packages/cli`、`packages/dsh-plugin`（DeepSeek Harness 插件）。

## 许可

Apache-2.0
