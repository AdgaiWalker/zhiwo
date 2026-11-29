export const ME_TEMPLATE = `# 我

<!-- 这是你写给所有 AI 的自我介绍，AI 会在每次会话开始时读到它。Zhiwo 不会自动改写这个文件。HTML 注释不会发给 AI。 -->

<!-- private -->
这一段在 private 标记之间，只留在本地，不会发给任何 AI。可以删掉这段示例。
<!-- /private -->

## 基本
- 称呼：
- 所在地 / 时区：
- 常用语言：

## 我在做什么
-

## 希望 AI 怎么和我协作
- 回答风格：
- 不要做的事：
`;

export const NOW_TEMPLATE = `# 当下

<!-- 最近在忙什么、正在推进的事、近期决定。AI 会在会话开始时读到它。 -->

## 稳定背景
-

## 进行中
-

## 最近变化
-
`;

export const GLOSSARY_TEMPLATE = `# 个人词汇表

<!-- 你的缩写、内部代号、常提的人或项目简称。AI 会在需要理解你的用词时读到它；HTML 注释和 private 块不会发给 AI。 -->

-
`;

export const VAULT_README = `# Zhiwo vault

这是你的 Zhiwo 资料库，全部是普通 Markdown 文件，可以用任何编辑器或 Obsidian 打开。

- \`me.md\`：你写给 AI 的自我介绍（只有你会改）
- \`now.md\`：当下在忙什么（分稳定背景 / 进行中 / 最近变化，只有你会改）
- \`glossary.md\`：你的缩写、代号和常用术语（只有你会改）
- \`spaces/personal\`：个人
- \`spaces/work\`：职业身份和工作方式（不绑定具体仓库）
- \`spaces/projects/<仓库>\`：工程项目的决定、约定和事实
- \`sources/\`：对话原文（已脱敏，默认不给 AI 也不进 git）
- \`skills/\`：技能库（\`.proposed/\` 里是 AI 提议、等你批准的）
- \`entities/\`：人物、项目、工具等实体定义
- \`.zhiwo/\`：索引、状态与配置。其中 \`index.sqlite\`、\`vectors.sqlite\`、\`ops.sqlite\` 是可删重建的缓存；\`config.json\`、\`.env\`、\`history.sqlite\`、\`activity.jsonl\`、\`receipts.jsonl\`、\`auth.sqlite\` 不可重建，请勿删除
`;
