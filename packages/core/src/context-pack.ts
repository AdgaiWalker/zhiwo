import { compileSession, readGlossary, servedFilter, type CompileOptions, type Compiled } from './compile.js';
import { MAX_PINS_PER_SCOPE, type ContextPackConfig } from './config.js';
import { DATA_NOTICE, deliver, estimateTokens, policyCovers, refusal, renderItem } from './delivery.js';
import type { Hit } from './index-db.js';
import type { Embedder } from './lib/embedClient.js';
import { sanitizeQuery } from './lib/querySanitizer.js';
import { confidence } from './lifecycle.js';
import { resolveProject } from './project.js';
import { hybridRecall } from './semantic.js';
import { isValidContext, SELF_FACETS, type ClientPolicy } from './types.js';
import type { Vault } from './vault.js';

/**
 * L5 context packs and working set (roadmap C5 / M8):
 * compile a bounded, ephemeral context pack partitioned into pins, stable
 * self traits/preferences, in-progress work, on-demand task recall, and recent
 * changes — all admitted and receipted through the Delivery Kernel.
 */

export interface ContextPackOptions extends CompileOptions {
  task?: string;
  /** IDs already available in the current conversation. */
  exclude?: string[];
}

const TITLES = ['置顶', '稳定', '进行中', '任务召回', '最近变化'] as const;
const LOAD_MORE = '需要任务相关资料时，用 get_context 的 task 参数；需要进一步查找时，用 recall。';
const DAY = 86_400_000;
const SELF = new Set<string>(SELF_FACETS);

function resolvePack(vault: Vault, policy: ClientPolicy, opts: ContextPackOptions) {
  const config = vault.config().contextPacks;
  const client = config?.clients && Object.hasOwn(config.clients, policy.name)
    ? config.clients[policy.name] : undefined;
  const project = opts.project !== undefined ? opts.project : (opts.cwd ? resolveProject(opts.cwd) : null);
  const context = opts.context ?? client?.context ?? (project ? 'coding' : undefined);
  const fallback = policy.name === 'cursor' ? 1600 : 2400;
  const requested = opts.budgetTokens ?? client?.budgetTokens ?? fallback;
  const budget = Number.isSafeInteger(requested) && requested >= 0 ? requested : fallback;
  const spaces = ['personal', 'work', ...(project ? [project.space] : [])];
  const filter = servedFilter(policy, { spaces, limit: 60 });
  const query = opts.task?.trim() ? sanitizeQuery(opts.task).query : '';
  const now = opts.now ?? new Date();
  const exclude = new Set(opts.exclude);
  const eligible = ({ item }: Hit) => spaces.includes(item.space) && !exclude.has(item.id)
    && !refusal(policy, item, { context, now });
  return { config, project, context, budget, filter, query, now, eligible };
}

function pinIds(config: ContextPackConfig | undefined, context: string | undefined): string[] {
  const parts = context && isValidContext(context) ? context.split('/') : [];
  const scopes = parts.map((_, i) => parts.slice(0, i + 1).join('/')).reverse();
  const ids = new Set<string>();
  for (const scope of [...scopes, '*']) {
    const pins = config?.pins && Object.hasOwn(config.pins, scope) ? config.pins[scope] : undefined;
    if (!Array.isArray(pins)) continue;
    for (const id of pins) {
      if (typeof id === 'string' && id) ids.add(id);
      if (ids.size === MAX_PINS_PER_SCOPE) return [...ids];
    }
  }
  return [...ids];
}

function normalize(text: string): string {
  return text.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');
}

function compile(
  vault: Vault,
  policy: ClientPolicy,
  opts: ContextPackOptions,
  resolved: ReturnType<typeof resolvePack>,
  taskHits: Hit[],
  degraded: boolean,
): Compiled {
  const { config, project, context, budget, query, now, eligible } = resolved;
  const pinned = policy.can?.read === false ? [] : pinIds(config, context).flatMap((id) => {
    const found = vault.get(id);
    return found ? [{ ...found, score: 0 }].filter(eligible) : [];
  });

  // Scene projection from the derived index, before task-specific recall is mixed in.
  const candidates = policy.can?.read === false ? [] : [
    ...vault.list(servedFilter(policy, { spaces: ['personal', 'work'], limit: 800 })),
    ...(project ? vault.list(servedFilter(policy, { spaces: [project.space], limit: 400 })) : []),
  ].filter(eligible);
  const ranked = candidates.map((h) => ({
    ...h,
    score: confidence(h.item, now) + (context && h.item.appliesTo.length ? 0.2 : 0),
  })).sort((a, b) => b.score - a.score || b.item.updated.localeCompare(a.item.updated)
    || a.item.id.localeCompare(b.item.id));

  const recentSince = new Date(now.getTime() - 14 * DAY).toISOString();
  const stable = ranked.filter(({ item }) => !item.space.startsWith('projects/')
    && SELF.has(item.facet) && item.stability !== 'fast');
  const current = ranked.filter(({ item }) => project?.space === item.space
    || (item.stability === 'fast' && item.updated >= recentSince));
  const recent = candidates.filter(({ item }) => item.updated >= recentSince)
    .sort((a, b) => b.item.updated.localeCompare(a.item.updated) || a.item.id.localeCompare(b.item.id));
  const task = taskHits.filter(eligible);
  const groups = [pinned, stable, current, task, recent];
  const owner = new Map<string, number>();
  // A record matching the task appears in that section unless it is pinned.
  for (const group of [0, 3, 2, 1, 4]) {
    for (const { item } of groups[group]!) {
      if (!owner.has(item.id)) owner.set(item.id, group);
    }
  }

  // Give active work and task matches more slots per round. Unused slots are
  // available to the other sections under the same total token budget.
  const lanes = groups.map((hits, group) => hits.filter(({ item }) => owner.get(item.id) === group));
  const order = [...lanes[0]!];
  for (let i = 0; i < 8; i += 1) {
    for (const group of [2, 3, 2, 3, 1, 4]) {
      const hit = lanes[group]!.shift();
      if (hit) order.push(hit);
    }
  }

  const before = `<zhiwo>\n${DATA_NOTICE}`;
  const after = `${degraded ? '（语义检索暂时不可用，本次按关键词查找。）\n' : ''}${LOAD_MORE}\n</zhiwo>`;
  const frameCost = estimateTokens([before, ...TITLES.map((title) => `### ${title}`), after].join('\n\n')) + 8;
  let tokens = Math.max(0, budget - frameCost);
  const recordCost = (item: Hit['item']) => estimateTokens(`${renderItem(item, { now })}\n`);
  const pinCost = pinned.reduce((sum, { item }) => sum + recordCost(item), 0);
  const docTexts = [
    policy.can?.read !== false && policyCovers(policy, 'personal', 'preference') ? vault.readDoc('me').trim() : '',
    readGlossary(vault, policy),
    policy.can?.read !== false && policyCovers(policy, 'personal', 'note') ? vault.readDoc('now').trim() : '',
  ].filter(Boolean);
  const docs: string[] = [];
  for (const doc of docTexts) {
    const allowance = Math.min(tokens, Math.floor(Math.max(0, tokens - pinCost) / 4));
    // Keep complete lines, leaving most of the budget for records.
    const lines: string[] = [];
    let cost = 0;
    for (const line of doc.split('\n')) {
      cost += estimateTokens(`${line}\n`);
      if (cost > allowance) break;
      lines.push(line);
    }
    const excerpt = lines.join('\n').trim();
    if (excerpt) {
      docs.push(excerpt);
      tokens = Math.max(0, tokens - estimateTokens(`${excerpt}\n\n`));
    }
  }

  const d = deliver(vault, policy, order, {
    tool: opts.tool ?? 'get_context', query: query || project?.space, context, now,
    receipt: opts.receipt, budgetTokens: tokens,
    deduplicate: (item) => JSON.stringify([normalize(item.body || item.title), item.facet, item.space]),
    recordCost,
  });
  const sections = TITLES.map((title, i) => {
    const lines = d.items.filter((item) => owner.get(item.id) === i).map((item) => renderItem(item, { now }));
    return lines.length ? `### ${title}\n${lines.join('\n')}` : '';
  });
  const text = budget < frameCost ? '' : [before, ...docs, ...sections, after].filter(Boolean).join('\n\n');
  return { text, ids: d.items.map((i) => i.id), dropped: d.dropped };
}

/** Local preview and startup path. Task queries here stay on device. */
export function compilePack(vault: Vault, policy: ClientPolicy, opts: ContextPackOptions = {}): Compiled {
  const resolved = resolvePack(vault, policy, opts);
  const hits = resolved.query && policy.can?.read !== false
    ? vault.search(resolved.query, resolved.filter).filter(resolved.eligible) : [];
  return compile(vault, policy, opts, resolved, hits, false);
}

/**
 * Single decision point for session hooks and `zhiwo context`: compile an L5 pack
 * when requested (`pack`, `task`, explicit `budgetTokens`) or enabled in config;
 * otherwise keep classic `compileSession`.
 */
export function compileSessionOrPack(
  vault: Vault,
  policy: ClientPolicy,
  opts: ContextPackOptions & { pack?: boolean } = {},
): Compiled {
  if (opts.pack || opts.task !== undefined || opts.budgetTokens !== undefined || vault.config().contextPacks?.enabled === true) {
    return compilePack(vault, policy, opts);
  }
  return compileSession(vault, policy, opts);
}

/** On-demand task context. Reuse hybrid recall and its keyword fallback. */
export async function compileTaskPack(
  vault: Vault, policy: ClientPolicy, opts: ContextPackOptions, embedder: Embedder | null,
): Promise<Compiled> {
  const resolved = resolvePack(vault, policy, opts);
  const result = resolved.query && policy.can?.read !== false
    ? await hybridRecall(vault, resolved.query, resolved.filter, embedder, { accepts: resolved.eligible }) : undefined;
  const hits = (result?.hits ?? []).flatMap((hit) => {
    const current = vault.get(hit.item.id);
    return current && JSON.stringify(current.item) === JSON.stringify(hit.item)
      ? [{ ...current, score: hit.score }] : [];
  });
  return compile(vault, policy, opts, resolved, hits, !!result?.degraded);
}
