# lib — modules ported from Rememly

These files came from Rememly (Zhiwo's predecessor) together with their tests.
They are pure and storage-free; keep their behaviour and tests intact and adapt
at the call site.

| File | Origin (`backend/services/`) | Change |
| --- | --- | --- |
| `querySanitizer.ts` | `querySanitizer.ts` | none |
| `contradictionGuards.ts` | `contradictionGuards.ts` | one comment |
| `serving.ts` | `servingService.ts` | renamed |
| `skillMd.ts` | `skillMdService.ts` | renamed |
| `repoKey.ts` | `repoKey.ts` | none |
| `llmClient.ts` | `llmClient.ts` | rewritten on `fetch`; adds Anthropic and local OpenAI-compatible servers; `ZHIWO_LLM_*` config |

Tests were converted from jest to vitest with no change to their assertions.
