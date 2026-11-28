# 文档

| 文档 | 回答什么问题 |
| --- | --- |
| [../README.md](../README.md) | 这是什么、怎么装、怎么用 |
| [design.md](design.md) | 产品设计：自我模型的维度、空间、数据来源、可见性；已经定下来的和还没定的 |
| [memory-architecture.md](memory-architecture.md) | 记忆模型：六层结构、依据类型、可信度、加工流水线、统一出口；从 Rememly 复用了什么 |
| [integrations.md](integrations.md) | 接哪些 AI 工具和个人 agent；八条写入通道；原文和转述的区别 |
| [roadmap.md](roadmap.md) | 做到哪了、接下来按什么顺序做、已知的不足 |
| [plans/step-1.md](plans/step-1.md) | 路线图第一步的执行方案：里程碑、完成标准、风险、要你定的事 |
| [backlog.md](backlog.md) | 待办的每一项：为什么做、可参考的旧代码、依赖；对修订历史、pgvector、Postgres 的评估 |
| [review-2026-11-29.md](review-2026-11-29.md) | 一次架构和路线图审查：安全缺口、结构问题、顺序调整 |
| [client-app.md](client-app.md) | 客户端设想：主页是聊天，底部是对话 / 记忆 / 连接 / 我；桌面和手机 |
| [architecture.md](architecture.md) | 代码地图：包和分层、状态归谁管、每条规则写在哪、要加东西加在哪 |
| [plans/entropy-progress.md](plans/entropy-progress.md) | 架构治理的进度、任务池、等你定的事 |
| [reference.md](reference.md) | 当前代码的实际行为：目录结构、记录文件格式、配置、命令、MCP 工具、回执 |
| [history/rememly-porting-notes.md](history/rememly-porting-notes.md) | 历史：项目开始前对 Rememly 的盘点 |

给在这个仓库里工作的编程 agent 的约定在 [../AGENTS.md](../AGENTS.md)。

读的顺序建议：README → design → memory-architecture → roadmap。要改代码先看 AGENTS.md 和 reference。
