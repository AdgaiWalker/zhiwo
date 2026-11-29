# 路线图

> 这里是进度和顺序的唯一来源。每项的理由、可参考的旧代码和依赖关系在 [backlog.md](backlog.md)，编号（A1、B2、E3…）与它对应。
> 最后更新：2026-11-29（第二步的服务器模式之后）。

## 已完成

| 阶段 | 内容 | 验证情况 |
| --- | --- | --- |
| M1 本地内核 | Markdown 资料库；空间（personal / work / projects）；全文索引（中文可用）；本地 MCP（stdio）；会话开始注入；`zhiwo connect` 接入 Claude Code、Codex、Cursor | 自动化测试 + 真实 MCP 客户端走通。`connect` 只在临时目录里测过，没有在真实的工具配置上跑过 |
| M2a 记忆模型地基 | 记录模型：层（episode / fact / trait）、依据（stated / corrected / observed / inferred）、证据、适用场合、稳定性、冲突、待复核；可信度规则；统一出口；`inbox` / `confirm` / `retract` / `show` / `reinforce` | 自动化测试 |
| 模块移植 | 从 Rememly 搬入 `querySanitizer`、`contradictionGuards`（环境变量统一为 `ZHIWO_GUARD_*`）、`skillMd`、`repoKey`；`llmClient` 重写为无 SDK 依赖（未使用的 `serving` 已移除） | 原测试全部通过 |
| 语义检索 | 任何 OpenAI 兼容的嵌入接口；关键词 ∪ 向量，按排名融合；写入时找同义记录；`vault` 级记录不发送；出错退回关键词 | 自动化测试 + **真实接口**（Cloudflare Workers AI 的 `bge-m3`）。实测后把向量的取舍从「不低于最佳匹配的 75%」改成按这次查询的分数分布判断 |
| LLM 抽取与导入 | 抽取提示词、候选规范化、四道证据闸门（移植）；`basis` / `kind` / `applies_to`；`same:<i>` 加依据；ChatGPT / Claude 记忆导入，无 LLM 时按行拆分；每个空间的 `guide.md`；`zhiwo status` | 自动化测试 + **真实接口**（Cloudflare Workers AI 的 DeepSeek 推理模型）。抽取样例集 6/6 通过 |

| 写入信任（F1） | 客户端信任等级和读 / 提议 / 写入 / 删除四项权限；不受信任的写入一律扣住；AI 写入的内容过注入检查（含中文规则）；`zhiwo trust`、`zhiwo scan` | 自动化测试 + 重跑 review 里的探测：同一条恶意记录现在被扣住，不再进入会话。检查基于规则，换说法可能漏过 |
| 第零步的其余项（F2、F5、F6、F7） | 资料库写锁，索引同步改为「先只读判断、有变化才加锁写」；CI（Node 22 / 24，Ubuntu / macOS）；抽取样例集和 `npm run eval`；`me.md` / `now.md` 长度上限，篇幅预算按中文重新估算；LLM 客户端对推理模型的容错（输出被截断时加倍重试、更宽容的 JSON 解析）；抽取时关于人的内容进 `personal`、项目内容进项目空间 | 自动化测试，含 8 个进程同时改同一条记录不丢更新。CI 配置已提交，**要推送后才知道在 GitHub 上是否通过** |
| 第一步 M1～M6 | 来源层和脱敏；修订历史和活动日志（`history` / `undo` / `log`）；抽取流水线（窗口、断点续跑、提示词版本）；会话自动采集（Claude Code、Codex 钩子 → 队列 → 后台进程）；历史回填（默认 30 天、只存不抽取）；批量写入和冲突误报控制 | 自动化测试 + 本机真实数据：一次真实的 Claude Code 会话走通「钩子 → 来源层 → 抽取 → 下次会话注入」，真实历史（547 MB）回填 2.3 秒且可重复执行，1 万条记录批量写入 41 秒、会话开始 0.3～0.5 秒。逐项结果见 [plans/step-1.md](plans/step-1.md) |
| 第一步 M9、M10 | 回看：`zhiwo reads` / MCP `explain_usage`（AI 读了什么，含当时的版本）、`recall --as-of`（那时候成立的记录）、`zhiwo timeline` / MCP `timeline`（一个主题的变化，顺着替代链）、MCP `lookup_source` 和 `zhiwo sources search`（查原话，AI 只能查分享过的对话）；导入 ChatGPT / Claude 官方数据导出（自带 zip 读取和流式解析，ChatGPT 只取可见分支，Claude 兼容两种字段写法） | 自动化测试（按社区记录的两家格式和变体做的样例）；合成的 274 MB / 3000 段对话导出：预览 2.8 秒、导入 6 秒、峰值约 170 MB、重复导入无变化。**没有用真实的导出包验证过**（本机没有） |
| 第二步：服务器模式和接入（F3、B1～B5、E3、E5、E8 的命令部分） | `zhiwo serve`：Streamable HTTP 的 MCP、OAuth 2.1（受保护资源和授权服务器元数据、动态注册、客户端 ID 元数据文档、仅 PKCE S256、`iss`、刷新轮换和重放吊销）、批准码；`zhiwo token`；`/mcp/readonly` 的 `search` / `fetch`；`checkpoint` 工具（转述来源，抽出的「说过」降为推断）；`POST /v1/ingest`、`GET /v1/context`；HTTP 下按 MCP 会话记依据；`zhiwo export user-md / instructions / agent-skill`；`zhiwo connect gemini-cli`；`zhiwo connect --remote` 的逐个客户端接入步骤 | 自动化测试：用 MCP 官方 SDK 自带的 OAuth 客户端走通「发现 → 注册 → 授权 → 连接」；单次授权码、错误的 PKCE、外来回调地址、重放刷新 token、跨客户端借用会话、吊销后连接都被拒绝；真实启动 `zhiwo serve` 收对话。**没有接过真实的 claude.ai、ChatGPT、Grok 或任何个人 agent**：需要公网地址和各家账号 |
| 导入和内化；接入补全 | Gemini（Takeout 活动记录，按 30 分钟间隔切成对话）导入；`zhiwo internalize`：不用 LLM 的分拣打分、预算内挑选、按对话时间给记录定日期、旧说法作为历史版本而不覆盖新的、重复出现加依据、跨对话归纳特征（≥3 段对话且 ≥2 个月才成立）；`zhiwo watch` 自动导入导出包；Gemini CLI 的会话采集钩子（AfterAgent / PreCompress / SessionEnd）和会话文件解析，回填也支持；工具的只读 / 删除标注、`offline_access`、`checkpoint` 的 `conversation_id` 和重复调用去重、读取时提醒交回对话、技能模板里的每日提交 | 自动化测试（用脚本化的模型回复）。**没有用真实的模型跑过归纳**（本机没配 LLM）；**Gemini Takeout 和 Gemini CLI 会话文件都没有官方格式说明**，按 Takeout「我的活动」JSON 和社区记录的会话文件写成，没拿真实文件核对 |
| 第二、三步的一批（E9、B5、W5、C1、C2、C4、C6、A8、Muse 导入） | DeepSeek Harness 原生插件（`@zhiwo/dsh-plugin` + `zhiwo connect dsh`）；`SOUL.md` 和导出自动同步；日志代理 `zhiwo proxy`；技能库（AI 写的只是提议）；实体与页面、recall 的实体邻居；语言风格卡和原句样本（选中才给 AI）；`zhiwo doctor`；sqlite-vec 近邻查询（可选依赖）；Meta Muse 等无格式说明导出的按结构导入 | 自动化测试，包括用假的 dsh 事件总线测插件、用假的上游 API 测代理（含流式）、sqlite-vec 与 JS 两条路径结果对比。**没在真实的 DeepSeek Harness 里跑过插件**；Muse 导出格式没有公开说明也没样例；C3 归纳仍没用真实模型跑过 |
| 记忆与隐私能力补齐（C5 / M8、F8、C3 按实体归纳、`glossary.md`、`write_like_me`、D1–D7 治理决定） | L5 上下文包（`compilePack` / `compileTaskPack`）、工作集三层模板（`now.md`）与 `zhiwo pin` 置顶（最多 5 条）；个人词汇表 `glossary.md` / `zhiwo glossary`；MCP prompt `write_like_me`；每份来源的云端处理逐项同意（`--local-only` / `zhiwo sources local-only\|allow-cloud`，未配本地 `ZHIWO_LLM_BASE_URL` 时跳过云端抽取与云端嵌入，仅保留本人引句）；按实体归纳特征 `consolidateEntities` / `zhiwo entity consolidate`（`person` 类仅归纳与用户的关系）；D1–D7 治理决定落地（删 `lib/serving.ts`、`ZHIWO_GUARD_*`、`/v1/ingest` 统一归一化与截空、损坏 `config.json` 报错停下） | 自动化测试全部通过（含架构规则守护、MCP/CLI 端到端与 1 万条基准）。**尚未对本地/真实多厂商模型跑归纳调优** |
| 记忆新陈代谢、治理体验与跨端同步补全 | `now.md` 半自动新陈代谢（`zhiwo now --propose` / `--apply`，保留私有块与备份）；同义去重与冲突配对归并（`zhiwo compact`、`mergeDuplicate` / `resolveConflictPair`）；交互式冷启动向导（`zhiwo onboard`）与单键收件箱（`zhiwo inbox -i`）；本地仅回环控制台（`zhiwo ui`）；`zhiwo sync` 跨设备 HTTP 增量同步（`/v1/sync/pull`、`/v1/sync/push`，排除 `vault` 与 `local-only`）；`recall --as-of` 从 `history.sqlite` 还原历史正文与修订号；`extract.ts` 多点分段探测上下文；`compileSession` 统一支持 `pin` 且 `compilePack` 显式截断提示；MCP `forget` 防越权静默删改（非同会话新建即进收件箱待复核）；`sources/` 懒更新 SQLite FTS5 索引、`entityPage` 走全文索引与单字中文词边界、向量批量读取与 `ZHIWO_EMBED_ON_READ` 上限、`batch` 写锁让渡与 JSONL 按大小轮换 | 自动化单元测试、HTTP/UI 安全测试、CLI 端到端测试及 1 万条基准全部通过 |
| 记忆架构缺口补齐（团队文档分拣、分场合风格卡、L1 日记视图、知识熟练度与自动实体链接） | `internalize` 支持团队文档（`kind: doc`）与无 `--me` 会议妙记（`reported` / `pasted`）按工程与决策信号打分进 `work` / `task` 档参与预算分拣；语言风格卡（`zhiwo voice --context / --all-contexts`）支持按 `applies_to` 场合独立成卡与采样并生成 `pages/voice/<场合>.md`，`write_like_me` 按场合优先匹配；`journal.ts` 与 `zhiwo journal [--write]` 提供 `journal/<yyyy>/<mm>/<dd>.md` L1 经历/带日期决定视图（抽取自动增量刷新）；`knowledge` 记录支持 `proficiency`（`expert`/`familiar`/`learning`）并在统一出口与实体页输出解释深浅标记；`extract()` 抽取期自动建档实体骨架、打 `entity:<slug>` 标签并同步刷新已有 `pages/<实体>.md` | 自动化单元测试、架构守卫测试、CLI 与 App API 端到端测试全部通过 |
| 桌面客户端应用（D5，`M0～M6`） | `@zhiwo/app-api`（无 UI 依赖应用层）+ `@zhiwo/desktop`（Electron + React 19 + Vite 6）：对话首页与无 LLM 笔记/检索降级、引用记忆抽屉与行内确认/撤回卡片、6 合 1 待办与维护 + 运行与审计（Receipts/Activity/队列重试）、画像/实体/技能/风格/时间流/`--as-of`、7 款本机 AI 工具自动检测（含 `claude-desktop`）与单工具独立通道抽屉、方式 A 内网穿透（Tailscale/Cloudflare）与方式 B 云端同步的 Claude/ChatGPT Connector 向导、OAuth 2.1 一键授权提醒条、`ELECTRON_RUN_AS_NODE=1` CLI 垫片与 `utilityProcess` 后台作业 | 自动化单测 + `ELECTRON_RUN_AS_NODE=1` CLI 与 `node:sqlite` 验证 + 无头 Electron 沙箱预加载 IPC/HTTP/watcher 端到端测试。**未打包签名 `.dmg`/Windows 安装包，未实网验证 Cloudflare/Tailscale 与真实 claude.ai/ChatGPT 网页端** |
| D1 批量治理与存疑标记（`forget_matching` / `flag_memory`） | 核心引擎 `govern.ts`（`planBatchForget` / `applyBatchForget` / `undoLastBatch`）与 `Vault.flag` / `Vault.unflag`（`review_reason` 注入审查、单向提示隔离、多来源与已确认保护）；MCP 新增 `flag_memory` 与 `forget_matching`（`dry_run` 预览与越权转入收件箱保护）；CLI 新增 `zhiwo flag [--clear]`、`zhiwo forget --source/--space/--facet/--tag/--query/--since/--until [--apply] [--force]` 与 `zhiwo undo --last-batch`；App API 与桌面端治理/记忆抽屉同步落地批量预览、执行与一键回滚 | 自动化单元测试、架构守卫测试、CLI/MCP 与 App API 端到端测试全部通过 |
| 多来源扩展导入与飞书同步（D3 线下+开放平台） | 新增零依赖 `.docx` XML→Markdown、飞书妙记 `.txt`/`.srt` 按 `--me` 隔离他人发言（默认 `local-only`）、Notion（剥离 UUID 后缀 + 嵌套 ZIP）与 Obsidian Vault 导入（`zhiwo import-docs`）；新增飞书开放平台增量同步（Wiki 知识库、云盘目录、Docx、妙记断点游标 `.zhiwo/feishu.json`，`zhiwo feishu`）；扩展聊天与社交导出支持 DeepSeek（`chat_history.json`，剔除 `THINK`）、Grok、Markdown 对话、Twitter/X（`tweets.js` 按月合并）与微信 JSON/CSV/TXT（默认 `local-only`）；扩展 `zhiwo import` 支持 Mem0 JSON、Claude `projects.json` 与目录级 AI 规则文件自动扫描（`CLAUDE.md`/`.cursorrules`/`AGENTS.md`/`USER.md`）；桌面端补齐导入面板与 `~/Downloads` 自动监听（`ExportDirWatcher`） | 本地与 `fetchImpl` 模拟测试全覆盖（含合成 ZIP/Docx、嵌套 ZIP、飞书游标跳过与 `--force`）。**尚无各平台真实用户完整归档包及线上真实飞书开放平台联调样本** |

## 接下来（按顺序）

顺序在 2026-11-29 的 [review](review-2026-11-29.md) 后调整过。

第零步（F1、F2、F5、F6、F7）已完成，见上表。还剩 F5 的后半：发布到 npm、Windows 验证。

### 第一步：让它自己积累记忆（剩下的部分）

执行方案和 M1～M6 的结果：[plans/step-1.md](plans/step-1.md)。

| 编号 | 内容 |
| --- | --- |
| M7 | **自己先用一周**：`zhiwo connect all` 装进真实的 Claude Code / Codex，回填最近 30 天，正常使用；只修 bug |
| ~~C5（M8）~~ | **已完成**：L5 上下文包、`now` 工作集三层与置顶（`zhiwo pin`） |

### 第二步：覆盖所有客户端

服务器模式、OAuth、token、`checkpoint`、HTTP 入口、`search` / `fetch`、导出和接入步骤已完成（见上表）。剩下的：

| 编号 | 内容 |
| --- | --- |
| ~~F8~~ | **已完成**：每份来源云端处理的逐项同意（`--local-only` / `zhiwo sources local-only`） |
| E8 实测 | 用公网地址逐个接：claude.ai、ChatGPT、Grok、Claude Duet、OpenAI Dots、Meta Muse、Grok Bot、豆包、小豆。看是否允许写、是否每次要批准、对工具数量和返回长度的限制，按结果改 |
| E9 实测 | 在真实的 DeepSeek Harness 里装 `zhiwo connect dsh`，确认插件加载、上下文注入和逐轮采集 |
| Muse 核对 | 拿一个真实的 Muse 导出包核对按结构识别的结果 |

### 第三步：自我模型

C1、C2、C3（跨对话 + 按实体归纳）、C4、C6、`glossary.md`、`write_like_me` 已完成。剩下的：

| 编号 | 内容 |
| --- | --- |
| C3 实测 | 用真实多厂商模型跑跨对话与按实体归纳，按结果调提示词 |

### 第四步：更多来源和打磨

| 编号 | 内容 |
| --- | --- |
| ~~D3~~ | **已落地核心与桌面导入/同步**（Twitter/X、微信、DeepSeek/Grok/Markdown 对话、飞书 Docx/妙记与开放平台增量同步、Notion/Obsidian、Mem0/规则文件扫描与 `Downloads` 监听），**仍缺真实平台导包与线上飞书联调样本** |
| E7 | 浏览器扩展 |
| D4 | 落盘加密 |
| D2 | 完整评测 |
| ~~D5~~ | **核心应用与本机端到端已落地**，见 [client-app.md](client-app.md) 与 [plans/desktop-app.md](plans/desktop-app.md)（仅剩各平台签名发布打包与真实公网 Connector 实测） |
| ~~D1~~ | **已完成**：批量治理（`forget_matching` / `zhiwo forget --source/--space/... --apply` / `zhiwo undo --last-batch`）与存疑标记（`flag_memory` / `zhiwo flag`） |

## 已知的不足

- **官方导出的导入没用真实导出包验证过。** 两家及扩展格式（DeepSeek、Grok、Twitter/X、微信、Notion、飞书开放平台）均按公开/社区格式或文档写成，尚缺真实账号导出与实网企业飞书样本验证。
- **会话采集只在真实的 Claude Code 里跑过一次，且没装进你自己的配置。** 用 `claude -p` 加临时 `--settings` 验证了采集 → 抽取 → 下次注入的全流程；Codex 没在真实工具里跑过，它的钩子是否带会话文件路径没核实（不带时按会话 id 去找）。
- **会话原文没加密。** 脱敏只认得出格式明显的密钥和个人信息，随口说出的密码认不出来。来源层默认不进 git。
- **自动抽取不设 token 上限。** 每次会话结束都会调用 LLM；需要时用 `zhiwo process --max-tokens`。
- **长时间批量写入会每隔约 1 秒短暂让出一次写锁**，并发前台写入只需等待不到 1 秒即可切入（超出 15 秒才报错，读取不受影响）。
- **写入的内容检查基于规则。** 只认高风险的几种写法；换一种说法的恶意内容、看似正常的错误事实拦不住。受信任的本机客户端仍禁止静默 `forget`/`retract` 你的既有记录，但写入看似正常的新内容仍需用户留意 `inbox` 或回执。手动编辑的文件不检查。
- **远程接入没有在任何真实客户端上验证。** 各家的要求按官方文档实现（claude.ai 的回调地址是社区记录的），只用 MCP 官方 SDK 的客户端测过。
- **HTTP 服务是单用户的。** 批准码就是唯一的门槛：泄露了，别人就能授权自己的客户端（写入仍要你确认）。用完可以 `zhiwo token revoke` 或删掉 `.zhiwo/auth.sqlite`。

- **语义矛盾只有配了 LLM 才能发现。** 确定性规则只认数字不一致和纠正措辞。
- **没装 sqlite-vec 时向量查询逐条比对。** 记录到几万条会变慢；装了以后单次最多看最近的 4096 条。
- **Cursor 的会话开始钩子不一定生效。** 文档说会把内容交给模型，但有不少用户报告实际没有；兜底是 MCP 服务器自带的指令。
- **只在一家的模型上实测过。** Cloudflare Workers AI 的 DeepSeek 推理模型和 `bge-m3`；Anthropic、Gemini、OpenAI 官方接口只有模拟测试。
- **向量检索在记录很少时不稳。** 取舍靠这次查询的分数分布，记录少于 6 条时统计意义不大；无关的问题偶尔仍会返回一两条。
- **嵌入模型不认识的对应关系找不到。** 实测 `bge-m3` 连不上「MVP」和「最小可用版本」（「最小可行产品」可以）。
- **推理模型的抽取慢且耗 token。** 实测一次抽取 6～30 秒，思考部分占 2000～4000 token。可以用 `ZHIWO_LLM_EXTRA_BODY` 传厂商自己的降低思考量的参数。
- **抽取偶尔会多记。** 样例集里，一次性的翻译任务被记成了「偏好 24 小时制」。
- **没在 Windows 上验证过**；还没有发布到 npm。
