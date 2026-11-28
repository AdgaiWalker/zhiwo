# 路线图

> 这里是进度和顺序的唯一来源。每项的理由、可参考的旧代码和依赖关系在 [backlog.md](backlog.md)，编号（A1、B2、E3…）与它对应。
> 最后更新：2026-11-29。

## 已完成

| 阶段 | 内容 | 验证情况 |
| --- | --- | --- |
| M1 本地内核 | Markdown 资料库；空间（personal / work / projects）；全文索引（中文可用）；本地 MCP（stdio）；会话开始注入；`zhiwo connect` 接入 Claude Code、Codex、Cursor | 自动化测试 + 真实 MCP 客户端走通。`connect` 只在临时目录里测过，没有在真实的工具配置上跑过 |
| M2a 记忆模型地基 | 记录模型：层（episode / fact / trait）、依据（stated / corrected / observed / inferred）、证据、适用场合、稳定性、冲突、待复核；可信度规则；统一出口；`inbox` / `confirm` / `retract` / `show` / `reinforce` | 自动化测试 |
| 模块移植 | 从 Rememly 搬入 `querySanitizer`、`contradictionGuards`、`serving`、`skillMd`、`repoKey`（连同 127 个原测试）；`llmClient` 重写为无 SDK 依赖 | 原测试全部通过 |
| 语义检索 | 任何 OpenAI 兼容的嵌入接口；关键词 ∪ 向量，按排名融合；写入时找同义记录；`vault` 级记录不发送；出错退回关键词 | 自动化测试 + 本地模拟服务。**没有接过真实的嵌入接口** |
| LLM 抽取与导入 | 抽取提示词、候选规范化、四道证据闸门（移植）；`basis` / `kind` / `applies_to`；`same:<i>` 加依据；ChatGPT / Claude 记忆导入，无 LLM 时按行拆分；每个空间的 `guide.md`；`zhiwo status` | 自动化测试 + 本地模拟服务。**没有接过真实的 LLM** |

## 接下来（按顺序）

### 第一步：让它自己积累记忆

| 编号 | 内容 |
| --- | --- |
| A1 + E1 | 原始来源层和统一入口：`sources/` + 来源信封（通道、客户端、保真度、稳定 id） |
| A3 | 加工进度表：崩了能续、升级提示词只重跑下游 |
| A4 | 修订历史：`rev`、历史库、回执记 `id@rev` |
| A2 | 会话自动采集：搬 Rememly 的钩子，对话结束时写入来源层并触发抽取 |
| E2 | 本地会话文件回填：Claude Code、Codex 留在磁盘上的历史会话 |
| E9 | DeepSeek Harness 插件 |
| A5、A6、A7 | 查看 AI 看了什么；时间点查询；查原文片段 |

### 第二步：覆盖所有客户端

| 编号 | 内容 |
| --- | --- |
| B1、B2、B4 | 服务器模式（Streamable HTTP）、OAuth、按客户端发 token |
| E3 | `checkpoint` 工具和 HTTP 入口 |
| B3 | ChatGPT 的 `search` / `fetch` |
| E8 | `zhiwo connect` 扩充和远程接入向导；逐个实测 claude.ai、ChatGPT、Grok、豆包、Claude Duet、OpenAI Dots、Meta Muse、Grok Bot、小豆 |
| E5 | 个人 agent 的技能和常驻指令模板 |
| B5 | 导出 `USER.md` / `SOUL.md` / 自定义指令文本 |

### 第三步：自我模型

| 编号 | 内容 |
| --- | --- |
| C5 | 上下文包、`now` 工作集、置顶 |
| C1 | 技能库 |
| C2、C3 | 实体与页面；特征归纳 |
| C4 | 语言风格卡 + 原句样本 |
| C6 | 健康检查 |

### 第四步：更多来源和打磨

| 编号 | 内容 |
| --- | --- |
| E4 | 官方导出的导入器（ChatGPT、Claude，之后 Grok、Gemini） |
| A8 | 向量存储换成 `sqlite-vec`（给原文建向量之前必须完成） |
| D3 | 推特归档、飞书知识库、微信导出文件 |
| E6、E7 | 日志代理；浏览器扩展 |
| D4 | 落盘加密 |
| D2 | 评测 |
| D5 | 网页控制台 |
| D1 | 批量忘记、标记有问题 |

## 已知的不足

- **两条模型通路都没接过真实接口。** 嵌入和 LLM 只用本地模拟服务验证过。
- **语义矛盾只有配了 LLM 才能发现。** 确定性规则只认数字不一致和纠正措辞。
- **篇幅预算对中文偏低。** 预算模块按英文估算 token（每 3.5 个字符一个），中文实际占用更多。
- **向量查询逐条取向量。** 记录到几万条会变慢（见 A8）。
- **没有修订历史。** 原地修改直接覆盖文件（见 A4）。
- **Cursor 的会话开始钩子不一定生效。** 文档说会把内容交给模型，但有不少用户报告实际没有；兜底是 MCP 服务器自带的指令。
- **开了向量后很少出现「没有找到」。** 只按「不低于最佳匹配的 75%」过滤；可以用 `ZHIWO_EMBED_MIN_SIM` 为自己的模型设下限。
