# @zhiwo/app-api

传输无关的知我桌面客户端应用接口层：把 `@zhiwo/core` 与 `@zhiwo/server` 封装成可直接单测、无 Electron 强依赖的异步操作，供桌面客户端经受控 IPC 暴露给界面渲染进程。

包含模块：

- `types.ts` / `context.ts`：运行时钩子接口、资料库打开封装与 `.env` 安全读写。
- `governance.ts`：首页脉搏卡片、6 合 1 收件箱、冲突/重复归并、`now.md` 代谢、流水线/回执/安全审计可观测。
- `memories.ts`：空间账本检索（含 `--as-of` 历史回溯）、时间轴、版本回滚、底稿文档（`me`/`now`/`glossary`）、实体、语言风格样本与技能库。
- `connections.ts`：本机 7 类 AI 工具自动探测与三通道（MCP / 启动注入 / 自动采集）接入/断开、客户端策略矩阵、远程 Connector 与 OAuth 授权、来源隐私开关、导入与回填。
- `chat.ts` & `settings.ts`：应用内流式记忆对话（`streamChat` + 用到的记忆溯源 + 行内记忆/假设卡片 + 无痕模式 + 无模型降级）与模型测试、跨设备增量同步。
