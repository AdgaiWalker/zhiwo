import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { DATA_NOTICE, deliver, recall } from '@zhiwo/core';
import { z } from 'zod';
import { type ToolContext } from './context.js';

/**
 * The read-only pair ChatGPT expects (deep research / company knowledge): `search` returns ids, `fetch`
 * returns one record. Both go through the Delivery Kernel like every other read.
 */
export function registerSearchFetch(server: McpServer, ctx: ToolContext): void {
  const { vault, policy, can, embedder } = ctx;

  server.registerTool('search', {
    title: 'Search the user\'s Zhiwo records',
    description: 'Search what Zhiwo knows about the user (preferences, decisions, knowledge, projects). Returns ids to pass to fetch.',
    inputSchema: { query: z.string().min(1) },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async ({ query }) => {
    if (!can.read) return { content: [{ type: 'text' as const, text: JSON.stringify({ results: [] }) }] };
    const d = await recall(vault, policy, query, { tool: 'search', limit: 10, budgetTokens: 3000, embedder });
    const results = d.items.map((i) => ({ id: i.id, title: i.title, url: `zhiwo://record/${i.id}` }));
    return { content: [{ type: 'text' as const, text: JSON.stringify({ results }) }] };
  });

  server.registerTool('fetch', {
    title: 'Fetch one Zhiwo record',
    description: 'Fetch the full text of a record returned by search.',
    inputSchema: { id: z.string().min(1) },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, async ({ id }) => {
    const found = can.read ? vault.get(id) : null;
    const d = found ? deliver(vault, policy, [{ item: found.item, path: found.path, score: 1 }], { tool: 'fetch', query: id }) : null;
    const item = d?.items[0];
    if (!item) return { content: [{ type: 'text' as const, text: JSON.stringify({ id, title: 'not found', text: '', url: `zhiwo://record/${id}` }) }], isError: true };
    return { content: [{ type: 'text' as const, text: JSON.stringify({
      id: item.id, title: item.title, text: `${DATA_NOTICE}\n\n${item.body}`, url: `zhiwo://record/${item.id}`,
      metadata: { facet: item.facet, space: item.space, basis: item.basis, updated: item.updated },
    }) }] };
  });
}
