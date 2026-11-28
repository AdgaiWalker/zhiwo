# @zhiwo/server

Zhiwo 的 MCP 服务。目前只有本地 stdio 方式；远程（Streamable HTTP + OAuth）在[路线图](../../docs/roadmap.md)里。

工具：`get_me`、`get_context`、`recall`、`remember`、`extract_memories`、`reinforce`、`forget`。参数见 [docs/reference.md](../../docs/reference.md)。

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
