import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { DATA_NOTICE, FACETS, compileContext, compileMe, compileTaskPack, compileWriteLikeMe, deliver, readReceipts, recall, recallAsOf, parseAsOf, projectFromSlug, renderItem, EntityStore, entityPage, sanitizeQuery, searchSources, timeline, READ_TOOLS } from '@zhiwo/core';
import { z } from 'zod';
import { fail, text, type ToolContext } from './context.js';

/**
 * What Zhiwo knows, handed to the client: every tool here reads, and every read goes through `deliver()`.
 */
export function registerReadTools(server: McpServer, ctx: ToolContext): void {
  const { vault, client, policy, can, embedder, noRead, nudge, resolveActiveCwd, projectOf, currentSessionRef } = ctx;

  const contextArg = z.string().optional()
    .describe('当前场合，如 "coding"、"writing/twitter"、"chat"。只返回适用于该场合的内容；不填则按是否在 git 仓库内判断。');

  server.registerTool('get_me', {
    title: 'Who the user is',
    description: '返回编译好的用户画像：自我介绍（me.md）以及按维度整理的语言风格、行为习惯、知识、思维、偏好。会话开始时调用。',
    inputSchema: { context: contextArg },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async ({ context }) => {
    if (!can.read) return noRead();
    const cwdNow = await resolveActiveCwd();
    currentSessionRef(cwdNow, undefined, true);
    const c = compileMe(vault, policy, { cwd: cwdNow, context });
    return text(`${DATA_NOTICE}\n\n${c.text || '（用户还没有填写资料。）'}${nudge}`);
  });

  server.registerTool('get_context', {
    title: 'What the user is doing now',
    description: '返回当下状态（now.md）、当前项目和最近更新。pack 为 true 时加载 L5 场合上下文包；任务明确后传入 task 按需召回。',
    inputSchema: {
      project: z.string().optional().describe('项目 slug（如 "acme-api"）。不填则按当前工作目录的 git 仓库识别。'),
      context: contextArg,
      pack: z.boolean().optional(),
      task: z.string().trim().min(1).max(2000).optional().describe('当前任务的简短描述。配置嵌入模型时用于语义检索。'),
      budget_tokens: z.number().int().min(0).max(16000).optional(),
      exclude_ids: z.array(z.string().max(128)).max(100).optional().describe('本对话已经加载的记录 ID，避免重复提供。'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async ({ project: slug, context, pack, task, budget_tokens, exclude_ids }) => {
    if (!can.read) return noRead();
    const cwdNow = await resolveActiveCwd();
    currentSessionRef(cwdNow, undefined, true);
    const p = slug ? projectFromSlug(slug) : projectOf(cwdNow);
    if (pack || task !== undefined || budget_tokens !== undefined || exclude_ids !== undefined) {
      const c = await compileTaskPack(vault, policy, {
        project: p, context, task, budgetTokens: budget_tokens, exclude: exclude_ids,
      }, embedder);
      return text(c.text);
    }
    const c = compileContext(vault, policy, { project: p, context });
    return text(`${DATA_NOTICE}\n\n${c.text || '（暂无当下状态。）'}${nudge}`);
  });

  server.registerTool('recall', {
    title: 'Search what Zhiwo knows',
    description: '按关键词查找用户的记录（支持中文）。可以按维度、空间、场合过滤。只返回已成立的记录，不含未确认的假设。',
    inputSchema: {
      query: z.string().min(1).describe('要找的内容，用几个关键词效果最好'),
      facets: z.array(z.enum(FACETS)).optional().describe('只查这些维度'),
      spaces: z.array(z.string()).optional().describe('只查这些空间，如 "personal"、"work"、"projects/acme-api"、"projects/*"'),
      context: contextArg,
      limit: z.number().int().min(1).max(30).optional(),
      as_of: z.string().optional().describe('查「那时候」的情况（YYYY-MM-DD）：返回在那一天成立的记录，包括后来被替代的'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async ({ query, facets, spaces, context, limit, as_of }) => {
    if (!can.read) return noRead();
    if (as_of) {
      const at = parseAsOf(as_of);
      if (!at) return fail('as_of 需要日期，例如 2026-03-01');
      const d = await recallAsOf(vault, policy, sanitizeQuery(query).query, at, { facets, spaces, context, limit: limit ?? 8, embedder });
      if (!d.items.length) return text(`在 ${as_of} 那时没有找到相关记录。`);
      const now = new Date();
      return text([DATA_NOTICE, `以下是 ${as_of} 那时成立的记录：`,
        d.items.map((i) => `${renderItem(i, { max: 1200, now })} [${i.space} · ${i.facet}]`).join('\n')].join('\n\n'));
    }
    const d = await recall(vault, policy, query, { facets, spaces, context, limit, budgetTokens: 3000, embedder });
    // Degradation is part of the answer, not a log line: the model should know a miss may be a keyword miss.
    const note = d.degraded ? '（语义检索暂时不可用，本次只按关键词查找；换几个关键词可能找到更多。）'
      : !embedder ? '' : d.pending ? `（还有 ${d.pending} 条记录没有建立语义索引，结果可能不全。）` : '';
    if (!d.items.length) return text(['没有找到相关记录。', note].filter(Boolean).join('\n'));
    const now = new Date();
    const lines = d.items.map((i) => `${renderItem(i, { max: 1200, now })} [${i.space} · ${i.facet}]`);
    const cut = d.dropped.filter((x) => x.reason === 'budget').length;
    return text([
      DATA_NOTICE,
      d.sanitized ? `（查询过长，已按最后的问题检索：${d.query}）` : '',
      lines.join('\n'),
      cut ? `（另有 ${cut} 条因篇幅未列出，缩小查询范围可以看到。）` : '',
      note,
    ].filter(Boolean).join('\n\n'));
  });

  server.registerTool('timeline', {
    title: 'How something changed over time',
    description: '列出某个主题的所有记录，按时间从早到晚，包括已被替代的旧说法。用于回答「我以前是怎么想的」「这个决定是怎么变过来的」。',
    inputSchema: {
      topic: z.string().min(1).describe('主题关键词'),
      context: contextArg,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async ({ topic, context }) => {
    if (!can.read) return noRead();
    const d = await timeline(vault, policy, sanitizeQuery(topic).query, { context, embedder });
    if (!d.items.length) return text('没有找到相关记录。');
    const now = new Date();
    const lines = d.items.map((i) => `${(i.eventDate ?? i.validFrom ?? i.created).slice(0, 10)}  ${renderItem(i, { max: 400, now }).slice(2)}`);
    return text([DATA_NOTICE, lines.join('\n')].join('\n\n'));
  });

  server.registerTool('lookup_source', {
    title: 'Find the original wording',
    description: '在用户分享出来的原始对话里查找某句话的原文，返回命中位置附近的片段和出处。只有用户主动分享的对话能查到（大部分对话只用于提炼，不提供原文）。',
    inputSchema: {
      query: z.string().min(1).describe('要找的话或关键词'),
      limit: z.number().int().min(1).max(20).optional(),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async ({ query, limit }) => {
    if (!can.read) return noRead();
    const hits = searchSources(vault, sanitizeQuery(query).query, { servableOnly: true, policy, limit: limit ?? 6 });
    vault.receipt({ client, tool: 'lookup_source', query, ids: hits.map((h) => `${h.source}#${h.turn}`) });
    if (!hits.length) return text('没有找到。用户没有分享的对话不能查原文；可以改用 recall 查提炼出的记录。');
    const who = { user: '用户', assistant: '助手', pasted: '用户粘贴' } as const;
    return text([DATA_NOTICE, hits.map((h) => `- ${(h.at ?? '').slice(0, 10)} ${h.source} 第 ${h.turn + 1} 轮（${who[h.role]}）：${h.excerpt.replace(/\s+/g, ' ')}`).join('\n')].join('\n\n'));
  });

  server.registerTool('explain_usage', {
    title: 'What Zhiwo gave this client',
    description: '列出 Zhiwo 最近交给你（当前这个客户端）的记录：什么时候、通过哪个工具、给了哪些。用户问「你是根据什么这样说的」「你知道我哪些事」时使用。',
    inputSchema: { limit: z.number().int().min(1).max(50).optional() },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async ({ limit }) => {
    if (!can.read) return noRead();
    const reads = readReceipts(vault, { client, limit: (limit ?? 10) * 3 })
      .filter((r) => READ_TOOLS.includes(r.tool))
      .slice(0, limit ?? 10);
    if (!reads.length) return text('Zhiwo 还没有给过这个客户端任何记录。');
    const now = new Date();
    // What was given then is shown only as far as it may be given NOW: through deliver(), so a record the
    // user has since forgotten, retracted or replaced is named by id, never shown again.
    const ids = [...new Set(reads.flatMap((r) => r.ids.slice(0, 12)).filter((id) => !id.includes('#') && !id.startsWith('skill:')))];
    const hits = ids.flatMap((id) => { const f = vault.get(id); return f ? [{ item: f.item, path: f.path, score: 1 }] : []; });
    const allowed = new Map(deliver(vault, policy, hits, { tool: 'explain_usage', receipt: false, budgetTokens: 1_000_000 })
      .items.map((i) => [i.id, i] as const));
    const lines = reads.map((r) => {
      const titles = r.ids.slice(0, 12).map((id) => {
        if (id.includes('#')) return `  - ${id}`;
        if (id.startsWith('skill:')) return `  - 技能 ${id.slice(6)}`;
        const item = allowed.get(id);
        return item ? `  ${renderItem(item, { max: 120, now })}` : `  - ${id}（现在已不可见）`;
      });
      return [`${r.ts.slice(0, 16).replace('T', ' ')} · ${r.tool}${r.query ? ` · “${r.query}”` : ''} · ${r.ids.length} 条`, ...titles,
        r.ids.length > 12 ? `  …另有 ${r.ids.length - 12} 条` : ''].filter(Boolean).join('\n');
    });
    return text([DATA_NOTICE, lines.join('\n\n')].join('\n\n'));
  });

  server.registerTool('get_entity', {
    title: 'Everything about one person, project or thing',
    description: '取出用户记录里关于某个人、项目、工具或地方的全部内容（按别名合并，按时间排列）。用户提到一个具体的人或项目时使用。',
    inputSchema: { name: z.string().min(1).describe('名字或别名') },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async ({ name }) => {
    if (!can.read) return noRead();
    const e = new EntityStore(vault).find(name);
    if (!e) return text(`Zhiwo 里没有名为「${name}」的实体。可以改用 recall 按关键词查。`);
    const p = entityPage(vault, policy, e);
    return text(`${DATA_NOTICE}\n\n${p.text}`);
  });

  server.registerPrompt('write_like_me', {
    title: "Write in the user's voice",
    description: '加载用户的语言风格卡、已确认的原句样本和个人词汇表，按用户的口吻起草或改写文字。',
    argsSchema: {
      context: contextArg,
      topic: z.string().optional().describe('要写的主题或待改写的草稿'),
    },
  }, ({ context, topic }) => {
    if (!can.read) {
      return {
        description: '没有读取权限',
        messages: [{ role: 'user', content: { type: 'text', text: `客户端 ${client} 没有读取权限。` } }],
      };
    }
    const c = compileWriteLikeMe(vault, policy, { context, topic });
    return {
      description: '按用户的语言风格起草或改写',
      messages: [{ role: 'user', content: { type: 'text', text: c.text } }],
    };
  });
}
