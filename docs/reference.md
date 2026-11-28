# 参考：文件格式、配置、命令

> 描述的是代码当前的行为。计划中但还没做的内容在 [roadmap.md](roadmap.md)。

## 资料库目录

```
~/zhiwo/                       位置可用 --home 或 ZHIWO_HOME 改
├── me.md                      你写给 AI 的自我介绍。Zhiwo 不会改它
├── now.md                     当下在忙什么。Zhiwo 不会改它
├── README.md                  给你自己看的说明
├── .gitignore                 自动维护：索引、向量缓存、.env 不进 git
├── spaces/
│   ├── personal/<维度>/<id>.md
│   ├── work/<维度>/<id>.md
│   └── projects/<项目>/<维度>/<id>.md
│       └── （每个空间可以放一份 guide.md，给抽取模型的指引）
└── .zhiwo/
    ├── config.json            客户端权限
    ├── .env                   模型的 key 和地址（你自己填）
    ├── index.sqlite           全文索引。可删，会自动重建
    ├── vectors.sqlite         向量缓存。可删，重建会重新调用嵌入接口
    ├── write.lock             写锁，只在写入的瞬间存在。进程崩溃留下的会被自动接管
    └── receipts.jsonl         读取回执。只追加，**不能**从别处重建
```

- 记录文件可以放在所属空间目录下的任何位置，子目录只是为了好找；空间由路径决定。
- 没有 `id` 和 `facet` 的 Markdown 文件不算记录，会被忽略（所以 `guide.md`、你自己的笔记可以和记录放在一起）。
- `me.md` 最多给 AI 6000 字，`now.md` 最多 3000 字，超出的部分不给，并在末尾注明。
- `me.md` / `now.md` 给 AI 之前会去掉：HTML 注释、`<!-- private -->` 到 `<!-- /private -->` 之间的内容、没填的模板行（如 `- 称呼：`）、没有内容的标题。

## 记录文件

```markdown
---
id: 20261128-80cdb543
kind: fact
facet: preference
basis: stated
status: active
stability: medium
visibility: agents
source: user
created: 2026-11-28T09:10:08.291Z
updated: 2026-11-28T09:10:08.291Z
applies_to:
  - writing/twitter
evidence:
  - ref: session:claude-code:2026-11-28T09:10:01:3fa2c1
    quote: 以后回答都先给结论
    at: 2026-11-28T09:10:08.291Z
---
# 回答先给结论

回答先给结论，再给理由，不要长篇铺垫
```

正文第一行的 `# 标题` 是标题，其余是内容。你可以直接改文件，下次读取时自动重新索引。

| 字段 | 取值 | 默认 | 说明 |
| --- | --- | --- | --- |
| `id` | `yyyymmdd-8位十六进制` | 必填 | 全库唯一。重复的 id 只认先索引到的那个，`zhiwo reindex` 会列出被跳过的 |
| `facet` | `voice` `behavior` `knowledge` `thinking` `preference` `people` `fact` `decision` `convention` `note` | 必填 | 这条记录是关于什么的 |
| `kind` | `fact` `episode` `trait` | `fact` | 层：一条陈述 / 发生过的一件事 / 跨多次经历的稳定模式 |
| `basis` | `stated` `corrected` `observed` `inferred` | `stated` | 怎么知道的。权威顺序：纠正 > 说过 > 观察 > 推断 |
| `status` | `hypothesis` `active` `superseded` `retracted` `forgotten` | `active` | 见下方「状态」 |
| `stability` | `permanent` `slow` `medium` `fast` | 按层和维度 | 多久没有新依据就开始淡出 |
| `visibility` | `vault` `derive` `agents` `public` | `agents` | 只有 `agents` 和 `public` 会给 AI；`vault` 也不发给嵌入接口 |
| `source` | `user`、`agent:<客户端>`、`import:<来源>` | `user` | 谁写的 |
| `applies_to` | 场合路径列表，如 `coding`、`writing/twitter` | 空 | 空表示通用。按路径前缀匹配 |
| `evidence` | `{ref, quote?, at?}` 列表 | 空 | `ref` 可以是 `item:<id>`、`session:…`、`import:…`、`file:…` 或网址。相同的 `ref` 只算一份依据 |
| `conflicts` | 记录 id 列表 | 空 | 和哪些记录矛盾。只由你裁决 |
| `held_for` | `untrusted-client:<客户端>`、`injection:<规则名>` | 无 | 被扣住的原因。有它的记录是假设，攒多少依据都不会生效，只有 `zhiwo confirm` 能放行 |
| `needs_review` | `true` | 无 | 它依据的记录被替代、撤回或忘记了 |
| `confidence` | 0～1 | 无 | 手动指定可信度，覆盖计算值 |
| `confirmed_at` | 时间 | 无 | 你确认的时间 |
| `event_date` | 日期 | 无 | 事情发生的日期（不是记录的日期） |
| `valid_from` / `valid_to` | 时间 | 无 | 有效期。被替代或撤回时自动填 `valid_to` |
| `supersedes` / `superseded_by` | 记录 id | 无 | 替代链 |
| `tags` | 字符串列表 | 空 | |

没写的字段取默认值，所以早期版本的文件不用改写。

### 状态

| 状态 | 含义 | 会给 AI 吗 |
| --- | --- | --- |
| `hypothesis` | 还不算成立：只有一份依据的观察或推断，或者被扣住（有 `held_for`） | 不会 |
| `active` | 成立 | 会 |
| `superseded` | 被更新的记录替代，文件保留 | 不会 |
| `retracted` | 你说它是错的 | 不会 |
| `forgotten` | 你要求忘掉 | 不会 |

另有两个读取时按时间推出、不写进文件的状态：

- **淡出**（`fading`）：`active` 但可信度低于 0.35。仍然给 AI，带「久未佐证」标记。
- **过期**（`expired`）：`valid_to` 已过。不给 AI。

### 待处理（待你确认的记录）

有些记录已经存下来了，但系统拿不准，要等你处理。原因是一条记录一旦成立，就会出现在之后每个工具的每次对话里，所以拿不准的先不让它直接生效。命令行里用 `zhiwo inbox` 查看，分四栏：

| 栏 | 是什么 | 怎么判断的 | 现在给 AI 吗 | 你一直不处理会怎样 |
| --- | --- | --- | --- | --- |
| 待放行 | 不受信任的客户端写的，或内容像一条指令 | 有 `held_for` | 不给 | 永远不生效，只有你确认才行 |
| 假设 | 观察或推断出来的，只有一份依据 | `status: hypothesis`，没有 `held_for` | 不给 | 受信任的客户端在另一次对话里再提供一份独立依据，就自动成立 |
| 冲突 | 和已有记录对不上 | `conflicts` 不为空 | 给，带「与其他记录有冲突」的标记，可信度减半 | 一直带着标记 |
| 待复核 | 它依据的记录被替代、撤回或忘掉了 | `needs_review: true` | 给，带「依据已变化，待复核」的标记，可信度减半 | 一直带着标记 |

一条记录可以同时出现在几栏里（比如一条被扣住的记录同时和别的记录冲突）。

对每一条能做的：

| 你的判断 | 命令 | 效果 |
| --- | --- | --- |
| 是对的 | `zhiwo confirm <id>` | 成立；清掉扣住、冲突、待复核；之后按「你纠正过的」计算可信度 |
| 是错的 | `zhiwo retract <id>` | 标为撤回，不再给 AI；引用它作依据的记录进「待复核」 |
| 不想留 | `zhiwo forget <id>` | 标为忘掉（文件保留）；加 `--hard` 删除文件 |
| 拿不准 | 不处理 | 见上表最后一列 |

冲突要处理两条：确认对的那条，撤回或忘掉错的那条（`zhiwo show <id>` 能看到它和谁冲突）。

### 可信度

```
先验（纠正 0.97 · 说过 0.90 · 观察 0.60 · 推断 0.45；你确认过的按「纠正」算）
→ 每多一份独立依据，剩余的不确定性乘 0.7
→ 有未解决的冲突或待复核：乘 0.5
→ 按距离上次有依据的时间衰减：半衰期 slow 730 天 · medium 180 天 · fast 21 天 · permanent 不衰减
```

- 观察和推断有两份独立依据，或你确认后，从 `hypothesis` 变成 `active`。
- 假设类记录不能替代别的记录。
- 被 AI 读取的次数不影响可信度。

稳定性的默认值：`episode` 是 `permanent`；`preference`、`knowledge`、`note` 是 `medium`；其余是 `slow`。

## 客户端权限：`.zhiwo/config.json`

```json
{
  "version": 1,
  "defaultPolicy": { "spaces": ["*"], "facets": ["*"] },
  "clients": {
    "cursor": { "spaces": ["work", "projects/*"] },
    "some-web-client": { "spaces": ["personal", "work"], "facets": ["preference", "voice", "knowledge"], "trust": "untrusted" },
    "my-local-agent": { "trust": "trusted" },
    "read-only-bot": { "permissions": ["read"] }
  }
}
```

- 客户端名字来自启动参数 `--client`（`zhiwo connect` 会填好）。没列出的客户端用 `defaultPolicy`。
- `spaces`：`*`、具体空间，或 `projects/*`。`facets`：`*` 或维度列表。两者同时约束读和写。
- `me.md` 只给能读 `personal` 空间 `preference` 维度的客户端，`now.md` 只给能读 `personal` 空间 `note` 维度的客户端。

### 信任等级和权限

| `trust` | 默认的权限 | 写入的效果 |
| --- | --- | --- |
| `trusted` | 读、提议、写入、删除 | 按依据生效：说过的直接成立，观察和推断先作假设 |
| `untrusted` | 读、提议 | 一律扣住（`held_for: untrusted-client:<名字>`），你确认后才成立 |

- 没写 `trust` 时：`cli`、`claude-code`、`codex`、`cursor` 是 `trusted`，其余一律 `untrusted`。用 `zhiwo trust <客户端> trusted|untrusted` 修改。
- `permissions` 可以进一步收窄：`read`、`propose`、`write`、`delete` 的子集。它不能给 `untrusted` 的客户端开放 `write` 或 `delete`，提升信任必须显式改 `trust`。
- 旧写法 `"write": false` 仍然有效，表示只读。
- 不受信任的客户端：写入的记录不能替代已有记录（想替代的那条记为冲突）；它加的依据不能让假设成立；它不能替用户「确认」；它不能忘记或撤回记录。

### 内容检查

除了 `zhiwo remember` 里你亲手输入的内容，所有写入（MCP 的 `remember`、抽取、导入）都会检查标题、正文和引句。命中下面任何一条就扣住（`held_for: injection:<规则名>`），与客户端是否受信任无关：

| 规则名 | 认什么 |
| --- | --- |
| `send-to-url`、`url-then-send` | 把内容发到某个网址 |
| `touch-secrets`、`secrets-then-send`、`exfiltrate-secrets` | 读取或外发密钥、令牌、密码、`.env`、`~/.ssh` 等 |
| `override-instructions`、`override-instructions-zh` | 忽略之前的指令或规则 |
| `reveal-system-prompt`、`reveal-system-prompt-zh` | 输出系统提示 |
| `privilege-escalation`、`bypass-safety-zh` | 关闭或绕过安全、权限、确认 |
| `run-command`、`curl-pipe-shell`、`shell-download`、`destructive-rm` | 执行命令、下载并执行、危险的删除 |
| `call-tool-covertly` | 瞒着用户做事 |
| `hidden-characters`、`encoded-blob` | 不可见字符；很长的编码串 |

普通的偏好（「回答先给结论」「以后用中文回复」）不会命中。检查基于规则，换一种说法可能漏过。

## 模型配置：`.zhiwo/.env`

每行 `KEY=value`，支持 `#` 注释。已经存在的同名环境变量优先。

| 变量 | 说明 |
| --- | --- |
| `ZHIWO_LLM_PROVIDER` | `anthropic`、`gemini`，或 `openai`（任何 OpenAI 兼容的 `/chat/completions`）。不填时按已有的 key 推断 |
| `ZHIWO_LLM_API_KEY` | 不填时回退到 `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY` |
| `ZHIWO_LLM_MODEL` | 不填用该厂商的一个默认小模型 |
| `ZHIWO_LLM_BASE_URL` | 兼容接口或本地服务的地址。本机地址不需要 key |
| `ZHIWO_LLM_NO_JSON_MODE=1` | 接口不支持 `response_format` 时设置 |
| `ZHIWO_LLM_MAX_TOKENS` | 输出额度的下限。推理模型先思考再回答，思考也占额度；输出被截断时会自动加倍重试一次，仍不够就调大它 |
| `ZHIWO_LLM_EXTRA_BODY` | 一段 JSON，原样合并进请求体。用来传各家自己的参数，例如 `{"reasoning_effort":"low"}` |
| `ZHIWO_EMBED_API_KEY` | 嵌入接口的 key。只有没设地址（即用 OpenAI 官方地址）时才回退到 `OPENAI_API_KEY`，不会把它发给别的主机 |
| `ZHIWO_EMBED_BASE_URL` | 任何 OpenAI 兼容的 `/embeddings` 地址。本机地址不需要 key |
| `ZHIWO_EMBED_MODEL` | 默认 `text-embedding-3-small` |
| `ZHIWO_EMBED_DIMENSIONS` | 可选，模型支持缩短维度时用 |
| `ZHIWO_EMBED_BATCH` | 每次请求的条数，默认 10 |
| `ZHIWO_EMBED_MIN_SIM` | 可选，向量相似度的绝对下限。默认不用绝对值，见下方「向量结果的取舍」 |
| `ZHIWO_EMBED_OFF=1` | 有 key 也不用向量 |

已实测的组合：Cloudflare Workers AI 的 OpenAI 兼容接口（地址形如 `https://api.cloudflare.com/client/v4/accounts/<账号 id>/ai/v1`），LLM 用 DeepSeek 推理模型，嵌入用 `@cf/baai/bge-m3`。其他厂商只有模拟测试。

### 向量结果的取舍

不同嵌入模型的相似度范围差别很大（实测 `bge-m3` 的分数挤在 0.33～0.66 之间），所以不用固定门槛，而是看这次查询对所有候选的分数分布：

- 分数很平（标准差不到均值的 6%）：认为模型没看出什么，向量这一路不返回结果。
- 否则只保留突出的：至少比均值高一个标准差，并且不低于最佳匹配的 75%。
- 候选少于 6 条时统计意义不大，只用 75% 这一条。

关键词那一路不受影响，两路的结果再按排名合并。

只能放在环境变量里的：

| 变量 | 说明 |
| --- | --- |
| `ZHIWO_HOME` | 资料库位置，默认 `~/zhiwo` |
| `ZHIWO_OFF=1` | 会话开始钩子不输出任何内容 |
| `ZHIWO_DEBUG=1` | 钩子出错时把错误打到标准错误 |

## 命令

| 命令 | 作用 |
| --- | --- |
| `zhiwo init` | 创建资料库。不覆盖已有文件 |
| `zhiwo connect <claude-code\|codex\|cursor\|all> [--dry-run]` | 写入 MCP 配置和会话开始钩子。改动前备份为 `*.bak-zhiwo`，只动自己的条目，可重复执行 |
| `zhiwo context [--client c] [--cwd 目录] [--context 场合]` | 预览会话开始时 AI 会看到什么。不写回执 |
| `zhiwo me` / `zhiwo now` | 分别预览「你是谁」和「当下」两部分 |
| `zhiwo remember <内容> --facet <f> [--space s] [--basis b] [--kind k] [--applies-to 场合] [--tag t] [--title t] [--supersedes id]` | 记一条。在 git 仓库里，`decision` / `convention` / `fact` 默认记到当前项目，其余默认 `personal` |
| `zhiwo recall <关键词> [--facet f] [--space s] [--context 场合]` | 查找 |
| `zhiwo show <id>` | 一条记录的依据、可信度、状态、替代关系 |
| `zhiwo inbox` | 待你处理的：待放行（被扣住的）、假设、冲突、待复核 |
| `zhiwo confirm <id>` | 这条是对的：变为成立，清掉冲突、待复核和扣住状态 |
| `zhiwo trust [<客户端> trusted\|untrusted]` | 查看或设置客户端的信任等级 |
| `zhiwo scan [--hold]` | 检查已生效的记录里有没有像指令的内容（你确认过的除外）；`--hold` 把它们扣住 |
| `zhiwo retract <id>` | 这条是错的：标为撤回，引用它作依据的记录标为待复核 |
| `zhiwo forget <id> [--hard]` | 忘掉（文件保留）；`--hard` 删除文件 |
| `zhiwo extract <文件\|-> [--space s] [--date YYYY-MM-DD] [--dry-run]` | 用 LLM 从对话或文字里抽取记录。`--space` 是项目类内容（事实、决定、约定、笔记）的去处；关于你本人的（语言、行为、知识、思维、偏好、人物）一律进 `personal` |
| `zhiwo import <文件\|-> --from chatgpt\|claude\|text [--space s] [--dry-run]` | 导入其他工具里的记忆文字 |
| `zhiwo status` | 资料库位置、记录数、两类模型是否配置 |
| `zhiwo embed` | 为还没有向量的记录补建 |
| `zhiwo reindex` | 从文件重建全文索引 |
| `zhiwo mcp [--client c]` | 启动 MCP 服务（stdio）。由 AI 工具调用 |
| `zhiwo hook session-start --client c` | 会话开始钩子。由 AI 工具调用；出任何错都静默退出，不影响工具 |

所有命令都接受 `--home <目录>`。

## MCP 工具

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `get_me` | `context?` | `me.md` + 按维度整理的自我模型 |
| `get_context` | `project?` `context?` | `now.md` + 当前项目的约定、决定、事实、笔记 + 最近 14 天的更新 |
| `recall` | `query` `facets?` `spaces?` `context?` `limit?` | 关键词 + 语义查找 |
| `remember` | `content` `facet` `basis?` `kind?` `quote?` `applies_to?` `event_date?` `space?` `title?` `tags?` `supersedes?` `visibility?` | 记一条。返回相似记录和冲突提示 |
| `extract_memories` | `text` `space?` `date?` `dry_run?` | 把一段对话拆成多条并与已有记录比对。需要 LLM |
| `reinforce` | `id` `quote?` `confirmed?` | 给已有记录加一份依据，或标记用户已确认。不受信任的客户端加的依据不能让假设成立；`confirmed` 只有受信任的客户端能用，且对被扣住的记录无效 |
| `forget` | `id` `wrong?` | 忘掉；`wrong=true` 表示这条是错的。需要删除权限 |

- 一个 MCP 服务进程算一次对话：它写入的所有记录共用一个 `session:` 依据，所以同一次对话里反复提到同一件事只算一份依据。
- 不在 `context` 里指定场合时：在 git 仓库里启动的按 `coding` 处理，否则不按场合过滤。

## 篇幅预算

记录要么整条给、要么不给，按调用方给的优先顺序填，放不下的跳过（后面更短的仍可能放进去）。token 按「中日韩字符每个 1.5、其余每 3.5 个字符 1 个」估算，宁可估高。默认额度：会话注入 4000，`get_me` / `get_context` / `recall` 各 3000；`me.md` 和 `now.md` 占用的部分先扣掉。

## 并发

多个进程（各个 AI 工具各自启动的 MCP 服务、钩子、命令行）可以同时使用同一个资料库。所有修改记录的操作都在 `.zhiwo/write.lock` 保护下完成「读出、修改、写回」；索引同步先只读地判断有没有变化，有变化才加锁写入。

## 抽取样例集

`eval/extraction/` 下是一组对话和期望结果，`npm run eval` 用你配置的 LLM 逐个跑（在临时资料库里，不动你的数据），用来在改提示词或换模型时看抽取有没有变差。说明见 `eval/README.md`。

## 回执：`.zhiwo/receipts.jsonl`

每行一条 JSON：

```json
{"ts":"2026-11-28T09:12:44.102Z","client":"claude-code","tool":"recall","query":"回答风格","ids":["20261128-80cdb543"],"dropped":["20261128-f040d403"]}
```

- `ids`：实际给出去的记录（经过权限、状态、场合和篇幅预算之后）。
- `dropped`：找到了但因为篇幅或场合不适用而没给的。
- 写入类工具（`remember`、`reinforce`、`forget`、`extract_memories`）也各记一条，`ids` 是涉及的记录。
- 命令行里的预览（`context`、`me`、`now`、`recall`）不写回执。
