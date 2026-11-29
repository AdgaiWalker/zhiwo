import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { servedFilter } from './compile.js';
import { deliver, refusal, renderItem, type Delivery } from './delivery.js';
import { atomicWrite } from './fsutil.js';
import { whenOf } from './time.js';
import type { ClientPolicy, Item } from './types.js';
import type { Vault } from './vault.js';

/**
 * L1 Journal projections (`journal/<yyyy>/<mm>/<dd>.md`, roadmap M2b/L1):
 * compiled chronological views over episodes and dated decisions.
 * Markdown records under `spaces/**` remain the single source of truth;
 * journal views are derived, filtered through `deliver()`, and overwritable.
 */

export interface JournalDaySummary {
  date: string;
  count: number;
  episodes: number;
  decisions: number;
  spaces: string[];
  titles: string[];
}

const isJournalItem = (item: Pick<Item, 'kind' | 'facet' | 'eventDate'>): boolean => (
  item.kind === 'episode' || (item.facet === 'decision' && Boolean(item.eventDate))
);

const itemDay = (item: Item): string => whenOf(item).slice(0, 10);

const JOURNAL_NOTICE = '<!-- 由 zhiwo journal --write 生成的 L1 经历视图，会被覆盖；记录真值在 spaces/ 下 -->';

/** List days that have deliverable episodes or dated decisions for `policy`. */
export function listJournalDays(
  vault: Vault,
  policy: ClientPolicy,
  opts: { space?: string; since?: string; limit?: number } = {},
): JournalDaySummary[] {
  if (policy.can?.read === false) return [];
  const now = new Date();
  const hits = vault.list(servedFilter(policy, {
    spaces: opts.space ? [opts.space] : undefined,
    limit: 5000,
  }));
  const days = new Map<string, { episodes: number; decisions: number; spaces: Set<string>; titles: string[] }>();
  for (const h of hits) {
    if (!isJournalItem(h.item)) continue;
    if (refusal(policy, h.item, { now }) !== null) continue;
    const date = itemDay(h.item);
    if (opts.since && date < opts.since) continue;
    const cur = days.get(date) ?? { episodes: 0, decisions: 0, spaces: new Set<string>(), titles: [] };
    if (h.item.kind === 'episode') cur.episodes += 1;
    else cur.decisions += 1;
    cur.spaces.add(h.item.space);
    if (cur.titles.length < 6 && h.item.title && !cur.titles.includes(h.item.title)) {
      cur.titles.push(h.item.title);
    }
    days.set(date, cur);
  }
  return [...days.entries()]
    .map(([date, v]) => ({
      date,
      count: v.episodes + v.decisions,
      episodes: v.episodes,
      decisions: v.decisions,
      spaces: [...v.spaces].sort(),
      titles: v.titles,
    }))
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, opts.limit ?? 90);
}

/** Compile one day's L1 episode/decision view through the single Delivery Kernel exit. */
export function compileJournalDay(
  vault: Vault,
  policy: ClientPolicy,
  date: string,
  opts: { space?: string; receipt?: boolean } = {},
): Delivery & { date: string; text: string } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`日期格式应为 YYYY-MM-DD：${date}`);
  if (policy.can?.read === false) {
    return { items: [], dropped: [], tokens: 0, has: () => false, date, text: '' };
  }
  const now = new Date();
  const hits = vault.list(servedFilter(policy, {
    spaces: opts.space ? [opts.space] : undefined,
    limit: 5000,
  }))
    .filter((h) => isJournalItem(h.item) && itemDay(h.item) === date)
    .sort((a, b) => whenOf(a.item).localeCompare(whenOf(b.item)) || a.item.created.localeCompare(b.item.created));

  const d = deliver(vault, policy, hits, {
    tool: 'journal',
    query: date,
    budgetTokens: 6000,
    receipt: opts.receipt ?? false,
    now,
  });

  const bySpace = new Map<string, Item[]>();
  for (const item of d.items) {
    bySpace.set(item.space, [...(bySpace.get(item.space) ?? []), item]);
  }
  const lines = [`# ${date} 经历与决定`, ''];
  if (!d.items.length) {
    lines.push('（这一天没有可展示的经历或决定记录。）');
  } else {
    for (const space of [...bySpace.keys()].sort()) {
      lines.push(`## ${space}`);
      for (const item of bySpace.get(space)!) {
        const tag = item.facet === 'decision' ? '决定' : '经历';
        lines.push(`${renderItem(item, { max: 400, now })} [${tag}]`);
      }
      lines.push('');
    }
  }
  return { ...d, date, text: lines.join('\n').trim() };
}

/** Write derived `journal/<yyyy>/<mm>/<dd>.md` files for browsing outside the vault. */
export function writeJournalViews(
  vault: Vault,
  opts: { date?: string; since?: string; space?: string } = {},
): { written: string[]; days: number } {
  const policy = vault.policy('cli');
  const targetDates = opts.date
    ? [opts.date]
    : listJournalDays(vault, policy, { space: opts.space, since: opts.since, limit: 365 }).map((d) => d.date);

  const written: string[] = [];
  for (const date of targetDates) {
    const compiled = compileJournalDay(vault, policy, date, { space: opts.space, receipt: false });
    if (!compiled.items.length && !opts.date) continue;
    const [yyyy, mm, dd] = date.split('-');
    const dir = join(vault.root, 'journal', yyyy!, mm!);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${dd!}.md`);
    atomicWrite(file, `${JOURNAL_NOTICE}\n\n${compiled.text}\n`);
    written.push(file);
  }
  return { written, days: written.length };
}

/** Refresh already-materialized `journal/` files when new episodes or dated decisions arrive. */
export function refreshJournalForItems(vault: Vault, items: Item[]): string[] {
  if (!existsSync(join(vault.root, 'journal'))) return [];
  const dates = new Set<string>();
  for (const item of items) {
    if (item.status === 'active' && !item.heldFor && isJournalItem(item)) {
      dates.add(itemDay(item));
    }
  }
  const written: string[] = [];
  for (const date of dates) {
    const r = writeJournalViews(vault, { date });
    written.push(...r.written);
  }
  return written;
}
