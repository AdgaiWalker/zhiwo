# @zhiwo/server

Zhiwo 的服务端：把资料库通过 MCP（stdio / Streamable HTTP）、OAuth 2.1、HTTP API 与透明日志代理暴露给各类 AI 客户端。

- `src/mcp.ts`：`createServer`（建服务器、计算会话上下文、追踪 MCP Roots 工作区并管理会话证据边界）、本地 stdio 的 `serveStdio`、`SERVER_INSTRUCTIONS`。
- `src/tools/*.ts`：MCP 工具与提示词，按 `read`（含 Prompt `write_like_me`）/ `write` / `skills` / `readonly`（ChatGPT 深度研究专用 `search` / `fetch`）分组。
- `src/http.ts`：`zhiwo serve` 提供的 Streamable HTTP `/mcp` 与 `/mcp/readonly`、动态更新 `--public-url`（`setPublicUrl`）、实时 OAuth 请求通知挂钩（`onAuthorizeRequest` / `resolveAuthRequest`）与接入/同步 API（`POST /v1/ingest`、`GET /v1/context`、`GET /v1/sync/pull`、`POST /v1/sync/push`）。
- `src/oauth.ts`：OAuth 2.1 授权端点（RFC 9728 / 8414 / 7591 / 7009、PKCE S256、refresh token 轮换与重放吊销、SSRF 校验、`web-*` 本地工具保留名防护）。
- `src/auth.ts`：access / refresh token 与 OAuth 客户端凭据存储（`.zhiwo/auth.sqlite`，只存哈希）。
- `src/conversation.ts`：客户端传入 `conversation_id` 的唯一清洗函数 `cleanConversationId()`。
- `src/proxy.ts`：`zhiwo proxy`，兼容 OpenAI `/chat/completions`、`/responses` 与 Anthropic `/messages` 的透明转发与脱敏采集代理。
- `src/ui.ts`：`startUiServer`，供 `zhiwo ui` 启动仅限回环地址访问的本地控制台（收件箱裁决、去重合并、`now.md` 草案、检索与修订历史）。

工具列表、参数、OAuth 与 HTTP 端点契约见 [docs/reference.md](../../docs/reference.md)，只在那里维护。

```ts
import { Vault } from '@zhiwo/core';
import { serveStdio } from '@zhiwo/server';

await serveStdio({ vault: Vault.open(), client: 'my-client', cwd: process.cwd() });
```

- `client` 决定权限和信任等级（资料库 `.zhiwo/config.json`），并写入回执与活动日志。
- `cwd` 在未提供 MCP Roots 时用于识别当前项目；若客户端支持 MCP Roots，会在 `roots/list_changed` 时实时刷新工作区。
- `embedder` 不传时按环境变量配置；传 `null` 表示仅用关键词检索。
- **会话依据边界**：HTTP 下按 MCP 会话隔离依据 id；stdio 下在切换工作目录、空闲超过 30 分钟或 `checkpoint` 结束当前对话后自动轮换新的 `session:` 依据 id（也可用参数 `conversation_id` 显式指定）。
- 服务自带一段指令（`SERVER_INSTRUCTIONS`），告诉模型何时读画像、按需调用 `get_context` / `write_like_me`、何时记以及如何标依据。
