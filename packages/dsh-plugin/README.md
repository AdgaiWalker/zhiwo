# @zhiwo/dsh-plugin

DeepSeek Harness（`dsh`）的原生 Cordis 插件：在每个会话注入你的 Zhiwo 上下文，并按轮脱敏采集对话到来源层。

## 为什么单独做插件

`dsh` 的 Claude Code 钩子桥接不支持 `SessionEnd` / `PreCompact` 且会传入空对话路径，因此需要直接在插件层接入 `dsh` 的会话总线与系统提示扩展点。

## 行为

- **会话注入**：监听 `agent/created` 异步调用 `zhiwo hook session-start --client dsh` 并缓存结果；`systemPrompt.context`（`name: 'zhiwo:context'`、`order: 900`、`interpolate: false`）在组装提示词时直接返回缓存，若尚未完成则同步降级调用 `zhiwo hook session-start --client dsh`（超时 2.5s，`session/disposed` 后不再补拉）。
- **按轮脱敏采集**：监听 `session/event`，仅保留人类输入（`user/message` 且 `source.kind === 'user'`）和助手最终回复，过滤注入上下文与工具调用，写入前经 `@zhiwo/core` 的 `redact()` 脱敏并暂存到资料库 `.zhiwo/transcripts/dsh/`。
- **后台入队与采集开关**：在 `turn/end`（`Stop`）与 `session/disposed`（`SessionEnd`）触发 `zhiwo hook capture --client dsh`。每轮写入和上报前都会通过 `captureConfigAt` 检查 `ZHIWO_CAPTURE_OFF`、`capture.enabled` 与项目排除列表；若 `.zhiwo/config.json` 损坏则采取 fail-closed（停止采集）。任何错误都被吞掉，保证不拖慢或中断宿主进程。

## 安装与配置

通过 CLI 一键写入 `$DSH_HOME/cordis.patch.yml`、`$DSH_HOME/zhiwo.json` 与 MCP 配置：

```bash
zhiwo connect dsh
```

运行时配置优先读取环境变量，再回退读取 `$DSH_HOME/zhiwo.json`：

- `ZHIWO_HOME`：资料库目录（默认 `~/zhiwo`）
- `ZHIWO_BIN` / `ZHIWO_NODE`：覆盖写入配置里的 CLI 与 Node 可执行路径
- `DSH_HOME`：`dsh` 配置目录（默认 `~/.dsh`）
- `ZHIWO_CAPTURE_OFF=1`：关闭采集

导出接口：`apply`（Cordis 插件入口）、`createPlugin`（可注入依赖的工厂函数，供测试使用）及类型 `DshContext`、`Deps`。约定见 [AGENTS.md](../../AGENTS.md)。
