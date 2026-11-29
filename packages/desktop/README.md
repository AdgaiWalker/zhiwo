# @zhiwo/desktop

知我 Zhiwo 桌面客户端（Electron ≥ 35 + React + Vite）。

## 目录结构

- `src/main/`：Electron 主进程——单实例、自定义协议 `zhiwo-app://`、严格沙箱窗口（`contextIsolation + sandbox`）、托盘常驻、IPC 桥接、本地 HTTP MCP 服务、`Tailscale / Cloudflare` 隧道托管、`.zhiwo/` 文件变更实时监听、内置 `cli` 包装与 `~/.local/bin/zhiwo` 安装器。
- `src/preload/index.cts`：`contextBridge` 白名单脚本（编译输出为 CJS `.cjs`）。
- `src/worker/job-worker.ts`：Electron `utilityProcess` 后台工作进程，承担批量导入、回填、抽取归纳、补建向量、全库重建索引与增量同步。
- `src/renderer/`：React + TypeScript 工作台界面（默认首页 `💬 对话`、`🧭 治理与观测`、`🧠 记忆`、`🔌 连接`、左下角心跳胶囊与 `⚙️ 设置`）。
- `electron-builder.yml`：macOS 打包配置（含 `packages/cli/dist`、`packages/dsh-plugin/dist`、`sqlite-vec` 的 `asarUnpack` 清单）。
