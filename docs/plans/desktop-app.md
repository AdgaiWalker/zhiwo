# 桌面应用：技术架构与实施规划

> 2026-11-29。配套产品与交互设计见 [client-app.md](../client-app.md)。
> 本文回答桌面客户端如何在严格遵守 [architecture.md](../architecture.md) 与 [AGENTS.md](../../AGENTS.md) 全部不变量的前提下落地：运行壳选型、多进程并发与实时推送、本机多 Agent 检测与分项接耦、Claude / ChatGPT 远程 Connector 双通道架构，以及分步交付里程碑。

---

## 一、目标与范围边界

**目标：装一个桌面应用就全有了。** 对话首页、治理与观测中心、自我模型与记忆资产库、本机多 Agent 自动探测与分项接入、网页端 Connector 托管、采集抽取流水线与跨端同步，全部开箱即用；不要求用户提前安装 Node/npm，也不用开终端敲命令。

第一版明确**不做**：

- 手机原生端、PWA 或浏览器网页版管理后台（`zhiwo ui` 继续作为纯 CLI 轻量兜底存在，但不承载完整的桌面端前端）；
- 用 URL 查询串携带令牌管理资料库——桌面前端与主进程走隔离 IPC，彻底不经过网络；
- 第一版先只打包验证 macOS（arm64 / x64），代码不写死平台路径，Windows / Linux 安装包与公证签名放在发布阶段。

---

## 二、外壳选型与 M0 硬性约束

延续并验证 **Electron（锁定版本 ≥ 35，要求内置 Node ≥ 22.14）**：

| 维度 | 选用 Electron ≥ 35 |
| --- | --- |
| **SQLite 运行时** | `@zhiwo/core` 全部存储基于 Node 原生 `node:sqlite`（`engines >= 22.13`）。Electron 35+ 主进程与 `utilityProcess` 直接自带兼容的 `node:sqlite`，**零额外打包 90 MB Node 二进制体积，也不需要维护主进程 ↔ 子进程生命周期** |
| **内置 CLI 执行** | 设置 `ELECTRON_RUN_AS_NODE=1` 直接以应用自身可执行文件拉起内置的 `cli/bin.js`，外部工具的 Hook 与 stdio MCP 复用同一份运行库 |
| **系统能力** | 原生系统托盘/菜单栏常驻、桌面授权通知条、单实例唤醒、文件拖拽导入、开机自启均成熟可用 |
| **退路条件** | 若 M0 实测 Electron 对 `node:sqlite` 或 `sqlite-vec` 动态库加载存在宿主环境问题：`node:sqlite` 不可用则退回 Tauri + 独立打包 Node；仅 `sqlite-vec` 不可用则按现有架构优雅退回 JS 向量比对，其余计划不变 |

### `asarUnpack` 解包清单（打包必填）

由于外部进程（Claude Code、Cursor 等）与 SQLite 原生扩展无法读取 `app.asar` 虚拟包内部文件，构建配置（`electron-builder`）必须把以下文件解包到 `app.asar.unpacked`：

1. 内置命令行入口产物（`packages/cli/dist/**`）及其包装启动脚本；
2. `@zhiwo/dsh-plugin` 完整编译目录（供 DeepSeek Harness 外部进程加载）；
3. `sqlite-vec` 原生动态库二进制（`*.dylib` / `*.so` / `*.dll`）。

---

## 三、包结构与内核前置解耦

严守 `test/architecture.test.ts` 的**单向依赖、无循环、一条规则单一实现**约束：

```text
packages/
  core/          内核：新增 tools 探测/配置管理（从 cli 下沉）与 Vault.setClientPolicy
  server/        服务端：MCP/OAuth/Sync/Proxy（为 HttpHandle 增加 setPublicUrl 与本地弹窗授权挂起）
  app-api/       【新】传输无关的应用接口层（Typed RPC Actions + 实时事件流 + streamChat），纯 TS 易单测
  cli/           命令行二进制（connect 改调 @zhiwo/core，自身只留命令行交互与参数解析）
  desktop/       【新】Electron 桌面客户端
    src/main/      窗口、托盘、单实例、IPC 路由、HTTP/隧道托管、utilityProcess 调度、fs.watch 推送
    src/preload/   contextBridge 仅暴露白名单 invoke / subscribe 接口
    src/renderer/  React + TypeScript + Vite + 纯 CSS（跟随系统深浅色，不引入重 UI 库）
    build/         图标、electron-builder 与 asarUnpack 配置
  dsh-plugin/    保持不变
```

依赖方向（必须单向无环，严禁跨级反向引用 `cli`）：

```text
desktop ──▶ app-api ──▶ server ──▶ core ◀── dsh-plugin
cli     ──────────────▶ server ──▶ core
```

### 开始写客户端前要在内核补齐的 3 个口子

1. **把本机工具探测与配置下沉到 `@zhiwo/core`（单一实现）**
   - 目前 [connect.ts](file:///Users/qingj/Documents/zhiwo/packages/cli/src/connect.ts) 在 `packages/cli` 内，按规则 `app-api` 禁止反向导入 `cli`。需将工具配置生成与改写核心迁入 `packages/core/src/connect.ts`，CLI 的 `zhiwo connect` 变成它的薄壳。
   - 在 [tools.ts](file:///Users/qingj/Documents/zhiwo/packages/core/src/tools.ts) 的 `LOCAL_TOOLS` 中补充 **`claude-desktop`**（macOS `~/Library/Application Support/Claude/claude_desktop_config.json`），使本机支持列表达到 7 类工具，并拆分 4 个纯接口：
     - `detectLocalTools(home?)`：综合检查配置目录、`PATH` 命令、macOS `.app` 包存在性，区分「已安装未接 / 已接入 / 路径过期 / 未安装」；
     - `inspectToolConnection(target, launch)`：读取各工具现存配置，返回 `{ mcp, sessionStart, capture, pathValid, files }`；
     - `connectTool(target, launch, { dryRun, enableMcp, enableSessionStart, enableCapture })`：支持三条通道按开关单独写入（写前强制备份 `*.bak-zhiwo`）；
     - `disconnectTool(target, { dryRun })`：精确摘除 Zhiwo 条目及标记段，保留用户原有其余配置。
2. **补齐 `Vault.setClientPolicy()` 与按客户端采集开关**
   - [config.ts](file:///Users/qingj/Documents/zhiwo/packages/core/src/config.ts) 已有完整的 `spaces` / `facets` / `permissions` 数据结构与 `updateConfig()`，在 [vault.ts](file:///Users/qingj/Documents/zhiwo/packages/core/src/vault.ts) 封装持写锁、写审计安全事件（`action: 'policy'` / `security: true`）的 `setClientPolicy(client, patch)`，让界面中的预设档位（编程搭档 / 完全了解我 / 严格只读）与矩阵细调走同一道锁与审计入口。
3. **补齐服务端热改公网地址与本机授权挂起回调（[http.ts](file:///Users/qingj/Documents/zhiwo/packages/server/src/http.ts) / [oauth.ts](file:///Users/qingj/Documents/zhiwo/packages/server/src/oauth.ts)）**
   - `HttpHandle` 增加 `setPublicUrl(url: string)` 更新动态 `base` 引用，实现用户开关隧道时免重启热更新 OAuth Protected Resource / Authorization Server 元数据与 `issuer`；
   - `createOAuth` 增加可选的 `onAuthorizePrompt` 挂起钩子：当桌面客户端主进程在线时，把浏览器发起的 OAuth 授权请求同步弹成桌面确认条，用户点一次 `[允许]` 即刻放行并返回授权码，无需手动输入批准码（同时保留随机批准码表单，手机或异地浏览器依然可用）。

---

## 四、进程分工、实时可观测与安全边界

```text
┌ Zhiwo.app (Electron ≥ 35) ───────────────────────────────────────────────────────┐
│                                                                                   │
│  主进程 Main Process (Node 22+)                                                   │
│   ├─ @zhiwo/app-api：全部高频毫秒级操作（对话记录、inbox、receipts、strategy、连接）│
│   ├─ 本地 HTTP 服务：127.0.0.1:8787（/mcp、/mcp/readonly、/v1/ingest|context|sync）│
│   ├─ 队列与文件监听器：fs.watch(.zhiwo/{activity,receipts}.jsonl, queue/, lock)     │
│   │    └─ 实时经 IPC 向前端推送脉冲计数/回执/异常告警，并同步刷新托盘红点            │
│   ├─ Connector 子进程管理器：按需托管 Tailscale Funnel / Cloudflare Tunnel / Proxy │
│   └─ 系统托盘、全局快捷键、开机自启、~/.local/bin/zhiwo 安装器                      │
│                                                                                   │
│  工作进程 utilityProcess（不阻塞 UI，走 write.lock + SQLite WAL 并发读写）         │
│   └─ 重任务调度：processSources 抽取、backfill 回填、import-chats、internalize、   │
│                  embed 补建向量、reindex 重建索引、syncVault 跨端增量同步、watch    │
│                                                                                   │
│  渲染进程 Renderer（Chromium Sandbox）                                             │
│   └─ contextIsolation=true, sandbox=true, nodeIntegration=false, CSP strictly app │
│   └─ 仅通过 window.zhiwo.invoke() / subscribe() 通信，永远拿不到 API Key 与路径写权限│
│                                                                                   │
│  内置 CLI 入口：ELECTRON_RUN_AS_NODE=1 "<Zhiwo.app可执行>" "<unpacked/cli/bin.js>" │
│   └─ 供外部 7 大工具的 Hook / stdio MCP / 独立 CLI 终端直接复用                      │
└───────────────────────────────────────────────────────────────────────────────────┘
```

### 六项关键工程防线

1. **写锁与并发安全**：客户端主进程、`utilityProcess` 与外部终端里的 `claude-code` / `cursor` MCP 进程通过同一把 `.zhiwo/write.lock` 协作。由于长批写入现已自带约 1 秒锁让渡（`yieldLock`），后台跑万级导入或补建向量时，用户在界面点「确认 / 撤回 / 记一条」或外部钩子入队几乎无感切入，SQLite WAL + `openDatabase` 等待参数共同保证零写冲突。
2. **远程 Connector 通道彻底物理隔离**：
   - **方式 A（本机托管固定隧道）**：隧道（`tailscale funnel` / `cloudflared`）仅转发 `127.0.0.1:8787` 的标准 MCP/OAuth 端口；桌面端管理接口**根本不在 HTTP 上监听**，外网不可能访问 UI 与本地文件操作。
   - **方式 B（绑定云端同步节点）**：客户端周期性调用 `@zhiwo/core/sync.ts` 与用户自托管 VPS/NAS 的 `zhiwo serve` 增量同步（仅同步非 `vault` 记录与允许同步的非 `local-only` 来源，本地保留独立的 `history.sqlite` 与 `auth.sqlite`）。
   - **远程信任隔离**：`oauth.ts` 按回调域将网页端自动归为 `claude-ai` / `chatgpt` / `grok` 并锁为默认 `untrusted`（与 [AGENTS.md](../../AGENTS.md) 规则一致，即使动态注册提交 `claude-code` 也会被 `remoteLabel` 强改前缀为 `web-claude-code`），网页端写回的任何内容必先落入「治理与观测 → 待办」待人类点确认。
3. **API Key 隔离**：所有 `.zhiwo/.env` 的读写仅发生于主进程；发往渲染进程的状态对象统一脱敏为 `{ provider, model, baseUrl, hasKey, keyHint: '****12ab' }`。
4. **流式对话与原话保真（`streamChat`）**：在 `@zhiwo/app-api` 实现针对 Anthropic / OpenAI Compatible / Gemini 的流式输出（`streamChat`），每轮对话默认使用 `compileSessionOrPack()` 注入当前上下文。用户在聊天页输入的消息记作 `app` 客户端来源（`trusted`，本人原话 `verbatim`），而模型侧触发的观察写入仍严格过依据门禁与注入规则检查（`guard.ts`）；开启「无痕」时仅保留在渲染层内存状态，不调用 `SourceStore`、不抽取、不写回执。
5. **CLI 路径漂移自愈**：应用更新或被拖入 `/Applications` 后安装路径发生变化时，启动即调用 `inspectToolConnection` 校验各工具配置中的二进制路径；发现失效时在界面顶部与「连接」页直接突出显示 `[一键修复路径]`。
6. **测试友好**：`@zhiwo/app-api` 保持纯粹输入输出（注入临时资料库与假 `Embedder`/`LLM`/`connect` 执行器），跑全量单测不需要启动 Electron 窗口；桌面端自身配合少量 Playwright Electron 集成测试守住关键主路径。

---

## 五、重排后的实施里程碑（M0～M6）

围绕「尽快跑通全量连接管控与可观测中心 → 再打磨全套记忆资产 → 最后接入应用内流式对话与打包」推进：

| 里程碑 | 交付内容 | 验收标志 |
| --- | --- | --- |
| **M0 运行时验证** | 验证 Electron ≥ 35 主进程与 `utilityProcess` 中的 `node:sqlite`（含 FTS5 trigram）、`sqlite-vec` 动态库加载及 `ELECTRON_RUN_AS_NODE` 跑现有 CLI 测试子集 | 输出一页验证结论与 `asarUnpack` 验证清单，确认无兼容性阻断 |
| **M1 内核补口与 `app-api`** | 将 `connect` 能力下沉进 `@zhiwo/core`（补 `claude-desktop`、`detect`/`inspect`/`connect(三通道独立开关)`/`disconnect`）；新增 `Vault.setClientPolicy`；为 `HttpHandle` 增加 `setPublicUrl` 与本地 OAuth 授权挂起回调；新建 `packages/app-api` 与全量单测 | 现有测试全绿，新增 `app-api` 单测覆盖全部 RPC action，且 `test/architecture.test.ts` 零报错 |
| **M2 桌面骨架与实时心跳** | `packages/desktop`：单实例、窗口/托盘常驻、安全沙箱与自定义协议、内置 HTTP 服务自启、`utilityProcess` 任务调度器、`fs.watch` 实时推送与左下角心跳状态胶囊、首次打开/创建资料库引导 | 打开桌面窗口，托盘、状态灯正常运行；终端跑 CLI 记一条记录，应用内毫秒级无刷新更新数字 |
| **M3 `🔌 连接` 与 `🧭 治理与观测`** | 本机 7 类工具自动探测、单工具抽屉（3 通道开关 + 权限预设/矩阵 + 编译预览 + 一键断开/修复）；方式 A（Tailscale/Cloudflare 固定隧道）与方式 B（云端节点）Connector 向导 + 本机桌面弹窗授权；治理 6 合 1 清零流、`now.md` 草案对比、实时流水线/重试、AI 读取账单、安全审计与 `scan` | 在真实 macOS 环境点「接入 Cursor / Claude 桌面版」，开启真实对话能看到队列实时状态、读取账单与待确认卡片；网页端 Claude/ChatGPT 可通过隧道+本机弹条授权完成连接 |
| **M4 `🧠 记忆`、来源管线与 `⚙️ 设置`** | 空间账本与 `--as-of` 历史回溯、六维画像与置顶、`me/now/glossary` 编辑、实体专页与按实体归纳、语言原句勾选放行、技能管理、时间流与 `timeline`/版本 `undo`；拖拽导入与回填预览、来源隐私开关；模型配置连通测试、`zhiwo sync`、CLI 软链安装与 `doctor` | 全量离线导入、隐私隔离、实体归纳、版本回滚、跨端增量同步全流程不经终端全部跑通 |
| **M5 `💬 对话`（默认首页）** | 新对话空态脉搏卡与首次发现引导卡；Anthropic / OpenAI Compatible / Gemini `streamChat` 流式对话；右侧「本轮用到的记忆」面板；行内「已记下 / 我注意到…」交互卡片与无痕开关；无 LLM 时的降级速记模式 | 配好模型后自然聊天：回复逐字流式出现，说出新偏好当场显示「已记下」卡片且可撤销，回复下可展开溯源记忆并当场修改/设为 `vault` |
| **M6 端到端回归与 macOS 打包** | Playwright 驱动 Electron 关键路径端到端测试；`electron-builder` 输出 `arm64 / x64` `.dmg`；开机自启与路径移动自愈测试 | 拷贝 `.dmg` 到一台未装 Node.js 的干净 Mac 上安装运行，本机工具接入、连接与后台采集全部正常 |

---

## 六、对应文档关系说明

- [client-app.md](../client-app.md)：本文档的唯一**产品形态与交互设计**权威源；
- [roadmap.md](../roadmap.md)：`D5` 项统一跟踪 `M0～M6` 进度；
- [packages/server/src/ui.ts](../../packages/server/src/ui.ts)（`zhiwo ui`）：保留为纯终端用户的无桌面应急控制台，不做重型 SPA 同步。
