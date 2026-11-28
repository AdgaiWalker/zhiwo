# zhiwo

知我的命令行。

```bash
zhiwo init                 # 创建资料库
zhiwo connect all          # 接入 Claude Code、Codex、Cursor
zhiwo context              # 预览 AI 在会话开始时会看到什么
zhiwo status               # 资料库和模型配置
```

全部命令见 [docs/reference.md](../../docs/reference.md)，用法见[仓库 README](../../README.md)。

- `src/bin.ts`：解析参数、分发命令。
- `src/commands/*.ts`：命令，按组分文件，各自登记。加命令的步骤见 [docs/architecture.md](../../docs/architecture.md)。
- `src/command.ts`：选项表和命令共用的工具函数。
- `src/connect.ts`：往各个 AI 工具的配置里写入 MCP 服务和会话开始钩子。改动前备份，只动自己的条目，可重复执行。
