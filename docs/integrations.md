# 接入：让尽可能多的 AI 读到你、也把对话写回来

> 2026-11-29。目标有两个方向：**读**（AI 拿到关于你的上下文）和**写**（对话和观察回到 Zhiwo）。
> 写比读难，也更重要：没有持续写入，自我模型就不会生长。
> 各产品的能力来自公开资料，标了「待验证」的还没有实际接过。
> **现状（2026-11-29）**：服务器模式、OAuth、`checkpoint`、`/v1/ingest`、`/v1/context`、`search` / `fetch`、导出和技能模板都已实现，`zhiwo connect --remote` 打印每个客户端的接入步骤；还没有在任何真实的网页端或个人 agent 上实测。

## 1. 先看清一个限制

MCP 是「AI 调用工具」的协议：**服务器看不到对话，只能收到模型决定发给它的东西**。所以：

- 只靠 MCP，拿不到完整聊天记录；拿到的是模型转述的内容。
- 要拿到原文，只有四条路：工具自己的钩子、工具落在本地磁盘的会话文件、官方数据导出、浏览器里直接读页面。
- 因此每份来源要标明**保真度**：

| 保真度 | 含义 | 能用来做什么 |
| --- | --- | --- |
| `verbatim` 原文 | 钩子、本地会话文件、官方导出、浏览器扩展、日志代理拿到的原话 | 可以作为「用户说过」的引句依据；可以学语言风格 |
| `reported` 转述 | 模型通过工具提交的摘要或它复述的对话 | 只能作为观察或推断的依据；**不能**用来证明「用户说过」，也不用来学语言风格 |

另外，写入还受客户端信任等级约束：网页端和个人 agent 默认是不受信任的，它们写入的记录一律先扣住，等你在 `zhiwo inbox` 里放行（见 [reference.md](reference.md)）。这意味着从这些客户端来的转述内容不会自动进入其他工具的会话。

这条规则接在现有的抽取闸门上：`stated` / `corrected` 必须能在 `verbatim` 来源里找到引句。

## 2. 八条写入通道

按「能拿到多少、多可靠」排序：

| # | 通道 | 保真度 | 自动程度 | 覆盖 |
| --- | --- | --- | --- | --- |
| W1 | **钩子**：工具在对话结束 / 压缩前调用我们，带上会话文件路径 | 原文 | 全自动 | Claude Code、Codex；Cursor 只能做到提醒 |
| W1b | **原生插件**：运行在 agent 进程里的插件，能直接看到每一轮对话，也能往系统提示里加内容 | 原文 | 全自动 | 有插件体系的 agent 框架：DeepSeek Harness；OpenClaw 等开源 agent |
| W2 | **本地会话文件回填**：扫描工具留在磁盘上的历史会话（如 `~/.claude/projects/`、`~/.codex/sessions/`） | 原文 | 一条命令，可定期跑 | 所有把会话存在本地的工具；能把装 Zhiwo 之前的历史也补进来 |
| W3 | **官方数据导出与第三方知识库**：各家「导出我的数据」压缩包及文档/笔记（`zhiwo import-chats` / `zhiwo import-docs` / `zhiwo feishu`） | 原文（团队参考标为 `reported`） | 手动导出或开放平台增量同步，`watch` 自动导入 | ChatGPT、Claude、Grok、Gemini、DeepSeek、Twitter/X、微信、飞书文档与妙记、Notion、Obsidian |
| W4 | **浏览器扩展**：在你自己的浏览器里读对话页面，实时发给本机的 Zhiwo；也能在输入框旁注入上下文 | 原文 | 装好后全自动 | 任何网页端，包括不支持 connector 的 |
| W5 | **日志代理**：一个 OpenAI 兼容的本地代理，放在客户端和模型之间，转发的同时记录对话 | 原文 | 改一次接口地址后全自动 | 任何能自定义接口地址的客户端和自建 bot |
| W6 | **MCP 写入工具**：`remember`、`extract_memories`，再加一个 `checkpoint`（模型提交本次对话的要点和它记得的原话） | 转述 | 靠模型主动调用，不稳定 | 所有支持 MCP 的客户端 |
| W7 | **agent 技能 / 常驻指令**：给有自己云电脑和定时任务的个人 agent 装一个 Zhiwo 技能，让它每天或每次对话后把记录推过来 | 转述为主；agent 能读到自己的会话记录时是原文 | 装好后自动 | Claude Duet、OpenAI Dots、Meta Muse、Grok Bot、豆包等 |

所有通道最后都进同一个入口（第 4 节），之后走同一条加工流水线。

## 3. 各产品怎么接

「读」一栏是 AI 怎么拿到你的上下文；「写」一栏按上面的通道编号。

### 本地编程工具

| 产品 | 读 | 写 | 状态 |
| --- | --- | --- | --- |
| Claude Code | 本地 MCP + 会话开始钩子注入 | W1 + W2 | 已完成 |
| Codex | 本地 MCP + 会话开始钩子注入（`$CODEX_HOME`、`[features].hooks = true`） | W1 + W2 | 已完成 |
| Cursor | 本地 MCP + `sessionStart` 钩子 | W1（`stop` / `preCompact` / `sessionEnd`）+ W2（`~/.cursor/projects/*/agent-transcripts/`）+ W6 | 已完成 |
| Gemini CLI | 本地 MCP（`zhiwo connect gemini-cli`，`trust: true`）+ `SessionStart` 钩子 | W1（`AfterAgent` / `PreCompress` / `SessionEnd`）+ W2 + W6 | 已完成 |
| Antigravity | 本地 MCP（`~/.gemini/config/mcp_config.json`）+ `SessionStart` 钩子 | W1（`Stop`）+ W2（`~/.gemini/antigravity*/brain/*/.system_generated/logs/`）+ W6 | 已完成 |
| DeepSeek Harness（dsh） | 原生插件 `@zhiwo/dsh-plugin` 同步/异步往系统提示里注入上下文；MCP 客户端连我们 | W1b：插件脱敏后记下每轮对话并触发采集队列；结束时清理暂存 | 已完成 |
| 其他支持 MCP 的本地工具（Windsurf、Cline、Cherry Studio 等） | 本地 MCP：command `zhiwo`，args `mcp --client <名字>` | W6；能改接口地址的可用 W5（支持 OpenAI `/chat/completions`、`/responses` 和 Anthropic `/messages`） | 手动配置 |

### 网页端和应用

| 产品 | 读 | 写 | 说明 |
| --- | --- | --- | --- |
| claude.ai / Claude 桌面版（自定义 connector） | 远程 MCP + OAuth | W6 实时；W3 补全历史；W4 实时原文 | 服务端已实现，待实测 |
| ChatGPT（开发者模式的自定义 MCP 应用） | 远程 MCP；只读场景用 `/mcp/readonly` 的 `search` / `fetch` | W6；W3；W4 | 服务端已实现，待实测 |
| Grok（grok.com 的自定义 connector） | 远程 MCP，要求公网可达 | W6；W3；W4 | 待验证；官方文档说 Streamable HTTP 可以走隧道 |
| 豆包（「工作」里的自定义连接器，HTTP 传输） | 远程 MCP | W6；W4 | 待验证，只看到第三方教程 |
| Gemini、Kimi、DeepSeek 等没有自定义 connector 或不确定的 | `zhiwo export instructions` 贴进自定义指令 | W3（有导出的）；W4 | 导出已实现 |

### 个人 agent（主动找你、有自己的云电脑）

| 产品 | 读 | 写 | 说明 |
| --- | --- | --- | --- |
| Claude Duet | 远程 MCP connector | W6 + W7 | 待验证；它连接的是 Claude 的 connector 体系 |
| OpenAI Dots | ChatGPT 开发者模式里添加的 MCP 应用 | W6 + W7 | 待验证；Dots 有自己的云电脑 |
| Meta Muse | 在对话里让 Muse 自己写一个连到我们 MCP 的自定义连接器，并存成技能 | W6 + W7 | 待验证；没有「添加服务器」的表单，凭据在它的安全输入框里填 |
| Grok Bot | 远程 MCP | W6 + W7 | 待验证 |
| 小豆（字节的个人 agent，独立于豆包） | 待确认：没找到它支持 MCP、连接器或技能的官方说明；豆包「工作」的自定义连接器支持 HTTP 传输的 MCP，小豆可能沿用 | 支持连接器的话是 W6 + W7；否则只能靠 W4 或导出文本 | 待验证，资料最少 |
| OpenClaw、Hermes 等开源个人 agent | MCP + 同步 `USER.md` / `SOUL.md` | W6 + W7；能读到它们本地会话文件的用 W2 | — |

这类 agent 对我们最有价值的一点：它们**常驻并且能定时执行**。给它一条常驻指令或一个技能——「每天结束时，把今天和用户的对话要点、用户做的决定、你观察到的习惯，调用 Zhiwo 的 `checkpoint` 提交」——写入就不再依赖模型临时想起来。

### 通用

| 方式 | 给谁用 |
| --- | --- |
| MCP：本地 stdio，远程 Streamable HTTP + OAuth | 任何 MCP 客户端 |
| HTTP 入口：`POST /v1/ingest`（提交对话原文）、`GET /v1/context`（取上下文），Bearer token 由 `zhiwo token create` 发 | 自己写的 bot、脚本、自动化平台、没有 MCP 的 agent；`zhiwo export agent-skill` 生成教 agent 怎么调用的技能 |
| 日志代理（W5） | 任何 OpenAI 兼容客户端 |
| 文件：把导出文件丢进 `inbox/drop/`，或 `zhiwo ingest <文件>` | 一切能导出文件的东西 |
| 导出：`zhiwo export user-md` / `instructions`（`SOUL.md` 未做） | 只接受静态文本的地方 |

## 3b. 对照各家官方文档：能不能接、能不能写、能不能拿到聊天（2026-11-28 核对）

逐项按官方文档核对；官方没写的标「官方未写」，只有第三方说法的标「（第三方）」。读我们的记忆各家都没有障碍，问题在**能否调用写入工具（`checkpoint` / `remember` / `extract_memories`）**和**我们能否拿到它的聊天原文**。

### 网页端和 App

| 客户端 | 在哪添加自定义 MCP | 在哪能用 | 套餐 | 写入工具 | 认证 | 聊天原文 |
| --- | --- | --- | --- | --- | --- | --- |
| **Claude**（claude.ai / 桌面 / 手机） | 网页、桌面（手机添加 connector 为 beta，是否含自定义的未写）；团队版只有 Owner 能加 | 网页、桌面、iOS、Android，以及登录同一账号的 Claude Code | 所有套餐；免费版限 1 个 | 能。每组或每个工具设「始终允许 / 需要批准 / 禁用」；按 `readOnlyHint` / `destructiveHint` 分组 | OAuth（MCP 授权规范 2025-03-26 / 06-18 / 11-25），PKCE S256，支持 DCR 和 CIMD（推荐），回调 `https://claude.ai/api/mcp/auth_callback` | 官方导出：网页或桌面端申请，邮件链接 24 小时有效、需登录；不含上传的原文件 |
| **Claude Duet** | 不能单独加，用 Claude 账号里已连的 connector；**能否用自定义 connector 官方未写** | 独立的 iOS / Android App，电脑上走 claude.ai | Pro、Max、Ultra，限美国、印度、印尼、巴西、日本；团队和企业版暂无 | 发消息、付款、签署、删除前会先问；部分操作批准了也不做；没有逐个工具的权限设置 | 同 Claude | 和 Claude 共用记忆；**是否进 Claude 导出官方未写** |
| **ChatGPT** | **只能网页端**（chatgpt.com/plugins → 添加自定义 MCP 服务器） | 只写了网页；插件总体说明称网页、桌面、手机都可用，自定义 MCP 未单独说明 | **完整读写只有 Business、Enterprise / Edu；Pro 只能读和取**；Plus、Free 官方未写 | 写入默认每次确认，可在一段对话里记住批准；没标 `readOnlyHint` 的都算写入；高风险的可能直接拦下 | OAuth：RFC 9728 元数据、PKCE S256、优先 CIMD（也支持 DCR）、`resource` 参数在授权和换 token 时都带；要刷新 token 需支持 `offline_access`；回调 `https://chatgpt.com/connector_platform_oauth_redirect`（授权服务器支持 `iss` 时） | 官方导出：ZIP 内含聊天 JSON；邮件链接 24 小时、需登录、最长 7 天才到；商业 / 企业版要工作区所有者导出 |
| ChatGPT 深度研究 / 公司知识 | 同上 | — | — | 只读 | 同上 | API 文档要求 `search` + `fetch`（帮助中心说普通连接已不再需要）——我们的 `/mcp/readonly` 正是这两个 |
| **OpenAI Dots** | **官方未写**：只说能用账号里「已安装并启用的受支持插件」 | — | Pro、部分 Plus、Business、Enterprise / Edu；18 岁以上，不含欧洲经济区、英国、瑞士 | 后台调研只读；动作按插件权限、自动审核和自定义规则 | — | 和 ChatGPT 记忆双向同步，但 Dot 的记忆看不到也改不了；**导出官方未写**（只有企业版合规接口） |
| **Gemini**（gemini.google.com / App） | **只能网页**：设置 → Connected Apps → 添加自定义应用，填 MCP 服务器地址 | 网页添加后手机 App 也能用 | 个人 Google 账号、18 岁以上、**限美国、限英语**、需开启 Gemini 应用活动记录；**工作或学校账号不能用** | **写入一律要手动确认** | DCR，或手动填 Client ID / 密钥 | Google Takeout → 我的活动 → Gemini Apps；可一次或定期导出，可直接存到 Drive / Dropbox / OneDrive / Box；里面的文件格式官方未写 |
| Gemini Enterprise | 团队管理员添加 | — | 企业版 | 官方未写 | 只支持 Streamable HTTP；无认证或 OAuth 2.0，回调 `https://vertexaisearch.cloud.google.com/oauth-redirect` | — |
| **Grok**（grok.com / App） | 网页（+ → Connectors → Add connector）、iOS、Android（设置 → Connectors） | 同左 | 「所有 Grok 用户」；商业版由管理员在控制台开通 | **确认机制官方未写** | 官方只写「完成所需认证」，OAuth 或 API key 在 Grok 里走；SSE 或 Streamable HTTP，必须公网可达 | 官方 FAQ 称可在设置 → Data Controls 下载数据（页面无法直接打开，只见摘要）；**是否含全部对话、格式官方未写** |
| **Grok Bot** | 桌面 App 里「添加自定义 connector」：远程 HTTPS（URL、可选 Headers、OAuth Client ID）或本地命令；Bot 也能自己添加 | 云电脑上常驻 | X Premium、Super、Ultra | 「自动审核」逐个检查，需要时弹卡片：允许一次 / 始终允许 / 拒绝 | Headers 或 OAuth | 每个 Bot 有自己的记忆，没有记忆页面；**导出官方未写** |
| **Meta Muse** | 让 Muse 建「自定义连接器」，它会去取接口信息；凭据放在它的安全凭据库；Meta 不审核。**消费者帮助页没提 MCP**（开发者博客提到连接器可用 API 或 MCP 服务器） | iOS、Android、muse.ai、Mac | 美国 | 默认重要操作（如发邮件）要批准；连接器可设为只读；可按次、按任务、按连接器批准 | 走它自己的流程 | **有官方导出**：设置 → Data controls → 下载 Muse 数据（聊天、文件等）；记忆是可编辑的 `Memory.md`、`Soul.md`、`Identity.md` |
| **豆包「工作」** | 豆包工作客户端：插件·技能·伙伴 → 插件 → 添加 → 新建自定义连接器 | 豆包工作客户端只有 Windows / Mac；网页和手机能否用自定义连接器官方未写 | 官方未写 | 本地电脑模式可设「按需确认 / 始终询问 / 全部允许」；涉及钱、身份、安全设置强制确认 | **只有自定义 Headers**（没写 OAuth）；传输 HTTP 或 STDIO | **没有批量导出**，只能单个查看、复制、删除 |
| **小豆** | 官方文档没有 | 独立 App（iOS、Android），2026-11-24 邀请制公测（第三方报道） | — | — | — | 官方未写；第三方称能连抖音、短信、飞书、位置，有记忆中心 |

### 本地工具

| 客户端 | MCP 配置 | 写入 | 聊天原文 |
| --- | --- | --- | --- |
| Claude Code | `zhiwo connect claude-code` | 能，本机受信任 | 钩子带 `transcript_path`（已做） |
| Codex（CLI、IDE、ChatGPT 桌面 App 共用 `$CODEX_HOME` / `~/.codex/config.toml`） | `zhiwo connect codex` | 能 | Stop 钩子 + `[features].hooks = true`（已做）；**Codex 云端不跑本地钩子** |
| Cursor | `zhiwo connect cursor` | 能，本机受信任 | `stop` / `preCompact` / `sessionEnd` 钩子 + `agent-transcripts` 解析与回填（已做） |
| Gemini CLI | `zhiwo connect gemini-cli`（`~/.gemini/settings.json` 的 `mcpServers`；设为 `trust: true`） | 能，本机受信任 | `AfterAgent`、`PreCompress`、`SessionEnd` 钩子 + `.project_root` 与会话 JSON 解析（已做） |
| Antigravity | `zhiwo connect antigravity`（`~/.gemini/config/{mcp_config,hooks}.json`） | 能，本机受信任 | `Stop` 钩子 + `transcript_full.jsonl` / `transcript.jsonl` 解析（已做） |
| DeepSeek Harness | `zhiwo connect dsh`：在 `$DSH_HOME/cordis.patch.yml` 的标记之间加原生插件 `@zhiwo/dsh-plugin` 和 MCP 客户端行 | 能 | **原生插件**：监听 `session/event`，脱敏并只记人输入的消息和每轮最终回复，走和 Claude Code 一样的采集流程；`agent/created` 与同步兜底经 `ctx.systemPrompt.context` 注入上下文 |

### 结论

1. **能稳定拿到原文的**：本地的 Claude Code、Codex、Gemini CLI（待接）；官方导出的 ChatGPT、Claude、Gemini（Takeout，可定期）、Meta Muse（待支持）。
2. **拿不到原文的**：Duet、Dots、Grok Bot、豆包、小豆，以及 Grok（导出内容未确认）。这些只能靠模型调用 `checkpoint`。
3. **写入**：Claude 最好用（可设始终允许）；ChatGPT 的写入只有商业 / 企业 / 教育版，Pro 只读；Gemini 网页每次确认，且只限美国英语；豆包只认 Headers，用 `zhiwo token create` 发的 token。
4. **我们的服务端已满足的**：Streamable HTTP、RFC 9728、PKCE S256、DCR、CIMD、`resource`、`iss`、Bearer Headers、`search` / `fetch`。**还差的**：授权服务器元数据里没列 `offline_access`（Claude 和 ChatGPT 都靠它决定要不要刷新 token；我们总是发刷新 token，但最好列上）；写入工具没标 `destructiveHint`（Claude 的分组和 OpenAI 的应用规范都要求）。

### 因此要补的

2026-11-28 又补：DeepSeek Harness 原生插件、Meta Muse 导出的按结构导入（`--from muse`，Memory.md 作为记忆导入）、日志代理 `zhiwo proxy`（给能改接口地址的客户端拿原文）。

2026-11-28 已补：Gemini CLI 钩子采集、工具标注和 `offline_access`、Gemini Takeout 导入、导出文件夹自动导入（`zhiwo watch` 与桌面端下载目录监听）、技能模板里的每日 `checkpoint`。
2026-11-29 已补：DeepSeek（`chat_history.json`）、Grok、Markdown 对话、Twitter/X（`tweets.js`）、微信（默认 `local-only`）、飞书（本地 Docx/妙记与开放平台 Wiki/云盘/文档增量同步）、Notion（嵌套 ZIP/去 UUID）、Obsidian Vault 与 Mem0/AI 规则文件导入。剩下各平台真实导出包样本与真实企业飞书接口实测。

| 项 | 说明 |
| --- | --- |
| Gemini CLI 钩子采集 | SessionEnd / PreCompress 钩子读 `transcript_path`，加 Gemini 会话 JSON 的解析器 |
| 工具标注 | 每个工具都标 `readOnlyHint` 或 `destructiveHint`；元数据加 `offline_access` |
| Gemini Takeout、Meta Muse 导出的导入 | 两家格式都要拿真实导出包核对 |
| 导出文件夹自动导入 | 监视下载文件夹 / Drive 同步文件夹，认出导出包就导入 |
| 个人 agent 技能里的定时 `checkpoint` | 给 Duet、Dots、Grok Bot、Muse、豆包（豆包支持上传 SKILL.md） |
| DeepSeek Harness 原生插件 | 钩子桥接拿不到原文，要原文只能写插件 |

## 4. 统一入口

所有通道都把内容变成同一种东西再交给流水线（对应 backlog A1 的来源信封）：

```yaml
source_id: claude-code:session:6f1c…       # 通道 + 平台内的稳定 id；重复提交同一份不会重复写
kind: session | doc | chat | digest
channel: hook | plugin | backfill | export | extension | proxy | mcp | agent | api
client: claude-code | chatgpt | grok | duet | …
fidelity: verbatim | reported
occurred_at: 2026-11-28T…                  # 对话发生的时间
project: github.com/owner/repo             # 有的话
turns:                                     # 或 text: …
  - { role: user, text: …, at: … }
  - { role: assistant, text: … }
visibility: derive                         # 默认：可以用来提炼，原文不外发
```

- **幂等**：同一个 `source_id` 再次提交只更新尾部新增的部分。钩子会反复触发、导出包会重复导入、扩展会重复看到同一页，这三种情况都靠它不重复。
- **谁说的**：只有 `role: user` 的内容能作为「用户说过」的证据和语言风格样本；助手说的话只是上下文。
- **默认可见级别是 `derive`**：原文用来提炼，不直接给任何 AI。

## 5. MCP 这一侧怎么争取到最多

转述通道拿到多少，取决于工具怎么设计：

1. **服务器指令里写明时机**：对话开始读一次；用户表达偏好、做决定、纠正时立刻记；对话结束或话题切换时调用 `checkpoint`。
2. **`checkpoint` 工具**：一次提交本次对话的「用户原话摘录 + 要点 + 你观察到的」。带对话 id，可以反复调用，每次只追加新的。原话摘录单独成字段，标为 `reported`。
3. **读的时候顺带提醒**：`get_me` / `recall` 的返回末尾附一句「本次对话结束前请调用 checkpoint」。每次读都是一次提醒机会。
4. **只读客户端**：部分客户端的 connector 只允许读，或写操作要用户逐次批准。这些场景靠 W3 / W4 补。
5. **工具数量要少、描述要准**：网页端和个人 agent 通常同时挂着很多 connector，工具太多会被忽略。

## 6. 实现顺序

| 步 | 做什么 | 解锁 |
| --- | --- | --- |
| 1 | 统一入口 + 来源层（backlog A1、A3）| 所有通道的落点 |
| 2 | W1 钩子 + W2 本地会话回填 | Claude Code、Codex 的全部原文，含历史 |
| 2b | W1b DeepSeek Harness 插件（`@zhiwo/dsh-plugin`）：会话开始注入、每轮对话写入来源层、把 Zhiwo 的工具注册进去 | dsh 的读和原文写入；也是其他插件式 agent 的样板 |
| 3 | 服务器模式 + OAuth（B1、B2）+ `checkpoint` 工具 + HTTP 入口 | claude.ai、ChatGPT、Grok、豆包、Duet、Dots、Muse、Grok Bot 的读和转述写入 |
| 4 | W3 官方导出的导入器（先 ChatGPT、Claude） | 网页端的全部历史原文 |
| 5 | W7 给个人 agent 的技能和常驻指令模板 | 个人 agent 的定时写入 |
| 6 | W5 日志代理 | 自建 bot 和所有 OpenAI 兼容客户端 |
| 7 | W4 浏览器扩展 | 网页端实时原文；不支持 connector 的产品 |

浏览器扩展放最后，是因为它维护成本最高（各家页面结构一改就要跟），而前面几步已经能覆盖大部分内容。

## 7. 待确认

- 小豆是否支持 MCP 连接器或技能，没找到官方说明。
- DeepSeek Harness 的插件接口要以它的官方仓库为准：目前看到的资料是第三方教程，说插件是导出 `apply(ctx)` 的模块、在 `cordis.yml` 里注册。
- 标了「待验证」的产品，要等服务器模式做完后逐个实测，尤其是：是否允许写操作、是否每次要用户批准、对工具数量和返回长度的限制。
