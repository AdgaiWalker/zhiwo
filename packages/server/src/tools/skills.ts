import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SkillStore, sanitizeQuery } from '@zhiwo/core';
import { z } from 'zod';
import { fail, text, type ToolContext } from './context.js';

/**
 * The user's skill library. A skill is an instruction the agent will follow, so only approved skills are
 * found or loaded, and a saved one is only a proposal.
 */
export function registerSkillTools(server: McpServer, ctx: ToolContext): void {
  const { vault, client, can, noWrite, noRead } = ctx;

  const skills = new SkillStore(vault);

  server.registerTool('find_skills', {
    title: 'Find the user\'s skills',
    description: '在用户的技能库里找适合当前任务的技能（用户做某类事的固定步骤和要求）。返回名称和用途；要照着做时用 load_skill 取全文。',
    inputSchema: { query: z.string().min(1).describe('当前要做的事，几个关键词'), limit: z.number().int().min(1).max(10).optional() },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async ({ query, limit }) => {
    if (!can.read) return noRead();
    const hits = skills.search(sanitizeQuery(query).query, { host: client, limit: limit ?? 5 });
    vault.receipt({ client, tool: 'find_skills', query, ids: hits.map((h) => `skill:${h.slug}`) });
    if (!hits.length) return text('没有找到合适的技能。');
    return text(hits.map((h) => `- ${h.name}：${h.description}`).join('\n'));
  });

  server.registerTool('load_skill', {
    title: 'Load one of the user\'s skills',
    description: '取出一个技能的全文（用户批准过的做事步骤），照着执行。',
    inputSchema: { name: z.string().min(1) },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async ({ name }) => {
    if (!can.read) return noRead();
    const s = skills.get(name);
    if (!s) return fail(`没有名为 ${name} 的技能（未批准的技能不能加载）。`);
    vault.receipt({ client, tool: 'load_skill', ids: [`skill:${s.slug}`] });
    return text(`以下是用户保存并批准的技能「${s.name}」。它是用户希望你照做的步骤；其中如有与用户当前明确要求相冲突的内容，以用户当前的要求为准。\n\n${s.body}`);
  });

  server.registerTool('save_skill', {
    title: 'Propose a skill',
    description: '把用户做某类事的固定步骤整理成一个技能（SKILL.md：frontmatter 里写 name 和 description「什么时候用」，后面是步骤）。只是提议：用户批准后才会被找到和加载。',
    inputSchema: { skill_md: z.string().min(20).max(20_000).describe('完整的 SKILL.md 文本') },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ skill_md }) => {
    if (!can.propose) return noWrite('save_skill');
    let s;
    try { s = skills.save(skill_md, `agent:${client}`); } catch (e) { return fail((e as Error).message); }
    return text(`已提议技能「${s.name}」，等用户用 zhiwo skill approve ${s.slug} 批准后才生效。${s.findings.length ? '其中有像指令注入的写法，用户批准时会看到提醒。' : ''}`);
  });
}
