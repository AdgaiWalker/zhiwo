# @zhiwo/core

Zhiwo 的内核：Markdown 资料库、记忆分层模型、SQLite 全文与向量检索、可信度生命周期、零信任统一出口 `deliver()`、上下文与 L5 工作集编译、LLM 抽取与跨对话内化、来源层与脱敏。不依赖任何外部 AI SDK。

模块按 [docs/architecture.md](../../docs/architecture.md) 分为 0–5 六层（下层不依赖上层）：

| 层 | 模块 | 内容 |
| --- | --- | --- |
| 0 基础 | `types` `tools` `layout` `lock` `fsutil` `sqlite` `redact` `zip` `history` `templates` | 模型类型与校验、`LOCAL_TOOLS`、路径规则、文件写锁、原子写入、WAL SQLite、脱敏、流式 ZIP 解析、修订历史与活动日志、模板 |
| 0 基础 `lib/` | `querySanitizer` `contradictionGuards` `skillMd` `repoKey` `llmClient` `embedClient` | 从 Rememly 移植与无 SDK 化的查询清洗、矛盾与注入规则、仓库识别、LLM（含流式 `streamChat`）/ 嵌入客户端，见 [src/lib/README.md](src/lib/README.md) |
| 1 格式 | `lifecycle` `markdown` `project` `sources` `transcripts` `index-db` `guard` `config` | 可信度与淡出计算、记录序列化、git 项目空间识别、L0 来源层存储、本地工具会话解析、FTS5 索引、信任与指令检查、客户端策略 |
| 2 资料库 | `vault` `capture` | `Vault` 单一读写与锁定门面、修订与回执写入、`.env` 载入；会话采集入队与后台 worker |
| 3 出口 | `delivery` `compile` `semantic` | 唯一对外出口 `deliver()`、`compileMe` / `compileContext` / `compileSession`、向量缓存（可选 `sqlite-vec`）与混合召回 |
| 4 加工 | `extract` `pipeline` `time` `skills` | LLM 抽取与四道证据闸门、分窗断点续跑流水线、`timeline` / `recallAsOf` / `readReceipts` 回看、先审后用的 `SKILL.md` 技能库 |
| 5 用例 | `recall` `context-pack` `compact` `sync` `entities` `internalize` `voice` `backfill` `exports` `watch` `doctor` `connect` | 对外用例：`recall()`、L5 上下文包与 `now.md` 草案、去重合并、跨设备同步、实体页与建议、归纳、风格卡与 `write_like_me`、历史回填与导入、健康检查、本机 AI 工具自动检测与接入 |

对外接口显式列在 `src/index.ts`（禁止 `export *`）。

```ts
import { Vault, compileSessionOrPack, embedderFromEnv, recall } from '@zhiwo/core';

const vault = Vault.open();                     // 默认 ~/zhiwo，或 ZHIWO_HOME
const policy = vault.policy('my-client');

vault.remember({ body: '回答先给结论', facet: 'preference', space: 'personal', source: 'user' });

const session = compileSessionOrPack(vault, policy, { cwd: process.cwd() });   // 会话开始上下文 / L5 工作集包
const out = await recall(vault, policy, '怎么跟我沟通', { limit: 8, embedder: embedderFromEnv() });
```

交给 AI 的任何内容都必须经过 `deliver()`。约定见 [AGENTS.md](../../AGENTS.md)，完整字段和行为见 [docs/reference.md](../../docs/reference.md)。
