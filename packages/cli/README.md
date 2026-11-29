# zhiwo

知我的命令行与本地客户端接入器。

```bash
zhiwo init                 # 创建资料库（默认 ~/zhiwo）
zhiwo connect all          # 接入 Claude Code、Codex、Cursor、Gemini CLI、Antigravity、dsh
zhiwo context              # 预览 AI 在会话开始时会看到什么（加 --pack 预览 L5 工作集）
zhiwo status               # 查看资料库与模型配置
```

全部命令见 [docs/reference.md](../../docs/reference.md)，用法见[仓库 README](../../README.md)。

- `src/bin.ts`：解析参数、`HELP` 列表、分发命令。
- `src/commands/*.ts`：命令组（`setup` / `read` / `write` / `library` / `ingest` / `serve`），按组登记到 `COMMANDS`；加命令步骤见 [docs/architecture.md](../../docs/architecture.md)。
- `src/command.ts`：`FLAGS` 选项表、`selfLaunch()` 与命令共用工具函数。
- `src/ops.ts`：来源层、回填、导入、流水线处理、历史与导出同步等长命令体实现。
- `src/remote.ts`：`zhiwo serve`、`zhiwo connect --remote`、`zhiwo token` 与静态导出（`USER.md` / `SOUL.md` / `instructions` / `agent-skill`）实现。
- `src/interactive.ts`：冷启动引导向导 `zhiwo onboard` 与单键交互审阅 `zhiwo inbox -i`。
- `src/connect.ts`：调用 `@zhiwo/core` 的 `connect` / `detectTools`，往本机 AI 客户端配置（Claude Code、Claude Desktop、Codex、Cursor、Gemini CLI、Antigravity、dsh）写入 MCP 服务、钩子或插件，改动前备份为 `*.bak-zhiwo`。
