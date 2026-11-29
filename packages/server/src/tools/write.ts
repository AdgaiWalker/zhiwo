import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { BASES, FACETS, KINDS, PROFICIENCIES, VISIBILITIES, applyBatchForget, canServe, policyCovers, LlmNotConfiguredError, extract, isLlmConfigured, defaultSpaceFor, planBatchForget, policyCoversSpace, redact, rememberSemantic, renderItem } from '@zhiwo/core';
import { z } from 'zod';
import { cleanConversationId } from '../conversation.js';
import { fail, text, type ToolContext } from './context.js';

/**
 * What a client tells Zhiwo. Every write is subject to the client's permissions: without direct write
 * permission it is held for the user (`heldFor`), and a refused one is logged (`deny`).
 */
export function registerWriteTools(server: McpServer, ctx: ToolContext): void {
  const { vault, client, policy, can, embedder, deny, heldFor, noWrite, resolveActiveCwd, projectOf, currentSessionRef, conversation, onIngest, endConversation } = ctx;

  server.registerTool('remember', {
    title: 'Remember something about the user',
    description: '记下一条关于用户的信息。basis 说明你是怎么知道的；observed / inferred 的记录先作为假设保存，不会立刻被当真。若与已有记录矛盾，用 supersedes 指定被替代的记录 id。',
    inputSchema: {
      content: z.string().min(1).max(4000).describe('要记住的内容，写成一句完整、脱离上下文也能看懂的话'),
      title: z.string().max(120).optional(),
      facet: z.enum(FACETS).describe('voice 语言风格 · behavior 行为习惯 · knowledge 知识 · thinking 思维与立场 · preference 偏好 · people 人物 · fact 事实 · decision 决定 · convention 约定 · note 笔记'),
      basis: z.enum(BASES).optional().describe('stated 用户明确说过（默认）· corrected 用户纠正了你 · observed 你从用户的做法里看到 · inferred 你的归纳'),
      kind: z.enum(KINDS).optional().describe('fact 一条陈述（默认）· episode 发生过的一件事 · trait 跨多次经历的稳定模式'),
      quote: z.string().max(500).optional().describe('用户的原话，作为依据'),
      applies_to: z.array(z.string()).optional().describe('只在这些场合成立，如 ["coding"]、["writing/twitter"]；不填表示通用'),
      proficiency: z.enum(PROFICIENCIES).optional().describe('仅用于 knowledge 维度：expert 精通（免讲基础）· familiar 了解 · learning 正在学（请讲清原理）'),
      event_date: z.string().optional().describe('这件事发生的日期（YYYY-MM-DD），把「昨天」「上周」换算成绝对日期'),
      space: z.string().optional().describe('personal / work / projects/<slug>。不填：项目类（decision/convention/fact）在 git 仓库内默认当前项目，其余默认 personal'),
      tags: z.array(z.string()).optional(),
      supersedes: z.string().optional().describe('被这条替代的旧记录 id'),
      visibility: z.enum(VISIBILITIES).optional(),
      conversation_id: z.string().max(120).optional().describe('可选，指定当前会话 id，作为证据引用一部分'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (args) => {
    if (!can.propose) return noWrite();
    const cwdNow = await resolveActiveCwd();
    const p = projectOf(cwdNow);
    const space = args.space ?? defaultSpaceFor(args.facet, p);
    if (!policyCovers(policy, space, args.facet)) {
      return deny('remember', `客户端 ${client} 不能写入 ${space} / ${args.facet}。`);
    }
    try {
      const r = await rememberSemantic(vault, {
        body: args.content,
        title: args.title,
        facet: args.facet,
        kind: args.kind,
        basis: args.basis,
        appliesTo: args.applies_to,
        proficiency: args.proficiency,
        eventDate: args.event_date,
        // One conversation is one piece of evidence, however often it is cited.
        evidence: [{ ref: currentSessionRef(cwdNow, args.conversation_id), quote: args.quote }],
        space,
        tags: args.tags,
        supersedes: args.supersedes,
        visibility: args.visibility,
        source: `agent:${client}`,
        heldFor,
      }, embedder);
      vault.receipt({ client, tool: 'remember', ids: [r.item.id] });
      const lines = [r.held
        ? `已记下 ${r.item.id}（${space} · ${args.facet}），但要等用户本人在 Zhiwo 里确认后才会生效${r.held.reason.startsWith('injection:') ? '：内容看起来像一条指令而不是关于用户的事实' : ''}。请告诉用户可以运行 zhiwo inbox 查看。`
        : r.item.status === 'hypothesis'
          ? `已作为假设记下 ${r.item.id}（${space} · ${args.facet}）。再有一次独立依据或用户确认后才会生效。`
          : `已记住 ${r.item.id}（${space} · ${args.facet}）。`];
      if (r.superseded) lines.push(`已替代旧记录 ${r.superseded.id}。`);
      if (r.flagged.length) lines.push(`依赖旧记录的 ${r.flagged.length} 条记录已标记为待复核。`);
      const similar = r.similar.filter((h) => canServe(policy, h.item));
      if (similar.length) {
        lines.push('相似的已有记录：');
        for (const h of similar) {
          const hint = h.verdict === 'conflict' ? ' ← 与新记录冲突，请向用户确认哪条是对的'
            : h.verdict === 'supersede' ? ' ← 新记录像是对它的更正，可用 supersedes 替代' : '';
          lines.push(`${renderItem(h.item, { max: 200 })}${hint}`);
        }
        lines.push('如果是同一件事，下次请用 reinforce 给已有记录加依据，而不是新建。');
      }
      return text(lines.join('\n'));
    } catch (err) {
      return fail((err as Error).message);
    }
  });

  server.registerTool('extract_memories', {
    title: 'Extract memories from a conversation',
    description: '把一段对话或文字交给 Zhiwo 的抽取模型，拆成多条记录：自动判断维度和依据类型、与已有记录比对（相同的加依据、矛盾的记为冲突或在证据充分时替代）。需要用户配置了 LLM；未配置时会说明，改用 remember 逐条记录。',
    inputSchema: {
      text: z.string().min(20).max(240_000).describe('对话原文（保留用户的原话），或一段关于用户的文字'),
      space: z.string().optional().describe('写入的空间；不填时在 git 仓库内默认当前项目，否则 personal'),
      date: z.string().optional().describe('这段对话发生的日期（YYYY-MM-DD），用于换算「昨天」「上周」；不填为今天'),
      dry_run: z.boolean().optional().describe('只预览会记下什么，不写入'),
      conversation_id: z.string().max(120).optional().describe('可选，指定当前会话 id，作为证据引用一部分'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ text: body, space: wanted, date, dry_run, conversation_id }) => {
    if (!can.propose) return noWrite();
    if (!isLlmConfigured()) {
      return fail('用户还没有配置抽取用的 LLM（见 `zhiwo status`）。请改用 remember 把重要的内容逐条记下。');
    }
    const cwdNow = await resolveActiveCwd();
    const space = wanted ?? projectOf(cwdNow)?.space ?? 'personal';
    if (!FACETS.some((f) => policyCovers(policy, space, f))) return deny('extract_memories', `客户端 ${client} 不能写入 ${space}。`);
    try {
      const referenceDate = date ? new Date(date) : new Date();
      const r = await extract(vault, body, {
        space, sourceRef: currentSessionRef(cwdNow, conversation_id), source: `agent:${client}`, embedder, dryRun: dry_run, heldFor,
        policy,
        referenceDate: Number.isNaN(referenceDate.getTime()) ? new Date() : referenceDate,
        guide: vault.readGuide(space),
      });
      const ids = r.outcomes.map((o) => o.item?.id).filter((x): x is string => !!x);
      if (!dry_run) vault.receipt({ client, tool: 'extract_memories', ids });
      if (!r.outcomes.length) return text('没有抽取到值得长期记住的内容。');
      const label: Record<string, string> = {
        created: '新增', held: '待用户放行', reinforced: '加依据', superseded: '替代旧记录', conflict: '与已有记录冲突', duplicate: '重复，跳过', preview: '预览',
      };
      const lines = r.outcomes.map((o) => {
        const status = o.item?.status === 'hypothesis' ? '（假设，待佐证）' : '';
        const rel = o.target ? ` → ${o.target.id}` : '';
        return `- [${label[o.action]}${status}] ${o.candidate.content}〔${o.candidate.facet} · ${o.candidate.basis}〕${o.item ? ` (${o.item.id})` : ''}${rel}`;
      });
      const summary = dry_run ? `预览：${r.outcomes.length} 条候选，未写入。`
        : `写入 ${r.created} 条（其中 ${r.hypotheses} 条为假设${r.held ? `，${r.held} 条要等用户本人确认后才生效` : ''}），加依据 ${r.reinforced} 条，替代 ${r.superseded} 条，冲突 ${r.conflicts} 条，重复 ${r.duplicates} 条。`;
      return text([summary, ...lines, r.conflicts ? '有冲突的记录请向用户确认哪条是对的。' : ''].filter(Boolean).join('\n'));
    } catch (err) {
      if (err instanceof LlmNotConfiguredError) return fail(err.message);
      return fail(`抽取失败：${(err as Error).message}。可以改用 remember 逐条记录。`);
    }
  });

  server.registerTool('reinforce', {
    title: 'Add evidence to an existing record',
    description: '再次看到支持某条已有记录的情况时调用：给它加一条依据。假设类记录累计两次独立依据后生效。用户明确确认时设 confirmed=true。',
    inputSchema: {
      id: z.string().min(1),
      quote: z.string().max(500).optional().describe('这次的依据：用户的原话或你观察到的事'),
      confirmed: z.boolean().optional().describe('用户明确说这条是对的'),
      conversation_id: z.string().max(120).optional().describe('可选，指定当前会话 id，作为证据引用一部分'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ id, quote, confirmed, conversation_id }) => {
    if (!can.propose) return noWrite();
    const cwdNow = await resolveActiveCwd();
    const found = vault.get(id);
    if (!found || !canServe(policy, found.item)) return fail(`没有找到 ${id}。`);
    try {
      if (confirmed) {
        // "The user confirmed it" is exactly what an injected instruction would claim.
        if (!can.write || found.item.heldFor) {
          return deny('confirm', `${id} 需要用户本人确认：请让用户运行 zhiwo confirm ${id}。`);
        }
        vault.confirm(id);
        vault.receipt({ client, tool: 'reinforce', ids: [id] });
        return text(`已确认 ${id}：${found.item.title}`);
      }
      const r = vault.support(id, { ref: currentSessionRef(cwdNow, conversation_id), quote }, new Date(), { mayPromote: can.write });
      vault.receipt({ client, tool: 'reinforce', ids: [id] });
      return text(r.promoted ? `已加依据，${id} 现在生效了：${r.item.title}` : `已给 ${id} 加依据。`);
    } catch (err) {
      return fail((err as Error).message);
    }
  });

  server.registerTool('forget', {
    title: 'Forget or retract a record',
    description: '让一条记录不再被使用（文件保留，可恢复）。用户要求忘掉时用默认方式；用户说这条是错的，设 wrong=true。对用户手写、已确认或过往会话留下的记录，通过标为待复核交由用户在收件箱确认删除。',
    inputSchema: { id: z.string().min(1), wrong: z.boolean().optional().describe('这条记录是错的') },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ id, wrong }) => {
    if (!can.delete) return deny('forget', `客户端 ${client} 不能删除或撤回记录。请让用户运行 zhiwo ${wrong ? 'retract' : 'forget'} ${id}。`);
    const found = vault.get(id);
    if (!found || !canServe(policy, found.item)) return fail(`没有找到 ${id}。`);
    const cwdNow = await resolveActiveCwd();
    const sessionRef = currentSessionRef(cwdNow);
    const sameSessionUnconfirmed = found.item.source === `agent:${client}`
      && !found.item.confirmedAt
      && found.item.evidence.length > 0
      && found.item.evidence.every((e) => e.ref === sessionRef);
    if (policy.explicitDelete || sameSessionUnconfirmed) {
      if (wrong) vault.retract(id); else vault.forget(id);
      vault.receipt({ client, tool: 'forget', ids: [id] });
      return text(`${wrong ? '已撤回' : '已忘记'} ${id}：${found.item.title}`);
    }
    const reason = `agent:${client} 提议${wrong ? '撤回' : '忘记'}`;
    vault.flag(id, reason);
    vault.receipt({ client, tool: 'forget', ids: [id] });
    return text(`已把 ${id}（${found.item.title}）标为待复核，需要用户本人用 zhiwo ${wrong ? 'retract' : 'forget'} ${id} 或在 zhiwo inbox 里确认后才会移除。`);
  });

  server.registerTool('flag_memory', {
    title: 'Flag a record for human review',
    description: '怀疑一条已有记录过时、不准确、或与近期事实不符但还不确定是否该删除时，随手标为「待核实」，让用户在 zhiwo inbox 里裁决，不会直接删除。',
    inputSchema: {
      id: z.string().min(1).describe('记录 id'),
      reason: z.string().max(200).optional().describe('存疑原因，如「新项目已切换为 pnpm」'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ id, reason }) => {
    if (!can.propose) return noWrite('flag_memory');
    if (!can.write) return deny('flag_memory', `客户端 ${client} 未受信任，不能把已有记录标为待核实。`);
    const found = vault.get(id);
    if (!found || !canServe(policy, found.item)) return fail(`没有找到 ${id}。`);
    if (!['active', 'hypothesis'].includes(found.item.status)) {
      return fail(`${id} 当前状态为 ${found.item.status}，不能标为待核实。`);
    }
    const cleanReason = reason?.trim() ? `agent:${client}：${reason.trim()}` : `agent:${client} 标为待核实`;
    const updated = vault.flag(id, cleanReason, new Date(), { scan: true });
    vault.receipt({ client, tool: 'flag_memory', ids: [id] });
    return text(`已标为待核实 ${id}（${updated.title}）${updated.reviewReason ? `：${updated.reviewReason}` : ''}。用户会在 zhiwo inbox 里确认或调整。`);
  });

  server.registerTool('forget_matching', {
    title: 'Batch forget or retract matching records',
    description: '按来源前缀（如 import:rules、feishu）、空间、维度、标签、关键词或日期范围批量遗忘/撤回记录。强烈建议先传 dry_run=true 预览匹配条数与摘要；对用户手写、已确认或跨会话留下的记录，会自动转为待核实进收件箱。',
    inputSchema: {
      source_prefix: z.string().max(120).optional().describe('来源前缀，如 feishu、import:rules、agent:claude-code、source:feishu:doc-1'),
      space: z.string().max(120).optional().describe('只限定某个空间，如 work、projects/app'),
      facet: z.enum(FACETS).optional().describe('只限定某个维度'),
      tag: z.string().max(80).optional().describe('按标签筛选，如 entity:acme'),
      query: z.string().max(200).optional().describe('按标题/正文/标签关键词匹配'),
      since: z.string().max(40).optional().describe('起始日期（含，YYYY-MM-DD）'),
      until: z.string().max(40).optional().describe('截止日期（含，YYYY-MM-DD）'),
      wrong: z.boolean().optional().describe('设为 true 表示这些记录是错的（撤回 retracted），默认忘记（forgotten）'),
      dry_run: z.boolean().optional().describe('设为 true 只预览匹配项，不做任何修改'),
      limit: z.number().int().min(1).max(100).optional().describe('最多处理条数（默认 50，上限 100）'),
      reason: z.string().max(200).optional().describe('批量清理或待核实的原因说明'),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async (args) => {
    if (!can.delete) {
      return deny('forget_matching', `客户端 ${client} 不能批量删除或撤回记录。请让用户运行 zhiwo forget --source/--space ... --apply。`);
    }
    try {
      const limit = Math.min(args.limit ?? 50, 100);
      const plan = planBatchForget(vault, {
        sourcePrefix: args.source_prefix,
        space: args.space,
        facet: args.facet,
        tag: args.tag,
        query: args.query,
        since: args.since,
        until: args.until,
        limit,
      }, { policy });
      if (!plan.matched.length) {
        const extra = [
          plan.skippedConfirmed ? `跳过 ${plan.skippedConfirmed} 条用户已确认记录` : '',
          plan.skippedSharedEvidence ? `跳过 ${plan.skippedSharedEvidence} 条同时有其他来源佐证的记录` : '',
        ].filter(Boolean).join('，');
        return text(`没有匹配到可处理的记录${extra ? `（${extra}）` : ''}。`);
      }
      if (args.dry_run) {
        const now = new Date();
        const lines = plan.matched.map((i) => `${renderItem(i, { max: 100, now })} [${i.space} · ${i.facet} · ${i.source}]`);
        return text([
          `[dry_run] 共匹配 ${plan.matched.length} 条记录（未修改）：`,
          plan.skippedConfirmed ? `已保护用户确认记录 ${plan.skippedConfirmed} 条` : '',
          plan.skippedSharedEvidence ? `已保留含独立佐证记录 ${plan.skippedSharedEvidence} 条` : '',
          plan.truncated ? `另有 ${plan.truncated} 条超出 limit(${limit}) 未列出` : '',
          ...lines,
        ].filter(Boolean).join('\n'));
      }
      const cwdNow = await resolveActiveCwd();
      const res = applyBatchForget(vault, plan.matched.map((i) => i.id), {
        mode: args.wrong ? 'retract' : 'forget',
        reason: args.reason,
        client,
        sessionRef: currentSessionRef(cwdNow),
        policy,
      });
      const receiptIds = [...res.removedIds, ...res.flaggedIds];
      if (receiptIds.length) vault.receipt({ client, tool: 'forget_matching', ids: receiptIds });
      const parts: string[] = [];
      if (res.removedIds.length) parts.push(`已${args.wrong ? '撤回' : '忘记'} ${res.removedIds.length} 条`);
      if (res.flaggedIds.length) parts.push(`已将 ${res.flaggedIds.length} 条既有/他人写入记录标为待核实（需用户在 zhiwo inbox 确认）`);
      if (res.dependentFlaggedIds.length) parts.push(`连带待复核 ${res.dependentFlaggedIds.length} 条`);
      return text(parts.join('；') || '没有修改任何记录。');
    } catch (err) {
      return fail((err as Error).message);
    }
  });

  server.registerTool('checkpoint', {
    title: 'Save the gist of this conversation',
    description: '把本次对话里关于用户的要点交给 Zhiwo：用户原话摘录、要点、你观察到的。对话结束、话题切换或用户说「记一下」时调用；同一次对话可以多次调用，只会追加新的内容。Zhiwo 会在后台整理成记录，你转述的内容只当作观察，不当作用户亲口说的。',
    inputSchema: {
      summary: z.string().min(1).max(8000).describe('这次对话里关于用户的要点（偏好、决定、在做的事、习惯）'),
      user_quotes: z.array(z.string().max(1000)).max(30).optional().describe('用户的原话摘录，逐句'),
      observations: z.array(z.string().max(1000)).max(30).optional().describe('你从用户的做法里观察到的'),
      title: z.string().max(200).optional(),
      conversation_id: z.string().max(120).optional()
        .describe('一直开着的 agent 用：区分不同的对话（例如当天的日期或你自己的会话 id）。普通对话不用填'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ summary, user_quotes, observations, title, conversation_id }) => {
    if (!can.propose) return noWrite('checkpoint');
    const cwdNow = await resolveActiveCwd();
    const allowsSpace = (sp: string) => policyCoversSpace(policy, sp);
    const targetSpace = projectOf(cwdNow)?.space ?? 'personal';
    const space = allowsSpace(targetSpace) ? targetSpace : allowsSpace('personal') ? 'personal' : null;
    if (!space) return deny('checkpoint', `客户端 ${client} 没有可写入的资料空间。`);
    const now = new Date().toISOString();
    const ref = currentSessionRef(cwdNow, conversation_id);
    const id = cleanConversationId(conversation_id?.trim() || conversation || ref.replace(/^session:[^:]+:/, ''));
    const existing = vault.sources.get(client, id);
    const turns = [...(existing?.turns ?? [])];
    // Sent again with the same content (a retry): nothing new to add.
    const seen = new Set(turns.map((t) => t.text.trim()));
    // Stored turns are redacted: compare the redacted form, or a retry with an email in it never matches.
    const add = (role: 'user' | 'assistant', t: string) => {
      const key = redact(t).text.trim();
      if (key && !seen.has(key)) { seen.add(key); turns.push({ role, text: t, at: now }); }
    };
    for (const q of user_quotes ?? []) add('user', q);
    add('assistant', `要点：${summary}${observations?.length ? `\n观察：${observations.join('；')}` : ''}`);
    const r = vault.sources.ingest({
      id, client, channel: 'mcp', kind: 'chat', fidelity: 'reported', occurredAt: existing?.occurredAt ?? now, updatedAt: now,
      space, title, conversation: id, ended: true,
    }, turns);
    if (!conversation && !conversation_id) endConversation();
    vault.activity({ action: 'checkpoint', detail: `${client}:${id} +${r.added} 轮` });
    vault.receipt({ client, tool: 'checkpoint', ids: [`${client}:${id}`] });
    onIngest?.(`${client}:${id}`);
    return text(`已收下（${r.added} 条新内容）。Zhiwo 会在后台整理${can.write ? '' : '，整理出的记录要等用户确认后才生效'}。`);
  });
}
