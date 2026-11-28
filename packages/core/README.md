# @zhiwo/core

Zhiwo 的内核：资料库、记录模型、索引、可信度规则、统一出口、上下文编译、语义检索、LLM 抽取。不依赖任何 AI 工具，也不做输入输出。

| 文件 | 内容 |
| --- | --- |
| `src/types.ts` | 记录模型：层、维度、依据、稳定性、可见级别、状态 |
| `src/lifecycle.ts` | 可信度、淡出、过期、假设何时成立、场合匹配。纯函数 |
| `src/markdown.ts` | 记录文件的解析和序列化 |
| `src/vault.ts` | `Vault`：初始化、写入、替代、加依据、确认、撤回、忘记、待处理清单、回执、读取 `.env` |
| `src/index-db.ts` | SQLite 全文索引（FTS5 trigram，中文可用）和证据引用表。可删可重建 |
| `src/project.ts` | 从 git 仓库识别项目空间 |
| `src/delivery.ts` | 统一出口 `deliver()`：权限 → 状态 → 场合 → 篇幅预算 → 回执 |
| `src/compile.ts` | 上下文编译：`compileMe` / `compileContext` / `compileSession` |
| `src/semantic.ts` | 向量缓存、关键词 ∪ 向量的合并检索、带语义邻居的写入 |
| `src/extract.ts` | LLM 抽取（提示词、候选规范化、证据闸门）和记忆导入 |
| `src/lib/` | 从 Rememly 移植的模块，见 [src/lib/README.md](src/lib/README.md) |

```ts
import { Vault, compileSession, hybridRecall, deliver, servedFilter, embedderFromEnv } from '@zhiwo/core';

const vault = Vault.open();                     // 默认 ~/zhiwo，或 ZHIWO_HOME
const policy = vault.policy('my-client');

vault.remember({ body: '回答先给结论', facet: 'preference', space: 'personal', source: 'user' });

const session = compileSession(vault, policy, { cwd: process.cwd() });   // 会话开始时给 AI 的内容

const found = await hybridRecall(vault, '怎么跟我沟通', servedFilter(policy, { limit: 8 }), embedderFromEnv());
const out = deliver(vault, policy, found.hits, { tool: 'recall', query: '怎么跟我沟通' });
```

给 AI 的任何内容都必须经过 `deliver()`。约定见仓库根目录的 [AGENTS.md](../../AGENTS.md)，字段和行为见 [docs/reference.md](../../docs/reference.md)。
