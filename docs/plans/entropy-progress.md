# 架构治理：进度、任务池、待确认

目标：每条规则只有一个实现、模块边界清楚、规则由测试守住，让多个 agent 能同时改而不互相踩。
地图见 [../architecture.md](../architecture.md)。工作在分支 `refactor/entropy`（独立 worktree）上，每批一个 commit。

基线：e0f8675，429 个测试。当前：456 个测试，全部通过。

## 已完成

| 批 | commit | 做了什么 |
| --- | --- | --- |
| 1 | 441dcf9 | server 的 `index.ts` 只做导出，MCP 工具定义移到 `mcp.ts`，消掉 `index ↔ http` 循环 |
| 2 | 1ceafdc | `recall()`、`defaultSpaceFor()`、`projectFromSlug()`、`parseAsOf()`、`policyCoversSpace()`：原来在 CLI / MCP / HTTP 各写一遍。CLI 的 `recall` 因此多了实体别名这一步（之前只有 MCP 有） |
| 3 | 8da2555 | CLI：800 行 `switch` 换成命令注册表，命令按组放进 `commands/*.ts`；选项类型从三份定义并成 `FLAGS` 一份；CLI 自身路径只在 `selfLaunch()` 计算 |
| 4 | 65d61e4 | `test/architecture.test.ts`：包依赖方向、无循环、规则单一归属、文档契约；开启 `noUnusedLocals`；补上检查当场发现的缺口（`me`/`now` 不在 `--help`、6 个环境变量没有文档、「已安装的工具」判断了两遍） |
| 5 | 8199eeb | 架构地图、本文件、AGENTS.md 的 Layout 更新 |
| 6 | aa21f0b | `server/http.ts` 的 OAuth 端点拆到 `oauth.ts`（自带状态，对外只有 `handle()` 和 `sweep()`），共用的请求读写放 `httpUtil.ts`；`mcp.ts` 的读取权限判断统一成一种 |
| 7 | — | 删掉 CLI 里没有调用方的 `readStdinSync` |

## 任务池

按价值排序。标「等主分支」的，是因为主 checkout 里有另一批未提交的改动正在改同一批文件
（`vault.ts`、`sources.ts`、`types.ts`、`lock.ts`、`time.ts` 等 20 多个），现在动会直接冲突。

| # | 任务 | 状态 |
| --- | --- | --- |
| T1 | `.zhiwo/` 下的路径集中到一个 `layout` 模块（`statePath(root, 'index')`）。现在 `'.zhiwo'` 这个字面量散在 13 个文件 30 多处，`write.lock` 的路径写了 5 遍。做完后加测试：字面量只许出现在 `layout.ts` | 等主分支 |
| T2 | 消掉 `capture ↔ vault` 的类型循环：把 `CaptureSettings` 挪到 `types.ts`，然后清空测试里的白名单 | 等主分支 |
| T3 | `vault.ts`（839 行）同时管记录、客户端策略和配置、回执、活动日志。把「配置和策略」拆成独立模块，`Vault` 保留记录读写 | 等主分支 |
| T6 | `catch {` 审查：`core` 里正被主分支改动的 12 个文件还没看（约 35 处） | 等主分支 |
| T8 | `core/src/index.ts` 用 `export *` 导出所有模块的所有符号，约 150 个符号在自己文件之外没有任何使用方（另有约 30 个只有测试在用）。给 core 定一份明确的公开接口，其余改为模块内部 | 可做；要先定哪些算公开（见 D5） |
| T9 | `server/mcp.ts` 的 `createServer` 是一个 490 行的函数，登记 16 个工具。再长的话按「读 / 写 / 技能」拆成几个登记函数 | 暂不做，超过 600 行再拆 |
| T7 | MCP 服务器版本号 `0.1.0` 写死在 `mcp.ts`，和 `package.json` 各一份。发布前改成读 `package.json` | 发布时做 |

已审查、不需要改的：`cli`、`server`、`dsh-plugin` 和 `core` 其余文件里的 53 处 `catch {`，都是有意的容错（可选文件不存在、工具正在写的半行 JSON、钩子不能打断宿主）。

评估后决定不做的：

- `http.ts` 和 `proxy.ts` 各有一个 `readBody`：上限、返回类型、错误类型都不同，合并后要加三个参数，比两份 8 行代码更难读。
- `project.ts` 和 `lib/skillMd.ts` 各有一个 `slugify`：一个给项目名（保留 `.` `_`），一个给技能名，语义不同。
- `extract.ts` 和 `doctor.ts` 各有一个 `fingerprint`：一个是哈希，一个是去标点比较，只是重名。

## 等你定

| # | 事项 | 我的建议 |
| --- | --- | --- |
| D1 | `lib/serving.ts`（篇幅规划器，约 400 行加两个测试文件）在 Zhiwo 里没有任何调用方，只是被导出。删掉，还是留给将来「按窗口交付长原文」用？ | 没有近期计划就删；要用时从前身项目再移植 |
| D2 | 几个调节用的环境变量沿用前身项目的名字，没有 `ZHIWO_` 前缀（`EXTRACTION_GUARD_MIN_JACCARD`、`EXTRACTION_GUARD_MIN_JACCARD_CJK`，以及 D1 里的四个）。改名会让已设置旧名的人失效 | 现在还没发布，直接改成 `ZHIWO_` 前缀 |
| D3 | 接入 API 对 `project` 的归一化（`http.ts`）和 `slugify()` 规则略有不同（对开头的 `_` 和结尾的 `.` `_` 处理不一样）。统一到 `slugify()` 会让极少数项目名落到另一个空间 | 统一，趁还没有外部调用方 |
| D5 | core 的公开接口范围（T8）：现在所有符号都对外。发布到 npm 之后再收就是破坏性变更 | 发布前收：只留 CLI、server 和插件实际用到的，加上各模块的选项和结果类型 |
| D4 | 这个分支怎么合：主 checkout 那批改动提交后，我把本分支 rebase 上去再合；还是你想先看这个分支 | 等那批改动提交后 rebase |
