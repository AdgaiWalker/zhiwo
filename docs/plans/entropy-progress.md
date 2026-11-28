# 架构治理：进度、任务池、待确认

目标：每条规则只有一个实现、模块边界清楚、规则由测试守住，让多个 agent 能同时改而不互相踩。
地图见 [../architecture.md](../architecture.md)。工作在分支 `refactor/entropy`（独立 worktree）上，每批一个 commit。

基线：e0f8675，429 个测试。当前：458 个测试，全部通过。

## 已完成

| 批 | commit | 做了什么 |
| --- | --- | --- |
| 1 | 441dcf9 | server 的 `index.ts` 只做导出，MCP 工具定义移到 `mcp.ts`，消掉 `index ↔ http` 循环 |
| 2 | 1ceafdc | `recall()`、`defaultSpaceFor()`、`projectFromSlug()`、`parseAsOf()`、`policyCoversSpace()`：原来在 CLI / MCP / HTTP 各写一遍。行为变化见下方「行为变化」 |
| 3 | 8da2555 | CLI：800 行 `switch` 换成命令注册表，命令按组放进 `commands/*.ts`；选项类型从三份定义并成 `FLAGS` 一份；CLI 自身路径只在 `selfLaunch()` 计算 |
| 4 | 65d61e4 | `test/architecture.test.ts`：包依赖方向、无循环、规则单一归属、文档契约；开启 `noUnusedLocals`；补上检查当场发现的缺口（`me`/`now` 不在 `--help`、6 个环境变量没有文档、「已安装的工具」判断了两遍） |
| 5 | 8199eeb | 架构地图、本文件、AGENTS.md 的 Layout 更新 |
| 6 | aa21f0b | `server/http.ts` 的 OAuth 端点拆到 `oauth.ts`（自带状态，对外只有 `handle()` 和 `sweep()`），共用的请求读写放 `httpUtil.ts`；`mcp.ts` 的读取权限判断统一成一种 |
| 7 | c2523d7 | 删掉 CLI 里没有调用方的 `readStdinSync` |
| 8 | babe4f7 | 客户端给的对话 id 只在 `cleanConversationId()` 清洗（原来 checkpoint、接入 API、代理各一份正则） |
| 9 | ddcd1ce | 按独立复审的意见加固架构测试：命令表改为加载真实模块、`import` 不再被 `import-chats` 冒充、识别双引号和动态 import、检查每组命令都被 `bin.ts` 分发；每条都用故意违规验证过会失败 |
| 10 | c764813 | 修掉复审顺带发现的旧问题：`recall` 的候选先按 `limit` 截断，再被 `deliver()` 按场合、成立性拒掉，名额没有补上，`limit: 1` 时可能明明有记录却答「没有找到」。准入判断抽成 `delivery.ts` 的 `refusal()`（`deliver()` 自己也用它），`recall()` 多取候选、先留下能交付的再截断 |
| 11 | 60edf86 | 「配置和客户端策略」从 `vault.ts` 拆到 `config.ts`（文件位置、默认值、策略推导、修改都在这一个模块；`Vault` 的同名方法只加写锁和活动日志）。采集设置的类型跟着搬过去，`capture ↔ vault` 的循环消失，架构测试里的循环白名单清空。四处各写一遍的「写临时文件再改名」并成 `fsutil.ts` 的 `atomicWrite()`（其中一处临时文件名没带进程号） |
| 12 | 本次 | `.zhiwo/` 的路径集中到 `layout.ts` 的 `statePath()` / `writeLockPath()`：原来 `'.zhiwo'` 字面量散在 13 个文件 30 多处，写锁路径写了 5 遍。改写是机械的（`join(X, '.zhiwo', …)` → `statePath(X, …)`），架构测试禁止字面量再出现在别处 |

## 行为变化

其余都是原样搬移（独立复审用新旧两个构建跑了 236 次命令对比，只差新增的 `zhiwo me | now` 帮助行；MCP `recall` 的输出和回执在 4 种客户端策略、13 种查询下逐字节相同）。有意改变的只有：

1. **CLI `recall` 和只读 `search` 现在也带实体别名**。之前只有 MCP `recall` 会把「用了同一实体另一个名字的记录」加进结果。候选上限因此从 N 条变成最多 2N 条（N 条检索结果 + N 条别名记录），篇幅预算不变。别名记录同样经过客户端策略和 `deliver()`，复审用 `vault` / `derive` 可见级别、被扣下的、假设状态的记录和受限客户端验证过没有多给。
2. **只有空白的查询直接返回空**，不再写回执，也不再拿空字符串去请求嵌入接口。带 `as_of` 的路径没变。
3. **`recall` 不再让交付不了的记录占名额**（第 10 批）。没有记录被拒时结果不变；有记录被拒时，原来会少给甚至不给，现在补足到 `limit`。开了向量检索时，因为候选取得更宽，两路融合后的排序可能有细微不同。

## 任务池

按价值排序。标「等主分支」的，是因为主 checkout 里有另一批未提交的改动正在改同一批文件
（`vault.ts`、`sources.ts`、`types.ts`、`lock.ts`、`time.ts` 等 20 多个），现在动会直接冲突。

| # | 任务 | 状态 |
| --- | --- | --- |
| T8 | `core/src/index.ts` 用 `export *` 导出所有模块的所有符号，约 150 个符号在自己文件之外没有任何使用方（另有约 30 个只有测试在用）。给 core 定一份明确的公开接口，其余改为模块内部 | 可做；要先定哪些算公开（见 D5） |
| T9 | `server/mcp.ts` 的 `createServer` 是一个 490 行的函数，登记 16 个工具。再长的话按「读 / 写 / 技能」拆成几个登记函数 | 暂不做，超过 600 行再拆 |
| T7 | MCP 服务器版本号 `0.1.0` 写死在 `mcp.ts`，和 `package.json` 各一份。发布前改成读 `package.json` | 发布时做 |

`catch` 审查已做完（全部约 100 处）：都是有意的容错（可选文件不存在、工具正在写的半行 JSON、钩子不能打断宿主），只有一处值得你定，见 D6。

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
| D6 | `.zhiwo/config.json` 写坏了（不是合法 JSON）时，程序静默退回默认设置：你给某个客户端设的限制（只许看某些空间、不许读）会全部失效，直到你运行 `zhiwo doctor` 才看得到提示。改成「文件存在但读不了就报错停下」更安全，代价是配置写坏时所有命令都不能用，钩子会静默不注入上下文 | 改成报错。这是安全相关的行为变化，所以先问你 |
| D4 | 这个分支怎么合：主 checkout 那批改动提交后，我把本分支 rebase 上去再合；还是你想先看这个分支 | 等那批改动提交后 rebase |
