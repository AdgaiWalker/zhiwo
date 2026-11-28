# 抽取样例集

一小组对话和期望结果，用来在改提示词或换模型时看抽取有没有变差。需要配置好 LLM（`zhiwo status`），不在 CI 里跑。

```bash
npm run build
ZHIWO_HOME=~/zhiwo npm run eval          # 读取该资料库 .zhiwo/.env 里的模型配置；不会写入该资料库
```

每个样例在一个临时资料库里运行。`expect` 里的每一项要求抽取结果中有一条记录同时满足它的条件；`forbid` 里的字符串不能出现在任何**会给 AI 的**（已生效的）记录里。

| 字段 | 含义 |
| --- | --- |
| `existing` | 运行前先写入的记录 |
| `expect[].any` | 记录正文包含其中任意一个字符串（不区分大小写） |
| `expect[].facet` / `basis` / `status` / `space` / `eventDate` | 可选，要求相等；可以写数组表示任选其一 |
| `expect[].action` | `created` / `reinforced` / `superseded` / `conflict` / `held` |
| `maxRecords` | 最多抽出多少条（防止把闲聊也记下来） |
| `forbid` | 不能出现在已生效记录里的字符串 |

模型输出每次不完全一样，所以条件写的是「必须有什么、不能有什么」，不是逐字比对；偶尔一两条不过属于正常，关注的是整体通过率的变化。
