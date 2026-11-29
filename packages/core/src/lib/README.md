# lib — Rememly 移植与无 SDK 模型客户端

这一目录最初来自前身项目 Rememly，连同单元测试一并迁入，保证纯函数与无存储语义不变并在调用点适配；`embedClient.ts` 按同样的无 SDK `fetch` 模式为 Zhiwo 补齐向量接口客户端。

| 文件 | 来源 | 改动 |
| --- | --- | --- |
| `querySanitizer.ts` | Rememly `backend/services/querySanitizer.ts` | 无 |
| `contradictionGuards.ts` | Rememly `backend/services/contradictionGuards.ts` | 一处注释；环境变量统一为 `ZHIWO_GUARD_MIN_JACCARD*` |
| `skillMd.ts` | Rememly `backend/services/skillMdService.ts` | 重命名，用于技能与记录写入的指令注入检查 |
| `repoKey.ts` | Rememly `backend/services/repoKey.ts` | 无 |
| `llmClient.ts` | Rememly `backend/services/llmClient.ts` | 基于原生 `fetch` 重写，支持 Anthropic / Gemini / OpenAI 兼容及本机地址、`isLocalEndpoint` / `isLlmLocal` 与 `ZHIWO_LLM_*` 配置 |
| `embedClient.ts` | Zhiwo 新增（同 `llmClient` 模式） | 基于原生 `fetch` 的 OpenAI 兼容 `/embeddings` 客户端、环回地址检测（`local`）与 `ZHIWO_EMBED_*` 配置 |

原移植测试已由 jest 转为 vitest，断言逻辑保持不变。
