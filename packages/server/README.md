# @zhiwo/server

Zhiwo 的服务端：把资料库交给 AI 工具。

- `src/mcp.ts`：`createServer`（建服务器、算好每个会话的上下文）、本地 stdio 的 `serveStdio`。
- `src/tools/*.ts`：MCP 工具，按读 / 写 / 技能 / 只读分组。
- `src/http.ts`：`zhiwo serve` 用的 Streamable HTTP 服务、接入 API（`/v1/ingest`、`/v1/context`）。
- `src/oauth.ts`：HTTP 服务前面的 OAuth 2.1 授权端点。
- `src/auth.ts`：token 和 OAuth 客户端的存储（`.zhiwo/auth.sqlite`，只存哈希）。
- `src/proxy.ts`：`zhiwo proxy`，记录经过的对话的转发代理。

工具列表、参数和 HTTP 端点见 [docs/reference.md](../../docs/reference.md)，只在那里维护。

```ts
import { Vault } from '@zhiwo/core';
import { createServer, serveStdio } from '@zhiwo/server';

await serveStdio({ vault: Vault.open(), client: 'my-client', cwd: process.cwd() });
```

- `client` 决定权限（资料库 `.zhiwo/config.json`）并记在回执里。
- `cwd` 用来识别当前项目。
- `embedder` 不传时按环境变量配置；传 `null` 表示只用关键词。
- 一个服务进程算一次对话：它写入的记录共用同一份 `session:` 依据。
- 服务自带一段指令（`SERVER_INSTRUCTIONS`），告诉模型什么时候读、什么时候记、怎么标依据。
