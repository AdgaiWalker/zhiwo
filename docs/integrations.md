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
| W3 | **官方数据导出**：各家「导出我的数据」得到的压缩包 | 原文 | 手动导出，一条命令导入 | ChatGPT、Claude、Grok、Gemini 等网页端的全部历史 |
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
| Codex | 本地 MCP + 会话开始钩子注入 | W1 + W2 | 已完成（钩子没在真实 Codex 里跑过） |
| Cursor | 本地 MCP + 会话开始钩子（Cursor 有时不把内容交给模型） | W6；钩子只能提醒模型调用 `checkpoint`，拿不到原文 | 读已完成 |
| DeepSeek Harness（dsh） | 原生插件往系统提示里注入上下文；它的 MCP 客户端也能连我们（每个 MCP 服务器一个插件） | W1b：插件直接拿到每轮对话原文；它还能桥接运行已有的 Claude Code / Codex `hooks.json`，所以 W1 的钩子可能直接可用 | 待验证；目前是开发者预览版，插件接口可能变 |
| Gemini CLI | 本地 MCP（`zhiwo connect gemini-cli`） | W6 | 已完成 |
| 其他支持 MCP 的本地工具（Windsurf、Cline、Cherry Studio 等） | 本地 MCP：command `zhiwo`，args `mcp --client <名字>` | W6；能改接口地址的可用 W5 | 手动配置 |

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
