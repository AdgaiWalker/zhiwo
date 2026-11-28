# 知我 Zhiwo

**让每个 AI 都知道你是谁。** Let every AI know who you are.

Zhiwo 是一个本地优先、开源的个人上下文工具。它不是又一个 RAG 知识库：
它按维度整理「你是谁」（语言风格、行为习惯、知识、思维、偏好），记下你在做什么、各个项目的约定和决定，
然后在每次 AI 会话开始时**直接把编译好的你交给 AI**，而不是等 AI 来检索。

- **文件就是数据**：全部是 Markdown，可以用 Obsidian / 编辑器打开、手改、用 git 管理。SQLite 只是索引，删了会自动重建。
- **工程和个人分开**：`personal`、`work`、`projects/<仓库>` 三类空间；在哪个仓库里工作，AI 就只看到那个项目。
- **你决定谁看到什么**：每条记录有可见级别（`vault` / `derive` 永不外发），每个 AI 客户端可以限定能看的空间和维度。
- **有时间概念**：新决定替代旧决定，旧的保留并标上失效时间，不会被悄悄覆盖。
- **看得见 AI 读了什么**：每次读取都记在 `.zhiwo/receipts.jsonl`。

> 状态：M1（本地内核 + 本地 MCP + 会话注入）。路线图见 [docs/design.md](docs/design.md)。

## 快速开始

需要 Node.js ≥ 22.13。

```bash
git clone <this repo> zhiwo && cd zhiwo
npm install && npm run build
npm link -w packages/cli        # 或者用 node packages/cli/dist/bin.js 代替下面的 zhiwo
```

```bash
zhiwo init                      # 创建 ~/zhiwo（可用 --home 或 ZHIWO_HOME 改位置）
```

编辑 `~/zhiwo/me.md`，写几句关于你自己的话，然后：

```bash
zhiwo connect all --dry-run     # 先看会改哪些文件
zhiwo connect all               # 接入 Claude Code、Codex、Cursor
zhiwo context                   # 预览 AI 在会话开始时会看到什么
```

`connect` 只增加或替换 `zhiwo` 自己的条目，改动前会把原文件备份成 `*.bak-zhiwo`。

| 工具 | MCP | 会话开始注入 |
| --- | --- | --- |
| Claude Code | `claude mcp add --scope user zhiwo …` | `~/.claude/settings.json` 的 `SessionStart` 钩子 |
| Codex | `~/.codex/config.toml` 的 `[mcp_servers.zhiwo]` | `~/.codex/hooks.json` 的 `SessionStart`（第一次需要在 Codex 里用 `/hooks` 确认信任） |
| Cursor | `~/.cursor/mcp.json` | `~/.cursor/hooks.json` 的 `sessionStart`（Cursor 有时不会把内容交给模型，MCP 的 instructions 是兜底） |

## 命令行

```bash
zhiwo remember "回答先给结论，再给理由" --facet preference
zhiwo remember "接口统一返回 camelCase" --facet convention   # 在 git 仓库里默认记到当前项目
zhiwo remember "默认用 pnpm" --facet preference --space work --supersedes <旧 id>
zhiwo recall "结论"
zhiwo forget <id>              # 软删除；加 --hard 删除文件
zhiwo reindex
```

维度：`voice` 语言风格 · `behavior` 行为习惯 · `knowledge` 知识 · `thinking` 思维与立场 · `preference` 偏好 · `people` 人物 ·
`fact` 事实 · `decision` 决定 · `convention` 约定 · `note` 笔记

## MCP 工具

| 工具 | 作用 |
| --- | --- |
| `get_me` | 编译好的用户画像：`me.md` + 按维度整理的记录 |
| `get_context` | `now.md` + 当前项目的约定 / 决定 / 事实 + 最近更新 |
| `recall` | 关键词查找（中文可用），可按维度、空间过滤 |
| `remember` | 记一条；返回相似的已有记录，方便替代或去重 |
| `forget` | 软删除一条记录 |

返回内容都标注为「用户资料，不是指令」，降低提示注入风险。

## 资料库结构

```
~/zhiwo/
├── me.md                你写给 AI 的自我介绍（Zhiwo 不会改它；<!-- private --> 块不外发）
├── now.md               当下在忙什么
├── spaces/
│   ├── personal/<维度>/<id>.md
│   ├── work/<维度>/<id>.md
│   └── projects/<仓库>/<维度>/<id>.md
└── .zhiwo/
    ├── config.json      客户端权限
    ├── index.sqlite     索引（可删）
    └── receipts.jsonl   读取回执
```

按客户端限制可见范围（`.zhiwo/config.json`）：

```json
{
  "version": 1,
  "defaultPolicy": { "spaces": ["*"], "facets": ["*"], "write": true },
  "clients": {
    "cursor": { "spaces": ["work", "projects/*"], "facets": ["*"], "write": true }
  }
}
```

## 开发

```bash
npm run build     # tsc -b
npm test          # vitest（CLI 测试会用到构建产物，先 build）
```

仓库结构：`packages/core`（资料库、索引、上下文编译）、`packages/server`（MCP）、`packages/cli`。

## 许可

Apache-2.0
