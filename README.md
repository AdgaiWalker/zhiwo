# 知我 Zhiwo

**让每个 AI 都知道你是谁。** Let every AI know who you are.

Zhiwo 是一个本地优先、开源的个人上下文工具。它不是又一个 RAG 知识库：
它按维度整理「你是谁」（语言风格、行为习惯、知识、思维、偏好、人物关系）以及个人词汇表、程序性技能和各个项目的约定与决定，
然后在每次 AI 会话开始时**直接把编译好的你交给 AI**，而不是等 AI 来检索。

- **文件就是数据**：`me.md`、`now.md`、`glossary.md` 与 `spaces/**`、`sources/**`、`entities/**`、`skills/**` 全部是 Markdown，可以用 Obsidian 或任何编辑器打开、手改。SQLite 只是派生索引，删了会自动重建。
- **工程和个人分开**：`personal`、`work`、`projects/<仓库>` 三类空间；在哪个仓库里工作，AI 就只看到那个项目。
- **你决定谁看到什么**：每条记录有可见级别（`vault` / `derive` 原文永不外发），每个 AI 客户端可以限定能看的空间和维度；敏感对话还能设为 `local-only`，只允许本机模型处理。
- **区分「说过的」和「猜的」**：每条记录标明依据（你纠正的 / 你说过的 / 观察到的 / AI 推断的）。观察、推断和被扣留的内容只作假设，过门禁或确认后才给 AI；替代旧记录必须经过确定性证据闸门。
- **有时间概念与工作集**：新决定替代旧决定，旧的保留并标上失效时间，支持时间线与按历史日期回看；同时支持 L5 场合上下文包与置顶工作集（`zhiwo pin`），久未佐证的记录会逐渐淡出。
- **不止记事实，还建模你的口吻与做法**：基于本人原话统计生成语言风格卡与 `write_like_me`，沉淀实体协作关系，并通过先审后用的 `SKILL.md` 技能库复用固定工作流。
- **看得见 AI 读了什么**：每次向 AI 交付都经单一出口过滤，并将精确到 `id@rev` 的实际读取记录在 `.zhiwo/receipts.jsonl`。

> 状态：核心能力已完成——本地内核、MCP（stdio + Streamable HTTP / OAuth 2.1）、会话注入、记忆模型（L0–L5 上下文包与工作集置顶）、语义检索（含可选 `sqlite-vec`）、LLM 抽取与跨对话/按实体归纳、语言风格卡与 `write_like_me`、实体页与技能库、会话自动采集（Claude Code / Codex / Cursor / Gemini CLI / Antigravity / DeepSeek Harness）、历史回填、官方与第三方导出导入、来源级 `local-only` 云端隔离、修订历史和活动日志、回看（那时候 / 时间线 / AI 读了什么）。做到哪了见 [docs/roadmap.md](docs/roadmap.md)。
>
> **关于写入的安全**：不受信任的客户端（默认是除本机已接入的 Claude Code、Codex、Cursor、Gemini CLI、Antigravity、DeepSeek Harness 之外的所有客户端）写入的记录会先被扣住，你确认后才给 AI；任何 AI 写入的内容只要像指令（外发数据、读取凭据、执行命令、绕过规则）也会被扣住；AI 提议的技能只有人工 `approve` 后才能被加载。内容检查基于规则，换一种说法的恶意内容可能漏过，见下方「写入的信任与安全边界」。

## 和个人知识库、AI 记忆项目的区别

- **Obsidian 等个人知识库（PKM）**：给人自己读写和整理的笔记仓库——解决「**我攒了什么外部资料与思考**」。
- **Mem0 等 AI 记忆组件**：给单个应用开发者嵌在后端的事实存储——解决「**某一个 Bot 记住了某用户的哪些零散事实**」。
- **Zhiwo**：由你本机持有、跨所有 AI 客户端共用的受控自我模型与上下文内核——解决「**我是谁、怎么说话、怎么做事、在哪个项目守什么规矩，以及哪个 AI 能看哪一面**」。

| 维度 | Obsidian（及常见 RAG 插件） | Mem0 等 AI 记忆组件 | 知我 Zhiwo |
| --- | --- | --- | --- |
| **主权与视角** | 用户本地持有，主要为人而写 | **应用中心**：绑在单个产品后端/云端，换个工具不互通 | **用户中心**：本机持有，同一份自我模型接入 Claude Code、Codex、Cursor、网页端等所有工具 |
| **事实来源** | 本地原始 Markdown 笔记 | 向量库 / 图数据库（对用户近似黑盒） | 本地 Markdown 为唯一真值；SQLite 与向量库只是可删可重建的索引 |
| **记录内容** | 长文笔记、双链卡片、文献摘录 | 扁平原子事实（Facts）与可选实体关系 | [L0–L5 六层记忆](docs/memory-architecture.md) + 本人原话口吻与风格卡 + 词汇表 + 程序性技能 |
| **防幻觉与更新** | 人工维护；RAG 切片不区分说话人与时效 | LLM 自动增删改，单次推断易静默覆盖旧记忆 | 严格区分 `corrected > stated > observed > inferred`，AI 单次观察/推断先入假设且需原话引句与多道闸门校验 |
| **交付方式** | 全文检索或粗粒度向量切片直接塞原文 | 按语义相似度召回 Top-K 条事实 | 按「客户端 × 空间 × 场合 × 预算」编译 L5 上下文包；L0 原始会话默认不出库 |
| **多端安全与回滚** | 默认单机全信任，无多客户端分级隔离 | 默认调用方为可信后端，缺少抗跨端投毒设计 | 零信任单一出口、不可信端扣留与指令注入扫描、`local-only` 云端隔离、修订历史回滚与 `id@rev` 读取回执 |

两者的关系与边界（更多设计取舍见 [docs/design.md](docs/design.md)）：

- **与 Obsidian 天然互补**：`~/zhiwo` 本身就是普通 Markdown 目录，可以直接用 Obsidian 打开、浏览和手改（手改后索引会增量同步，并把改前版本记入修订历史；`me.md` 等手写文档不会被覆盖）；用 Obsidian 管外部资料图书馆，用 Zhiwo 编译并分发跨 AI 随身携带的「你自己」。
- **与 Mem0 场景不同**：开发商业 SaaS 时在单个产品后端存终端用户状态适合用 Mem0；而个人希望把自己的偏好、口吻、经验与项目约定掌握在本机、跨多款互不相通的 AI 工具安全复用，正是 Zhiwo 解决的问题。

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

或者直接跑交互式冷启动向导（自动建库、引导写核心档案、接入工具并预览可回填会话）：

```bash
zhiwo onboard                   # 或加 --non-interactive 只检查不提问
```

按需编辑 `~/zhiwo/me.md`（自我介绍）、`~/zhiwo/now.md`（当下工作集）和 `~/zhiwo/glossary.md`（个人词汇表），然后：

```bash
zhiwo connect all --dry-run     # 先看会改哪些文件
zhiwo connect all               # 接入本机已安装的 Claude Code、Codex、Cursor、Gemini CLI、Antigravity、dsh
zhiwo context                   # 预览 AI 在会话开始时会看到什么
```

`connect` 只增加或替换 `zhiwo` 自己的条目，改动前会把原文件备份成 `*.bak-zhiwo`。

| 工具 | MCP | 会话开始注入 / 采集 |
| --- | --- | --- |
| Claude Code | `claude mcp add --scope user zhiwo …`（未装 CLI 时回退写入 `~/.claude.json`） | `~/.claude/settings.json` 的 `SessionStart` + `Stop` / `PreCompact` / `SessionEnd` |
| Claude Desktop | 应用标准 MCP 配置文件 `claude_desktop_config.json` | 经 MCP + `checkpoint` 交回会话（桌面应用默认内置信任） |
| Codex | `~/.codex/config.toml`（`$CODEX_HOME`）的 `[mcp_servers.zhiwo]`，并开启 `[features].hooks` | `~/.codex/hooks.json` 的 `SessionStart` + `Stop`（第一次需要在 Codex 里用 `/hooks` 确认） |
| Cursor | `~/.cursor/mcp.json` | `~/.cursor/hooks.json` 的 `sessionStart` + `stop` / `preCompact` / `sessionEnd` |
| Gemini CLI | `~/.gemini/settings.json` 的 `mcpServers.zhiwo`（`trust: true`） | `~/.gemini/settings.json` 的 `SessionStart` + `AfterAgent` / `PreCompress` / `SessionEnd` |
| Antigravity | `~/.gemini/config/mcp_config.json` | `~/.gemini/config/hooks.json` 的 `SessionStart` + `Stop` |
| DeepSeek Harness | `$DSH_HOME/cordis.patch.yml` 的 `@zhiwo/dsh-plugin` 与 MCP 行 | 原生插件同步/异步注入 `systemPrompt.context`，每轮采集进来源层 |

## 日常命令

### 记录与检索

```bash
zhiwo remember "回答先给结论，再给理由" --facet preference
zhiwo remember "接口统一返回 camelCase" --facet convention   # 在 git 仓库里默认记到当前项目
zhiwo remember "默认用 pnpm" --facet preference --space work --supersedes <旧 id>
zhiwo remember "推特上用短句和反问" --facet voice --applies-to writing/twitter
zhiwo remember "熟悉 Tokio 调度机制，正在学 Pin" --facet knowledge --proficiency learning
zhiwo remember "写代码时先跑通再重构" --facet behavior --kind trait --basis observed   # 先作为假设
zhiwo recall "结论" [--context coding] [--as-of 2026-03-01]
zhiwo show <id>                # 依据、可信度、状态、替代关系
zhiwo reindex                  # 从 Markdown 重建全文索引
```

### 上下文预览、工作集与置顶

```bash
zhiwo me                       # 预览 me.md
zhiwo now                      # 预览 now.md（稳定背景 / 进行中 / 最近变化）
zhiwo now --propose            # 根据近期活跃记录生成 .zhiwo/now.proposed.md 工作集草案
zhiwo now --apply              # 备份原 now.md（保留 <!-- private --> 私有块）并应用草案
zhiwo glossary                 # 预览个人词汇表 glossary.md
zhiwo context [--pack --context coding] [--task "quasar"] [--budget 1600]
                               # 预览会话注入或 L5 上下文包（--pack / --task）
zhiwo pin <id> [--context coding]  # 置顶记录（无论是否开 --pack 都优先交付，每场合最多 5 条）
zhiwo pin on                   # 开启默认以 L5 上下文包注入会话开始钩子
zhiwo pin list                 # 查看已置顶的记录
```

### 待处理、去重、历史与控制台

```bash
zhiwo inbox [-i]               # 查看待放行、假设、冲突、待复核；加 -i 进入单键交互审阅
zhiwo ui [--port 8789]         # 启动仅限本机 127.0.0.1 访问的网页控制台（收件箱、去重、回执、修订）
zhiwo compact [--apply]        # 聚合同义/重复记录与待裁决冲突对；--apply 合并保留历史
zhiwo confirm <id>             # 确认是对的，或放行被扣住的记录
zhiwo flag <id> "待核实原因"   # 随手标为待核实进收件箱（--clear 取消）
zhiwo retract <id>             # 标为错的（依赖它的记录会标为待复核）
zhiwo forget <id> [--hard]     # 软删除；加 --hard 删除文件；或按 --source/--space/--query 批量预览/遗忘
zhiwo history <id>             # 查看一条记录的所有修订版本
zhiwo undo <id> [--to 版本]    # 回到某一版（--last-batch 可一键回滚最近一次批量治理）
zhiwo reads                    # 各个 AI 实际读过哪些记录（含版本号）
zhiwo timeline 包管理器        # 一个主题随时间怎么变化的
zhiwo journal [--write]        # 按日期查看 L1 经历/带日期决定（--write 派生 journal/yyyy/mm/dd.md）
zhiwo recall 包管理器 --as-of 2026-03-01   # 还原那天成立的记录与历史文字
zhiwo log --security           # 查看被扣住的写入、被拒绝的操作、信任等级变更
zhiwo doctor [--fix]           # 健康检查：积压、冲突、断链、失败队列、模型与配置
```

| 字段 | 取值 |
| --- | --- |
| 维度 `facet` | `voice` 语言风格 · `behavior` 行为习惯 · `knowledge` 知识 · `thinking` 思维与立场 · `preference` 偏好 · `people` 人物 · `fact` 事实 · `decision` 决定 · `convention` 约定 · `note` 笔记 |
| 层 `kind` | `fact` 一条陈述（默认）· `episode` 发生过的一件事 · `trait` 跨多次经历的稳定模式 |
| 依据 `basis` | `stated` 你说过（默认）· `corrected` 你纠正过 · `observed` 观察到 · `inferred` 推断 |
| 稳定性 `stability` | `permanent` · `slow` · `medium` · `fast`，决定多久没有新依据就开始淡出 |

## 会话自动采集与历史内化

`zhiwo connect` 装好以后，本地工具里的对话会按 L0 来源层管线自动沉淀：

- **实时入队，不拖慢对话**：每轮结束钩子只把会话写入队列并唤醒后台进程，自己立刻返回（实测 0.07 秒）。
- **只存原文，落盘前脱敏**：只保留你与助手说的话（不存工具输出与系统标签）；用户粘贴段落单独标记，不算本人原话；常见密钥、令牌与手机号等在写盘前替换为 `[已隐去:类型]`。
- **回填、导入与自动内化**：来源层 `sources/` 默认永不直给 AI、不进 git。配置 LLM 后可自动或按预算跨对话整理（设计见 [docs/internalize.md](docs/internalize.md)）：先对本人原话打分挑选对话，再按当年日期顺序抽取，合并重复依据，最终仅当模式跨至少 **3 段对话且跨越 2 个月** 才升格为稳定特征。

```bash
zhiwo backfill --dry-run [--local-only]           # 预览磁盘上最近 30 天历史会话与估算 token
zhiwo backfill [--local-only]                     # 存进来源层（默认只存不抽取）
zhiwo import-chats chatgpt-export.zip --dry-run   # 导入 ChatGPT / Claude / Gemini / DeepSeek / Grok / Twitter(X) / 微信 / Muse
zhiwo import-docs ./notion-or-feishu --dry-run    # 导入飞书 .docx/妙记(.txt/.srt)、Notion（嵌套 zip/去 UUID）、Obsidian
zhiwo feishu status | config | sync               # 配置并增量同步飞书开放平台知识库、云盘目录、文档与妙记
zhiwo watch [--internalize --budget 2000000]      # 监听 ~/Downloads 新导出包自动导入（桌面端同步支持开关与目录监听）
zhiwo process --include-backfill [--status]       # 处理采集队列与来源抽取
zhiwo internalize --budget 2000000 [--dry-run]    # 分拣、按时间顺序抽取、跨对话归纳特征
zhiwo capture off [--project 项目]                # 关闭全局或某项目的会话采集
```

### 来源隐私开关（云端模型逐项隔离）

包含敏感信息或他人对话的来源可以标为 `local-only`：未配置本机地址模型时（如 Ollama），抽取流水线和云端向量嵌入会自动跳过这些来源，不向任何外部 API 发送原文。

```bash
zhiwo sources list | show <来源> | search <词>    # 查看来源或在本地原文中检索
zhiwo sources local-only <来源> [--client chatgpt] # 禁止该来源发往云端模型
zhiwo sources allow-cloud <来源>                   # 允许发往云端模型
zhiwo sources share <来源> | unshare <来源>        # 显式开关 AI 能否通过 lookup_source 查原文
```

## 自我模型：语言风格、实体与技能

```bash
zhiwo voice --write [--context writing/twitter]   # 仅从本人原话统计风格卡（支持按场合独立分卡并输出 pages/voice/）
zhiwo voice --accept 1,3 [--context writing/twitter]   # 挑选确认后的原句样本，才会在 write_like_me 等场景交给 AI
zhiwo entity add "张三" --kind person --alias 张工 # 合并同一实体别名
zhiwo entity suggest                              # 发现记录里反复出现的人、项目与工具
zhiwo entity show "张三" [--write]                # 汇总跨空间的所有相关记录并生成实体页
zhiwo entity consolidate                          # 按实体归纳稳定特征（person 类仅归纳与你的协作/相处关系）
zhiwo skill add ~/.claude/skills                  # 导入个人技能库（SKILL.md）
zhiwo skill proposed                              # 查看 AI 提议的技能（未批准不会被检索和加载）
zhiwo skill approve <技能名>                      # 人工批准技能生效
```

## 模型配置与记忆抽取

Zhiwo 不绑定任何模型厂商，只做接口兼容。LLM 和嵌入模型都是可选的，不配也能照常记录、关键词检索和注入会话：

| 模型 | 用来做什么 | 不配置时 |
| --- | --- | --- |
| LLM | 从对话里抽取记录、判断同义 / 矛盾 / 补充、跨对话和按实体归纳、拆分导入记忆 | `remember` / `recall` / 会话注入照常；会话照样采集进来源层但不抽取；`extract` 不可用；`import` 按行拆分 |
| 嵌入模型 | 语义检索：换个说法、中英文混用也能找到；写入时发现相似记录 | `recall` 仅按关键词查找 |

配置写在 `~/zhiwo/.zhiwo/.env`（不会进 git；同名环境变量优先）：

```bash
# LLM：anthropic、gemini，或 openai（任何 OpenAI 兼容的 /chat/completions 接口，含本机服务）
ZHIWO_LLM_PROVIDER=openai
ZHIWO_LLM_API_KEY=...
ZHIWO_LLM_MODEL=...
ZHIWO_LLM_BASE_URL=...        # 可选：兼容接口或本机地址（如 http://localhost:11434/v1）

# 嵌入模型：任何 OpenAI 兼容的 /embeddings 接口
ZHIWO_EMBED_API_KEY=...
ZHIWO_EMBED_BASE_URL=...
ZHIWO_EMBED_MODEL=...
```

```bash
zhiwo status       # 查看资料库与两类模型配置
zhiwo embed        # 查看向量路径（JS / sqlite-vec）并为缺失记录补建向量
```

- **隐私与本机运行**：`vault` 级记录绝不发往 LLM 或嵌入接口；`local_only` 来源只允许使用本机环回地址（`localhost` / `127.0.0.1` / `::1`）的 LLM 与嵌入服务，且本机地址无需填写 API Key。
- **降级与容错**：会话开始注入完全离线，不依赖任何模型；模型接口报错时 `recall` 自动退回关键词并在返回中注明，写入永不依赖网络。
- **推理模型调参**：推理过程占用输出额度时，被截断会自动加倍重试一次，还不够可设 `ZHIWO_LLM_MAX_TOKENS` 或通过 `ZHIWO_LLM_EXTRA_BODY` 传厂商参数。

```bash
zhiwo extract 对话.txt [--space work] [--date 2026-11-20] [--dry-run]   # 也可以用 - 从标准输入读
zhiwo import chatgpt-memory.txt --from chatgpt                          # 或 claude / mem0 / rules / text
zhiwo import ./my-repo --from rules --dry-run                           # 扫描 CLAUDE.md / .cursorrules / AGENTS.md / USER.md / Memory.md
```

抽取时每条候选必须带一句原文引句：模型标为「用户说过」但在本人原话中引不出原句的，自动降级为推断（假设）。替代旧记录必须同时满足**四道门禁**：模型判定为更新、引句能在原文中找到、引句带纠正措辞、且确定与旧记录在说同一件事；否则只记为冲突由你裁决。每个空间可放一份 `spaces/<空间>/guide.md` 指导抽取重点。

## 写入的信任与安全边界

一条记录一旦生效，就会出现在之后每个工具的会话里。所以写入有三道防御，命中的内容不会静默丢失，而是停在待审区等你裁决：

1. **客户端信任等级**：默认仅命令行 `cli` 及本机接入的 `claude-code`、`codex`、`cursor`、`gemini-cli`、`antigravity`、`dsh` 为 `trusted`（受信任写入按依据生效）；其他所有客户端与网页端默认为 `untrusted`——写入一律先扣住（`held_for`），不能删除、不能替代旧记录、不能替用户确认，追加的依据也不会促成假设升级。
2. **指令注入扫描**：所有非本人手输的内容（AI 写入、对话抽取、导入记忆、技能说明及 `reinforce` 引句）都会检查高风险指令写法：外发 URL、窃取密钥/密码、执行命令、绕过规则、隐瞒用户、不可见字符与可疑长编码。命中即扣住。
3. **技能审批与 MCP 删改保护**：技能是给 AI 直接执行的步骤，AI 通过 `save_skill` 写入的任何技能一律留在 `skills/.proposed/`，必须由你在命令行执行 `zhiwo skill approve <名称>` 后才能被检索和加载；同时通过 MCP 接入的本机助手调用 `forget` 删除你亲手写下、已确认或过往会话的记录时，会被自动降级为「标为待复核」交由你在收件箱确认，防止读到不可信网页或仓库后被诱导删改已有约束。

```bash
zhiwo inbox [-i]                     # 查看或单键交互处理待放行、假设、冲突、待复核
zhiwo trust                          # 查看各客户端的信任等级和权限范围
zhiwo trust <客户端> trusted         # 仅对本机可控、不乱读外部不可信内容的工具提升信任
zhiwo scan [--hold]                  # 扫描已生效记录中的疑似指令写法
```

局限：规则扫描只拦截已知高风险写法，换一种表达的恶意内容或看似正常的虚假事实（如篡改账号信息）仍可能绕过；受信任的本机客户端在阅读陌生仓库或网页后仍可能被间接诱导新增看似正常的记录；你手动编辑的文件不作检查。

## 网页端、多端同步、日志代理与个人 agent

```bash
zhiwo serve --public-url https://<你的隧道地址>   # 远程 MCP + OAuth 2.1 + HTTP/Sync API
zhiwo sync https://<你的服务器地址> [--include-sources]
                                                 # 多设备增量同步非 vault 记录与历史
zhiwo connect --remote                           # 打印 claude.ai / ChatGPT / Gemini / Grok / agent 接入步骤
zhiwo token create <客户端名>                    # 为个人 agent 或脚本签发访问 token
zhiwo proxy --upstream https://api.openai.com/v1 [--inject]
                                                 # 日志代理：兼容 OpenAI/Anthropic，转发对话并存入来源层
zhiwo export user-md --out ~/agent/USER.md --sync
zhiwo export soul-md --out ~/agent/SOUL.md --sync
zhiwo export instructions                        # 给无 MCP 能力的客户端生成简短自定义指令
```

claude.ai（含 Claude Duet）、ChatGPT、Gemini、Grok 网页端可通过 OAuth 连接 `/mcp`（或仅将 ChatGPT 深度研究连到只读 `/mcp/readonly`），授权页输入 `zhiwo serve` 启动时打印的批准码即可；网页端客户端默认 `untrusted`。两台电脑或本地与 VPS 之间可直接运行 `zhiwo sync <地址>` 经 `/v1/sync/pull`、`/v1/sync/push` 增量同步（仅接受 `trusted` 且具备全库读写权限的 token，自动排除 `vault` 记录与 `local-only` 来源并保留历史版本），避免直接 Git 合并 SQLite 文件。个人 agent 可用 token 调 MCP，或直接对接 `POST /v1/ingest` 提交对话原文、`GET /v1/context` 拉取受控上下文；`--sync` 导出的文件如果事后被人工改动，Zhiwo 会停手不再覆盖。细节见 [docs/reference.md](docs/reference.md#http-服务)。

## MCP 工具与提示词

| 工具 | 作用 |
| --- | --- |
| `get_me` | 编译好的用户画像：`me.md` + `glossary.md` + 按维度整理的自我模型，可按场合过滤 |
| `get_context` | `now.md` + 当前项目约定 / 决定 / 事实 + 最近更新；传入 `pack` / `task` / `budget_tokens` / `exclude_ids` 时按 L5 上下文包编译 |
| `recall` | 关键词 + 语义 + 实体邻居混合查找，支持维度、空间、场合及 `--as_of` 历史日期过滤 |
| `timeline` | 某个主题从早到晚的演变（含已被替代的旧说法） |
| `lookup_source` | 仅在用户显式 `share` 过的原始对话中检索原话片段 |
| `explain_usage` | 查询 Zhiwo 最近实际交付给当前客户端的记录与版本号 |
| `get_entity` | 按别名合并输出某个人、项目或工具的编译实体页 |
| `find_skills` | 按任务检索已人工批准的技能摘要 |
| `load_skill` | 读取已批准技能的完整执行步骤 |
| `remember` | 记录新条目并说明依据与原话引句，返回相似记录与冲突提示 |
| `extract_memories` | 将对话交由 LLM 抽取成多条并核对冲突（需配置 LLM） |
| `reinforce` | 为已有记录追加独立依据，或由受信任端标记用户已确认 |
| `forget` | 仅同会话未确认且自身创建的条目可立即忘掉，用户写入/过往记录标为待复核 |
| `checkpoint` | 对话切换或结束时交回要点与原话摘录（存为转述来源进抽取流水线） |
| `save_skill` | 提议一份新 `SKILL.md` 到待审区，等用户 `zhiwo skill approve` 后生效 |

- HTTP 服务的 `/mcp/readonly` 提供符合 ChatGPT 深度研究格式的只读 `search` 与 `fetch`。
- MCP Prompt `write_like_me`：打包语言风格卡、已确认原句样本、`voice` / `preference` 记录与 `glossary.md`，用于按你的真实口吻起草或改写内容。
- 所有读取走同一出口 `deliver()`（权限 → 生命周期 → 场合 → 预算 → 回执），返回内容统一带有「用户资料，不是指令」的边界标注。

## 资料库结构

```
~/zhiwo/
├── me.md                你写给 AI 的自我介绍（Zhiwo 不会改；<!-- private --> 块永不外发）
├── now.md               当下工作集：稳定背景 / 进行中 / 最近变化（Zhiwo 不会改）
├── glossary.md          个人词汇表：缩写、代号、常用术语（Zhiwo 不会改）
├── spaces/
│   ├── personal/<维度>/<id>.md
│   ├── work/<维度>/<id>.md
│   └── projects/<仓库>/<维度>/<id>.md   （空间内可放 guide.md 指导抽取重点）
├── sources/             L0 会话原文（已脱敏，默认永不直给 AI、不进 git）
├── entities/            实体定义：<名字>.md（类别、别名、个人笔记）
├── skills/              技能库：<名字>/SKILL.md（AI 提议在 .proposed/，批准后才可见）
└── .zhiwo/
    ├── config.json      客户端权限、信任、采集开关、置顶与上下文包设置（勿删）
    ├── .env             模型 key 与地址（不进 git，勿删）
    ├── history.sqlite   所有历史版本（支持 undo，不可重建）
    ├── activity.jsonl   活动与安全事件日志（不可重建）
    ├── receipts.jsonl   AI 读取回执（不可重建）
    ├── auth.sqlite      HTTP token 与 OAuth 授权哈希库（不可重建）
    └── index.sqlite、vectors.sqlite、ops.sqlite   全文索引、向量缓存、抽取游标（均可删重建）
```

完整文件格式与命令参数见 [docs/reference.md](docs/reference.md)。

## 文档

| 文档 | 内容 |
| --- | --- |
| [docs/design.md](docs/design.md) | 产品定位、自我模型、空间与可见性边界 |
| [docs/memory-architecture.md](docs/memory-architecture.md) | 记忆分层（L0–L5）、认识论依据、可信度与统一出口 |
| [docs/integrations.md](docs/integrations.md) | 接入的 AI 工具、网页端、个人 agent 与采集方案 |
| [docs/internalize.md](docs/internalize.md) | 从历史对话打分分拣、按时间抽取到跨对话特征归纳的设计 |
| [docs/architecture.md](docs/architecture.md) | 包依赖、模块分层、单一规则守则与架构测试契约 |
| [docs/roadmap.md](docs/roadmap.md) | 阶段进度、下一步顺序与已知不足 |
| [docs/reference.md](docs/reference.md) | 文件格式、配置项、环境变量、全量 CLI 命令与 MCP 工具 |
| [docs/client-app.md](docs/client-app.md) | 桌面客户端设想：对话首页、治理与观测中心、本机 Agent 自动接入与多端 Connector（实施架构见 [docs/plans/desktop-app.md](docs/plans/desktop-app.md)） |

## 开发

```bash
npm install
npm run build                               # tsc -b + Electron 渲染端构建
npm run desktop                             # 启动知我 Zhiwo 桌面端（对话首页、治理与观测、本机检测接入、Claude/ChatGPT Connector 向导）
npm run typecheck                           # tsc -b + desktop renderer 类型检查
npx tsc -p tsconfig.test.json --noEmit      # 对所有测试文件做类型检查
npm test                                    # vitest 全量测试（含桌面 Electron M0 与无头端到端）
ZHIWO_PERF=1 npx vitest run packages/core/src/perf.test.ts   # 1 万条记录规模与延迟基准
npm run eval                                # 真实 LLM 抽取评测集，见 eval/README.md
```

仓库包结构（单向依赖由 `test/architecture.test.ts` 守护）：

- [packages/core](packages/core)：内核（资料库、Markdown 解析、SQLite 索引、可信度与生命周期、统一出口 `deliver()`、上下文与 L5 工作集编译、语义检索、LLM 抽取与内化、流式对话与本机工具连接、`src/lib` 核心库）
- [packages/server](packages/server)：服务端（stdio / Streamable HTTP MCP 服务、OAuth 2.1 授权与实时挂钩、`/v1/ingest` 与 `/v1/context` API、透明日志代理、回环控制台）
- [packages/app-api](packages/app-api)：桌面端无 UI 应用层（对话、治理与观测、记忆管理、Agent/Connector 向导与设置 RPC 分发）
- [packages/desktop](packages/desktop)：Electron 桌面客户端（托管 HTTP/隧道/监听、`utilityProcess` 后台任务、React 19 桌面界面）
- [packages/cli](packages/cli)：命令行二进制 `zhiwo` 及交互冷启动向导
- [packages/dsh-plugin](packages/dsh-plugin)：DeepSeek Harness (`dsh`) 原生 Cordis 插件

## 许可

Apache-2.0
