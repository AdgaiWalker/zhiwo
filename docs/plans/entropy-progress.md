# 架构治理：进度、任务池、待确认

目标：每条规则只有一个实现、模块边界清楚、规则由测试守住，让多个 agent 能同时改而不互相踩。
地图见 [../architecture.md](../architecture.md)。工作在分支 `refactor/entropy`（独立 worktree `~/Documents/zhiwo-entropy`）上，每批一个 commit。

基线：e0f8675，429 个测试。当前（已并入 `main` 的 `6ed9517`）：510 个测试，全部通过；测试文件的类型检查也通过。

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
| 12 | 453bcb4 | `.zhiwo/` 的路径集中到 `layout.ts` 的 `statePath()` / `writeLockPath()`：原来 `'.zhiwo'` 字面量散在 13 个文件 30 多处，写锁路径写了 5 遍。改写是机械的（`join(X, '.zhiwo', …)` → `statePath(X, …)`），架构测试禁止字面量再出现在别处 |
| 13 | bfc3a8f | 收窄模块接口：35 个「自己文件之外完全没人用」的函数和常量不再导出，其中 2 个连自己文件里也没人用（`currentVoiceCard`、`PERMISSION_NAMES`），直接删掉。架构测试新增一条：函数、常量、类不许无人使用地导出（类型不算；`lib/` 不算）。按第二轮独立复审的意见，架构测试改用 TypeScript 编译器解析 import 和导出，不再用正则：注释和字符串里的 `from '…'` 不再误报，带注释的动态 import、按包名 `zhiwo` 引用 CLI、伸进别的包的 `dist/` 都能拦住 |
| 14 | 98f6835 | MCP 服务器报告的版本号从 `package.json` 读，不再在 `mcp.ts` 里另写一份 |
| 15 | a5bd4b6 | `ZHIWO_CAPTURE_OFF` 只在 `captureOffByEnv()` 读一次（原来三处） |
| 16 | ce857cf | 测试文件原来不做类型检查（构建排除了它们，vitest 只剥类型不检查）。新增 `tsconfig.test.json`，CI 多跑一步 `tsc -p tsconfig.test.json`；现有 4 处类型错误已修 |
| 17 | 5573938 | 按第三轮独立复审修：`recall` 改成「先按原样检索，只有名额被交付不了的记录占掉时才往后多找，并且只用来补这些名额」，被拒的候选仍然交给 `deliver()` 记下原因；`config.ts` 里改配置的函数不再从 `@zhiwo/core` 导出（否则可以绕过写锁和活动日志改信任级别），并加测试规定只有 `vault.ts` 能调用；读不了配置时返回默认值的副本而不是共享对象；`index-db.ts` 用 `instanceof LockBusyError` 取代按名字字符串比较；版本号读不到 `package.json` 时不再让整个 server 加载失败；架构测试的单一归属规则改为读语法树里的字符串（注释里提到路径不算，换引号或拼接绕不过去），当场又查出 CLI 里一处手拼的 `.zhiwo` 路径 |
| 18 | afe9124 | `@zhiwo/core` 的对外接口从 `export *` 改成按名字列出：别的包和脚本实际用到的 92 个函数、常量、类，加上全部类型。原来因为测试经由 `index` 引用而对外可见的 44 个内部函数（各种 `parseXxx`、`buildQuery`、`hybridRecall` 等）不再对外，测试改为直接引用所在模块。没人用的三个命名空间导出（`serving`、`skillMd`、`repoKey`）一并去掉。架构测试规定：`index.ts` 不许 `export *`，列出的每个名字都要有别的包或脚本在用 |
| 19 | 3526260 | **合并 `main`**（`6ed9517`：安全隔离、并发存储、多 Agent 适配，61 个文件约 2000 行）。15 个文件 23 处冲突。先在 `main` 工作区的快照上演练并验证，`main` 提交后内容与快照完全一致，演练结果直接用于正式合并。那边改的是已被搬走的代码，所以改动要搬到新位置：OAuth 加固进 `oauth.ts` / `httpUtil.ts`，MCP 工具的改动进 `mcp.ts` 并重新套用统一函数，CLI 的改动进 `command.ts` / `connect.ts` / `commands/`。架构测试在合并时拦下三处新的重复（手拼的 `.zhiwo` 路径、dsh 插件自己那份采集配置判断），已改用统一函数 |
| 20 | beafba0 | `mcp.ts`（合并后 564 行）按工具分组拆到 `tools/{read,write,skills,readonly}.ts`，共用的会话上下文是 `ToolContext`；`mcp.ts` 只剩建服务器和算上下文。逐行比对为原样搬移。架构测试规定工具只能在分组里登记、每组都被接上、分组之间不互相引用 |
| 21 | 9a06bfe | 并入 `main` 后重新扫描它带来的新代码。本机工具的名单原来有三份（`connect` 的 `TARGETS`、可采集的 `TRANSCRIPT_CLIENTS`、默认可信的 `BUILTIN_TRUSTED`），那次更新加 Antigravity 时三处都改了；每个工具的目录（`~/.codex` 和 `CODEX_HOME`、`~/.gemini`、Antigravity 的三个变体目录、`DSH_HOME`）在 CLI、core 和 dsh 插件里各写一遍。现在名单是 `core/tools.ts` 的 `LOCAL_TOOLS`，目录是 `toolHome` / `ANTIGRAVITY_DIRS`，dsh 会话文件名是 `dshTranscriptFile()` |
| 22 | 9e18186 | 按工具分派的三处做成穷尽的：原来新增一个工具时，`parseTranscript` 会把它当成 Claude Code 解析，`findTranscripts` 会把它当成 Codex 去找会话，`connect` 要到运行时才报错。现在往 `LOCAL_TOOLS` 加一个名字，编译器会指出这三处（已用临时加一个工具验证） |
| 23 | bece8f9 | 自审的 9 条：core README 示例、`parseTranscript` 对不认识的客户端的报错、`recall` 复用查询向量、`readConfig` 不再交出共享默认对象、采集重试路径原子写入、`trust` 名单去重、架构测试白名单去掉过时条目并规定每条都必须确实没人用、两处过时说明 |
| 24 | 965231d | 第四轮独立复审的两处小问题：`serve` / `proxy` 的后台进程路径、合并时丢掉的 AGENTS.md 文字 |
| 25 | d074951 | 五个 SQLite 存储各自打开数据库、各设一遍 WAL 和等待时长，收成 `core/sqlite.ts` 的 `openDatabase()`（各自的等待时长不变） |
| 26 | aaf3295 | 第五轮独立复审的两处：`serve` / `proxy` 取后台进程路径时不再可能抛错（`workerLaunch()`）；`readConfig` 返回深拷贝，默认策略里的数组也不再共享 |
| 27 | 本次 | 修 CI：推送后 Ubuntu / Node 24 上的规模测试失败。测试本身通过了，但它一次同步写 1 万条记录，在慢的 CI 机器上把测试线程占了 63 秒，超过 vitest 内部 60 秒的通信超时（上一次是 46 秒，没越线）。本地对比写入速度没有变化（旧 `main` 40.2 秒，现在 38.8 秒）。测试改成分 10 批写、批间让出线程 |

批 1–25 已推送到 GitHub 的 `main`。

## 对照清单

目标里列的十二个方面，各自的状态：

| 方面 | 状态 |
| --- | --- |
| UI 组件与设计系统 | 不适用：这个仓库没有界面（CLI、MCP/HTTP 服务、一个插件）。唯一的页面是 OAuth 授权页，一段内联 HTML，在 `oauth.ts` |
| 业务逻辑与领域模型 | 每条规则一个实现（见 architecture.md「一条规则只写一处」），由测试守住 |
| API 接口与数据契约 | 命令、MCP 工具、环境变量都必须出现在 reference.md，由测试守住；`@zhiwo/core` 的对外接口按名字列出 |
| 状态管理与数据流 | 每个状态文件的归属和能否重建列在 architecture.md；路径只在 `layout.ts` |
| 数据访问与缓存 | SQLite 只有一种打开方式；原子写入只有一个实现；配置读写只在 `config.ts` |
| 配置与环境变量 | 每个模块读自己的变量（LLM、嵌入、采集开关、工具目录），重复读取的已收拢；文档契约由测试守住。变量改名（D2）和配置写坏时怎么失败（D6）在「等你定」 |
| 错误处理与重试 | 约 100 处 `catch` 逐个看过，都是有意的容错；重试只有两处（采集队列、流水线），语义不同，各自保留；按工具分派改成穷尽的 |
| 日志与可观测性 | 审计走 `vault.activity`，交付走回执，都只有一个写入点；CLI 和服务的错误输出没有重复实现 |
| 权限与身份认证 | 策略推导只在 `config.ts`；改配置只能经 `Vault`（加锁、记日志），由测试守住；OAuth 在 `oauth.ts`，token 在 `auth.ts` |
| 命名、目录结构与模块边界 | 包依赖方向、无循环、不跨包相对引用、不无主导出，由测试守住；CLI 和 MCP 工具按组分文件 |
| 工具函数与公共基础设施 | `fsutil`、`sqlite`、`layout`、`tools`、`lock` 各管一件事；评估过不该合并的重名函数列在「评估后决定不做的」 |
| 测试、构建与开发工具链 | 测试文件纳入类型检查并进 CI；开启未使用符号检查；架构测试随 `npm test` 跑 |

## 独立复审

两轮，都由不带上下文的 agent 对照新旧代码做，只读。

- 第一轮（批 1–5）：新旧两个构建跑 236 次命令对比，只差新增的帮助行；MCP `recall` 的输出和回执逐字节相同。指出两处没写明的行为变化（已写进下方）和架构测试的漏洞（批 9 修）。
- 第二轮（批 6–9）：OAuth 拆分逐行比对为原样搬移，129 个请求（注册、授权、锁定、PKCE、刷新轮换、撤销、只读 token、接入 API）新旧响应完全一致；对话 id 清洗三处调用等价。指出架构测试用正则会误报和漏报（批 13 修）。
- 第三轮（批 10–14）：确认没有任何内容绕过 `deliver()`；配置拆分在全新资料库、缺配置、坏配置、带未知键等情况下新旧输出逐字节相同；24 处路径改写结果一致；35 个取消导出的名字在文档、脚本、测试里都没有引用。指出 `recall` 修复的三处副作用和架构测试的漏洞，以及配置模块多导出了能绕过写锁的函数（批 17 修）。
- 第四轮（批 19 的合并结果，对照 `main` 的 `6ed9517`）：没有发现行为回归。三种服务器配置下 2702 条 HTTP 请求（注册、SSRF 防护、按客户端和按 IP 锁定、token、刷新轮换、撤销、接入 API、MCP 会话）、217 条 MCP 调用、694 次 CLI 运行、dsh 插件 368 种配置组合，新旧结果一致，差异都是下方「行为变化」里记的。`main` 的 457 个测试在合并后全部按原名通过。指出两处小问题，已修：`serve` / `proxy` 启动后台进程用回真实文件路径；合并时丢掉的 `main` 对 AGENTS.md 的三处文字修改补回。
- 自审（同一上下文，对整个分支相对 `main` 的差异）：9 条发现，1 条需要修（core README 的示例引用了已不导出的函数），其余是小问题，全部已修（批 23）。
- 第五轮（批 20–24，合并之后的提交）：声称原样搬移的部分没有回归。10 种场景下每个 MCP 工具的输出、回执、活动日志新旧一致，差异只有已记录的工具顺序和更少的嵌入请求；各种 `HOME` / `CODEX_HOME` / `DSH_HOME` 组合下 `connect` 和会话查找的路径一致。指出四处低严重度的差异：两处已修（批 26：`serve` / `proxy` 在找不到 `bin.js` 时不再启动失败；配置默认值改成深拷贝），两处记进了上面的行为变化第 5、6、7 条。
- 批 15–18、25、26 还没有独立复审：18、20 是脚本做的机械改写，逐行比对过；21、22 是把字面量换成同值的函数和把分派改成穷尽，全量测试通过。批 15–17：15、16 是小的机械改动；17 是按第三轮意见做的修正，每条架构规则都用故意违规验证过会失败，`recall` 有回归测试。

## PR #1（L5 上下文包，草稿）落到新结构上

PR #1 基于更早的 `017d618`，和现在的 `main` 就有 3 个文件冲突（`bin.ts`、`semantic.ts`、`server/src/index.ts`），和本分支再多 2 个。它的改动在新结构里的落点：

| PR 里改的 | 现在该改的 |
| --- | --- |
| `cli/bin.ts`：`context` 命令加 `--pack` `--task` | `cli/commands/read.ts` 的 `contextCmd`；`pack`、`task` 两个选项加进 `cli/command.ts` 的 `FLAGS`；帮助文字仍在 `bin.ts` 的 `HELP` |
| `cli/bin.ts`：会话开始钩子按配置选 `compilePack` | `cli/commands/ingest.ts` 的 `hookCmd` |
| `server/src/index.ts`：`get_context` 加参数 | `server/tools/read.ts` 的 `get_context`；说明文字在 `mcp.ts` 的 `SERVER_INSTRUCTIONS` |
| `core/vault.ts`：`VaultConfig.contextPacks` | `core/config.ts` 的 `VaultConfig` |
| `core/index.ts`：`export * from './context-pack.js'` | 在 `index.ts` 里按名字加一行，只列 CLI 和 server 用到的（`compilePack`、`compileTaskPack`） |
| `core/context-pack.ts`、`delivery.ts`、`semantic.ts` | 位置不变 |

落地时值得顺手收的两点：「用上下文包还是旧的会话上下文」这个判断在 PR 里写了三遍（`context` 命令、钩子、MCP），应该是 core 里的一个函数；它给 `hybridRecall` 加的 `accepts` 过滤，和本分支 `recall()` 里「先留下能交付的候选」是同一个需要，可以共用 `refusal()`。

## 行为变化

其余都是原样搬移（独立复审用新旧两个构建跑了 236 次命令对比，只差新增的 `zhiwo me | now` 帮助行；MCP `recall` 的输出和回执在 4 种客户端策略、13 种查询下逐字节相同）。有意改变的只有：

1. **CLI `recall` 和只读 `search` 现在也带实体别名**。之前只有 MCP `recall` 会把「用了同一实体另一个名字的记录」加进结果。候选上限因此从 N 条变成最多 2N 条（N 条检索结果 + N 条别名记录），篇幅预算不变。别名记录同样经过客户端策略和 `deliver()`，复审用 `vault` / `derive` 可见级别、被扣下的、假设状态的记录和受限客户端验证过没有多给。
2. **只有空白的查询直接返回空**，不再写回执，也不再拿空字符串去请求嵌入接口。带 `as_of` 的路径没变。
3. **`recall` 不再让交付不了的记录占名额**（批 10、17）。没有记录被拒时，检索和结果与原来完全一样；有记录被拒时，原来会少给甚至不给，现在往后多找来补足到 `limit`（这时多做一次检索，开了向量时多一次嵌入请求）。被拒的记录照旧记在结果和回执的 `dropped` 里。
4. **MCP `tools/list` 里工具的先后顺序变了**（批 20）。工具按读、写、技能分组登记后，`get_entity` 排到了 `remember` 前面，`checkpoint` 排到了 `find_skills` 前面。工具本身、名字和参数都没变。
5. **`zhiwo trust` 列表里 `dsh` 和 `antigravity` 两行的先后换了**（批 21）。内置可信客户端的名单改为从统一的工具名单生成，成员不变，顺序跟着工具名单走。
6. **不认识的工具名会明确报错**（批 22、23）。往采集队列里手写一个不认识的客户端，原来会被当成 Claude Code 解析并入库，现在报 `unknown client <名字>`，重试三次后移到 `queue/failed/`。`findTranscripts` 对不认识的名字原来按 Codex 的目录去找，现在报错。命令行走不到这里（钩子和 `backfill --from` 都先校验名字）。
7. **`config.json` 里 `clients` 不是对象时按「没有配置任何客户端」读**（批 23）。原来 `"clients": null` 会让每条命令都崩溃。

## 任务池

空了。能不靠产品决定完成的治理项都已完成；剩下的在「等你定」。

`catch` 审查已做完（全部约 100 处）：都是有意的容错（可选文件不存在、工具正在写的半行 JSON、钩子不能打断宿主），只有一处值得你定，见 D6。

评估后决定不做的：

- 把 `cli/ops.ts`、`cli/remote.ts` 并进命令组：里面的函数被多个命令组共用（`captureCommand` 被 `status` 和 `capture` 用，`spawnWorker` 被钩子和 `serve` 用，`syncExports` 被 `process` 和 `export` 用），`status` 还靠 `out` 参数改写采集状态的缩进。并进去就要另建共享模块，层数不变。现在的分工是：`commands/*.ts` 管参数和分发，`ops.ts` / `remote.ts` 是较长的命令体。

- 给测试抽一个「建临时资料库」的公共函数：17 个测试文件各有两行相同的 `beforeEach` / `afterEach`，但各自还要设 `HOME`、开不同的库、留着 `root` 和 `vault` 两个变量给上百处引用用。抽出来省不了什么，反而每个文件都要改写变量的用法。
- `http.ts` 和 `proxy.ts` 各有一个 `readBody`：上限、返回类型、错误类型都不同，合并后要加三个参数，比两份 8 行代码更难读。
- `project.ts` 和 `lib/skillMd.ts` 各有一个 `slugify`：一个给项目名（保留 `.` `_`），一个给技能名，语义不同。
- `extract.ts` 和 `doctor.ts` 各有一个 `fingerprint`：一个是哈希，一个是去标点比较，只是重名。

## 等你定

下面五件事都会改变已有的行为或数据的落点（环境变量名、来源 id、项目空间、出错时是否继续运行），或者删掉特意移植来的模块。按治理目标的约定，这类事项只记录、不自行执行。

| # | 事项 | 我的建议 |
| --- | --- | --- |
| D1 | `lib/serving.ts`（篇幅规划器，约 400 行加两个测试文件）在 Zhiwo 里没有任何调用方；批 18 之后也不再对外导出，只有它自己的测试在用。删掉，还是留给将来「按窗口交付长原文」用？ | 没有近期计划就删；要用时从前身项目再移植 |
| D2 | 几个调节用的环境变量沿用前身项目的名字，没有 `ZHIWO_` 前缀（`EXTRACTION_GUARD_MIN_JACCARD`、`EXTRACTION_GUARD_MIN_JACCARD_CJK`，以及 D1 里的四个）。改名会让已设置旧名的人失效 | 现在还没发布，直接改成 `ZHIWO_` 前缀 |
| D3 | 接入 API 对 `project` 的归一化（`http.ts`）和 `slugify()` 规则略有不同（对开头的 `_` 和结尾的 `.` `_` 处理不一样）。统一到 `slugify()` 会让极少数项目名落到另一个空间 | 统一，趁还没有外部调用方 |
| D6 | `.zhiwo/config.json` 写坏了（不是合法 JSON）时，程序静默退回默认设置：你给某个客户端设的限制（只许看某些空间、不许读）会全部失效，直到你运行 `zhiwo doctor` 才看得到提示。改成「文件存在但读不了就报错停下」更安全，代价是配置写坏时所有命令都不能用，钩子会静默不注入上下文 | 改成报错。这是安全相关的行为变化，所以先问你 |
| D7 | 接入 API 不去掉对话 id 两头的空白（checkpoint 和代理会去），只有空白的 id 也会被接受成 `---`。统一成先去空白会让极少数带空白 id 的调用方落到新的来源 | 统一，趁还没有外部调用方 |
