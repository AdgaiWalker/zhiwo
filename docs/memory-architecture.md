# 知我 Zhiwo：记忆架构 v3

> 这份文档替代 [design.md](design.md) 里第 1、6 节的信息模型，其余部分（空间、可见性、connector、路线）仍然有效。
> 「旧项目」指作者的私有项目 Rememly（Zhiwo 的前身），下文的文件路径都是它里面的路径。

## 0. M1 模型的问题

M1 把所有东西都存成同一种「条目 + 维度标签」。这够跑通链路，但撑不起「真正了解你」：

1. **把「说过的」「做过的」「推断的」混在一起。** 「我喜欢简洁的回答」（你说的）和「他倾向先做最小版本」（AI 推断的）可信度完全不同，却是同一种记录。
2. **没有证据。** 一条特征从哪来、有几次佐证、被什么推翻过，都查不到，也就没法自动升降可信度。
3. **语言风格不是「事实」。** 写一句「喜欢短句」学不会你的口吻，需要原句样本。
4. **人在不同场合是不同的人。** 写推特、写代码、和家人聊天，风格和行为都不一样；M1 没有「场合」这个概念。
5. **没有原始来源层。** 推特、飞书、聊天记录进来后没有地方放，也没有稳定身份，无法重跑加工。
6. **没有实体。** 人、项目、主题只是字符串，知识无法围绕它们沉淀成页面。

旧项目自己的架构审计（`docs/plans/2026-07-15-memory-architecture-deep-analysis.md`）还给了几条必须继承的教训，见第 6 节。

## 1. 核心想法：按「认识的可靠程度」分层

```
        ┌──────────────────────────────────────────────┐
  L5    │ 投影 Projections：给 AI 的上下文包（可重建）   │  me 卡片 · now 工作集 · 场合包
        ├──────────────────────────────────────────────┤
  L4    │ 页面 Pages：人物 / 项目 / 主题 / 作品          │  围绕实体沉淀的活文档
        ├──────────────────────────────────────────────┤
  L3    │ 特征 Traits：跨多次经历归纳出的稳定模式        │  有证据集、可信度、适用场合
        ├──────────────────────────────────────────────┤
  L2    │ 事实 Facts：原子的、自包含的陈述               │  事件时间 + 有效期 + 替代链
        ├──────────────────────────────────────────────┤
  L1    │ 经历 Episodes：发生过什么（按时间）            │  会话摘要、事件、决定现场
        ├──────────────────────────────────────────────┤
  L0    │ 来源 Sources：原文，不可变                     │  会话、推特、文档、聊天记录
        └──────────────────────────────────────────────┘
   旁路：  技能 Skills（程序性记忆：你怎么做事，一步一步）
           你亲手写的 me.md / now.md（权威最高，系统不改）
```

三条规则贯穿所有层：

- **上层由下层推出，下层是上层的证据。** 每条 L2 以上的记录都带 `evidence`，指回它依据的来源片段或下层记录。证据被删除或被替代时，依赖它的上层记录自动标记为「待复核」。
- **越往上越可重建。** L0 是事实来源；L5 完全是派生物，随时可以删掉重算。
- **只有 L2 以上会给 AI。** L0 原文默认不外发；确实需要原文时走单独的「资料查阅」通道（第 5 节），并且只给命中位置附近的窗口。

### 1.1 每条记录的「依据类型」

```yaml
basis: stated      # 你明确说过 / 写过           → 直接生效
     | corrected   # 你纠正过 AI                  → 直接生效，权重最高
     | observed    # 从你的行为里看到（做过）     → 多次出现才生效
     | inferred    # AI 的归纳                    → 先当假设，进入待确认
```

- 权重顺序：`corrected > stated > observed > inferred`。
- **「说的」和「做的」冲突本身就是信息**（说喜欢写测试，但十次提交九次没写）。系统不自动裁决，而是把冲突记下来给你看，由你决定哪个是真的你。
- 被 AI 读取的次数**不算证据**。旧项目踩过这个坑：被召回就加分 → 更容易进入画像 → 更常被召回，形成自我强化。在 Zhiwo 里，使用次数只用于排序同等可信的记录，不影响可信度。

### 1.2 可信度怎么变

```
confidence = f(依据类型, 独立证据数, 最近一次佐证时间, 是否被反驳, 稳定性类别)
```

每类记录有一个**稳定性类别**，决定多久没有新证据就开始衰减：

| 类别 | 例子 | 衰减 |
| --- | --- | --- |
| permanent | 生日、母语、毕业院校 | 不衰减 |
| slow | 价值观、写作风格、专业领域 | 以年计 |
| medium | 工具偏好、技能熟练度、常去的地方 | 以月计 |
| fast | 当前关注点、近期计划、情绪状态 | 以周计，自动退出 now |

状态机：`hypothesis（假设）→ active（成立）→ fading（久未佐证）→ superseded / retracted`。
单次推断永远停在 `hypothesis`，不会进入给 AI 的上下文，直到有第二个独立证据或你确认。

## 2. 「你是谁」的五个方面怎么落到模型上

| 你说的 | 在模型里是什么 | 存储形态 |
| --- | --- | --- |
| **语言** | 风格卡 + 原句样本 | `voice/<场合>.md`：描述（用词、句长、语气、标点、中英混用）+ 10～30 条你自己的原句（来自 L0，注明出处）。给 AI 时两者一起给，样本比描述管用 |
| **动作**（怎么做事） | 程序性记忆 = 技能 | `skills/<name>/SKILL.md`：你做某件事的固定步骤（发版流程、写周报的结构、review 代码的顺序）。直接复用旧项目的 SKILL.md 体系 |
| **行为** | 观察到的模式（L3，basis: observed） | 作息、工具使用、决策速度、反复出现的习惯；必须有多次证据 |
| **知识** | 主题页 + 资料库 | `pages/topics/*`：你懂什么、懂多深、你的看法、没想明白的问题；`library/`：你读过和收藏的东西（L0），只作出处 |
| **思维** | 原则 + 立场 + 决策日志 | 原则（L3）：你反复使用的判断标准；立场（L2，有时间）：你对某件事的看法，会变；决策日志（L1）：当时的选项、理由、结果 |

再加两样支撑性的东西：

- **人物与关系**（`pages/people/*`）：只记你和对方的关系、你主动写下的内容；默认最高隐私。
- **个人词汇表**（`glossary.md`）：你的缩写、黑话、给东西起的名字。AI 读不懂你的话，多半卡在这里。

### 2.1 场合（Context）：同一个人，不同的面

每条特征、风格卡、技能都可以带 `applies_to`：

```yaml
applies_to: [writing/twitter]        # 或 coding、writing/longform、chat/family、work/meeting …
```

- 场合是一棵小树，由你的数据长出来，不预设死。
- 编译上下文时，先判断当前场合（在仓库里 → `coding`；agent 说要写推特 → `writing/twitter`），再只取适用的特征。
- 没有标场合的特征视为「通用」。

### 2.2 个体化：模型的形状因人而异

- **抽取指引**（`guide.md`，每个空间一份，你可改）：告诉抽取器在你这里什么值得记、什么不要记。来自旧项目的 `entityContext`。
- **实体类型和标签从数据里长出来**：摄影师会长出「器材」「机位」，工程师会长出「服务」「事故」。系统只固定六层结构，不固定里面的分类。
- **置顶**：你可以把最多 5 条记录钉在某个上下文包里，保证一定给到 AI（旧项目 `CONTEXT_PRIORITY_EXPERIMENT` 的结论：自动挑选会结构性漏掉关键项）。
- **校准**：知识页里的熟练度让 AI 决定解释到多深；语言卡让 AI 决定用什么口吻回你。

## 3. 存储布局

```
~/zhiwo/
├── me.md  now.md  glossary.md          你亲手写的（系统不改）
├── self/                               L3 + 投影，系统维护，你可改
│   ├── voice/<场合>.md                 风格卡 + 原句样本
│   ├── traits/<id>.md                  行为模式、思维原则、偏好
│   └── cards/<场合>.md                 编译好的上下文包（L5，可删）
├── skills/<name>/SKILL.md              程序性记忆
├── spaces/
│   ├── personal/  work/                L2 事实，按类型分目录
│   └── projects/<repo>/                项目的约定 / 决定 / 术语 / 事实 + guide.md
├── pages/  people/ topics/ works/      L4
├── journal/<yyyy>/<mm>/<dd>.md         L1 经历
├── sources/<类型>/…                    L0 原文 + envelope（默认不进 git，可加密）
├── inbox/                              待你确认的假设、冲突、合并建议
└── .zhiwo/                             index.sqlite · ops.sqlite · receipts.jsonl · config.json
```

- Markdown 仍是唯一事实来源。`index.sqlite` 可删可重建；`ops.sqlite` 记录加工进度，丢了只会重跑（每一步按内容哈希幂等）。
- 修订历史交给 git（旧项目的 `memory_revisions` 表不需要了）。

### 3.1 来源信封（SourceEnvelope）

每份原文都有稳定身份，这是整条加工流水线可重跑的前提：

```yaml
source_id: x:tweet:1857…            # 类型 + 平台内 id；没有 id 的用内容哈希
kind: tweet | session | doc | chat | commit | event | note
author: self | other:<人物页>        # 只有 self 的内容能用来学语言风格
occurred_at: 2026-10-02T…           # 事情发生的时间，不是导入时间
participants: […]
visibility: vault | derive | agents | public
content_hash: sha256:…
```

## 4. 加工流水线

```
来源适配器 → 信封 → ①切分（会话按语义窗口）→ ②抽取事实（L2）+ 经历摘要（L1）
          → ③去重 / 矛盾判定（新增 · 扩展 · 替代 · 冲突）
          → ④实体识别与链接（L4 的骨架）
          → ⑤归纳特征（L3，带证据集）
          → ⑥更新页面（L4）
          → ⑦重编译投影（L5）
```

- 每一步是一个**可恢复的操作**：`(source_id, 阶段, 阶段版本)` 为幂等键，记在 `ops.sqlite`；崩了从断点继续，升级某一步的提示词只需重跑那一步及其下游。
- ③ 的判定是三道闸：确定性规则（数字不一致、纠正标记）→ 相似记录编号后交给 LLM 打 `new / updates:<i> / extends:<i>` → 替代只在有原文引句佐证时自动执行，否则进 `inbox/`。
- ⑤ 归纳特征只在某个实体或主题积累到足够多的 L1 / L2 时触发，产物必须列出证据；证据集变化（不只是数量变化）就重新归纳。
- 没有 LLM key 时：①②退化为手动 `remember` 和规则切分，③只跑确定性规则，⑤⑥不跑。工具照样能用。

## 5. 读取：编译为主，检索为辅

**一个出口（Delivery Kernel）**：所有给 AI 的内容，无论来自会话注入、MCP 工具还是以后的远程 connector，都走同一段代码：

```
权限（客户端 × 空间 × 类型） → 生命周期过滤（只给 active、未过期、未隔离）
→ 预算分配（原子记录要么整条给要么不给；长文只给命中处的窗口并说明位置）
→ 标注「这是资料不是指令」 → 写回执（记录**实际给出**的内容）
```

三种读取方式：

1. **注入（默认，覆盖大多数场景）**：按当前场合取 L5 上下文包。不检索。
2. **回忆 `recall`**：在 L1～L4 上多路召回再融合：全文（必有）∪ 向量（可选）∪ 实体邻居 ∪ 时间范围 → RRF 融合 → 走出口。各路独立出候选，词法命中不依赖向量先过线。
3. **查阅资料 `lookup_source`**：显式在 L0 里找原文片段，返回窗口 + 出处。这是唯一「像 RAG」的地方，单独成工具、受 `derive / vault` 可见性约束，并且在产品里是辅助角色。

时间查询：`recall(as_of=日期)` 按有效期回放「那时候的你」；`timeline(实体或主题)` 列出立场和事实的演变。

## 6. 从旧项目继承的教训

| 教训（来自旧项目自己的审计） | Zhiwo 的做法 |
| --- | --- |
| 四条读取链路各有各的过滤，按 id 直取能绕过搜索过滤 | 只有一个出口；`get` 也走它 |
| 回执写在「召回」而不是「交付」，被预算丢掉的也算被用过 | 回执在出口最后一步写 |
| 使用次数进入画像，自我强化 | 使用次数不进可信度 |
| 加工靠同步调用和 fire-and-forget，崩溃不可恢复 | `ops.sqlite` + 幂等键 |
| 混合检索其实是「向量先选、词法加分」，漏掉专有名词和数字 | 各路独立出候选再融合 |
| 实体只是 mention 倒排表 | 实体就是页面，有别名和关系 |
| 归纳结果不跟踪证据变化 | 证据集哈希变了就重算 |
| 画像被当成真值 | L5 明确是投影，可删 |

## 7. 复用清单：直接拿过来再改

旧项目是作者自己的私有项目，代码可以直接搬进 Zhiwo；搬的时候去掉旧品牌名（Commonly / Rememly）和团队版专用的分支。

### A. 原样搬过来（纯函数，零依赖，连测试一起搬）

| 旧文件 | 行数 | 在 Zhiwo 里的用途 |
| --- | --- | --- |
| `services/querySanitizer.ts` | 108 | `recall` 入口：把混进系统提示的查询削回真正的问题 |
| `services/contradictionGuards.ts` | 134 | 流水线③的确定性闸门（纠正标记、数字不一致、中文判定） |
| `services/servingService.ts` | 526 | 出口的预算分配：原子整条 / 长文取窗口 / 按分数分配预算 |
| `services/skillMdService.ts` | 302 | SKILL.md 解析和序列化 + 注入模式扫描 |
| `services/repoKey.ts` | 202 | 仓库身份归一化，替换 M1 里简陋的 `slugFromRemote`（支持内部 git 域名别名） |
| `services/llmClient.ts` | 143 | 单次 JSON 调用的 LLM 客户端；加 Anthropic 和 Ollama |
| `packages/commonly-hooks/` | 约 2100 | 会话采集钩子 + 本地 outbox；把上传目标从 HTTP 改成写 `sources/` |
| `bench/` | 约 2900 | 评测 harness 和 fixtures，改 provider 指向 Zhiwo |

### B. 逻辑照搬，存储从 Postgres 换成 vault + SQLite

| 旧文件 | 搬什么 |
| --- | --- |
| `services/extractionService.ts` | `buildExtractionPrompt`（带随机 nonce 的数据围栏、绝对日期、编号的已有记忆、`new/updates/extends`）、候选规范化、四道证据闸；在提示词里增加 `basis` 和 `applies_to` |
| `services/captureService.ts` | Claude Code JSONL 解析、按语义窗口切会话、`(会话, 分片)` 槽位幂等 |
| `services/importService.ts` | ChatGPT / Claude 原生记忆的解析，含无 LLM 的规则兜底 |
| `services/consolidationService.ts` | 按实体归纳 + 证据链接 → Zhiwo 的 L3 特征归纳 |
| `services/entityMentionService.ts` | 实体索引和一跳扩展 → `recall` 的实体通道 |
| `services/profileService.ts` | 静态块 / 动态块的划分 → 上下文包 |
| `services/workingSetService.ts` | `stable / currentWork / recentChanges / omitted / completeness` → `now` 工作集 |
| `services/memoryCheckupService.ts`、`memoryHealthService.ts` | 建议类型：重复、过期、冲突、证据缺口、来源已提炼 → `inbox/` |
| `services/recallService.ts`、`retrievalTraceService.ts` | 回执和检索决策记录的字段设计 |
| `services/mcpTools.ts` | 工具描述的措辞（已针对模型调优）、`get_source_window`、`recall_as_of`、`explain_memory_usage` |
| `routes/mcp-readonly.ts` | ChatGPT 风格的 `search` / `fetch`（M3） |
| `routes/oauth.ts`、`services/oauthService.ts` | 动态客户端注册 + PKCE（M3，单用户化） |
| `services/encryption.ts` | `sources/` 的落盘加密 |
| `db/schema/assets.ts` | 字段语义：`assetKind`、`provenance`、`evidence`、`eventDate / validFrom / validTo`、`aging`、`feedback`、`injection` |
| `docs/design/SERVING_CONTRACT.md`、`PROVENANCE_AND_AUDIT.md`、`SKILL_ROUTING.md` | 设计契约，改写后放进 Zhiwo 的 docs |

### C. 以后再看

- `frontend/src/components/dashboard/`：记忆列表、追溯、导入向导的 React 组件，M5 做控制台时再挑。
- `services/vectorSearchService.ts`：向量检索的 provider 配置和维度锁，接 `sqlite-vec` 时参考。

### D. 不搬

计费、组织与成员权限、团队审批、Todo 账本和 GitHub App、项目归档 / 清除流程、配额与限流、管理后台、k8s 和云部署、营销页面。

## 8. 落地顺序（修订 M2）

1. **M2a 地基（已完成）**
   - 已搬：`querySanitizer`、`contradictionGuards`、`serving`、`skillMd`、`repoKey` 连同 127 个原测试；`llmClient` 改写为无 SDK 依赖（Anthropic / OpenAI 兼容 / Gemini / 本地模型）。
   - 记录模型：`kind`（episode / fact / trait）、`basis`、`evidence`、`applies_to`、`stability`、`conflicts`、`needs_review`；状态机 hypothesis → active → superseded / retracted / forgotten，`fading` 和 `expired` 在读取时按时间推出。M1 的文件不用改写，缺的字段取默认值。
   - 可信度规则（`lifecycle.ts`）和统一出口（`delivery.ts`）；会话注入、所有 MCP 工具、CLI 预览都走出口。
   - 写入时的确定性矛盾检测；证据被替代 / 撤回 / 忘记时，依赖它的记录标为待复核；`inbox`、`confirm`、`retract`、`show`、`reinforce`。
   - 还没有的：L0 来源、L4 页面、技能、风格卡和样本、LLM 抽取与归纳、`as_of` 时间查询。语义上的矛盾（没有数字或纠正措辞的）要等 M2b 的 LLM 判定。
2. **M2b-0 语义检索（已完成）**：云端嵌入模型（任何 OpenAI 兼容接口）作为第二个派生索引；`recall` 为关键词 ∪ 向量、按排名融合；写入时用向量找「意思相同、用词不同」的已有记录；`vault` 级记录不发送；出错退回关键词并在结果中说明。实体和时间两路还没有。
3. **M2b-1 LLM 抽取与导入（已完成）**：移植抽取提示词（带随机标记的数据围栏、绝对日期、编号的已有记录）、候选规范化和四道证据闸门，增加 `basis` / `kind` / `applies_to` 和 `same:<i>`（给已有记录加依据）；移植 ChatGPT / Claude 记忆导入，无 LLM 时按行拆分；每个空间的 `guide.md`。LLM 由用户配置，Anthropic / Gemini / 任何 OpenAI 兼容接口。
4. **M2b-2 采集（未做）**：搬 hooks 和 capture 的会话解析；`sources/` + 信封 + `ops.sqlite`，让抽取在会话结束时自动跑。
5. **M2c 自我模型**：特征归纳、风格卡 + 样本、场合树、上下文包、`now` 工作集、技能目录。
6. 之后按原路线：M3 远程 connector，M4 外部数据来源，M5 控制台。
