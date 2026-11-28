import YAML from 'yaml';
import { isFacet, isVisibility, type Item, type Status } from './types.js';

const FM = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

export function parseFrontmatter(text: string): { data: Record<string, unknown>; body: string } {
  const m = FM.exec(text);
  if (!m) return { data: {}, body: text };
  const data = YAML.parse(m[1]!) ?? {};
  return { data: typeof data === 'object' ? data as Record<string, unknown> : {}, body: m[2] ?? '' };
}

const str = (v: unknown): string | undefined => {
  if (v instanceof Date) return v.toISOString();
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
};

/** Parse an item file. Returns null when the file is not a valid item. */
export function parseItem(text: string, space: string): Item | null {
  const { data, body } = parseFrontmatter(text);
  const id = str(data.id);
  if (!id || !isFacet(data.facet)) return null;
  const lines = body.replace(/^\s+/, '').split('\n');
  let title = str(data.title);
  let content = body.trim();
  if (!title && lines[0]?.startsWith('# ')) {
    title = lines[0].slice(2).trim();
    content = lines.slice(1).join('\n').trim();
  }
  const status = (['active', 'superseded', 'forgotten'] as const).includes(data.status as Status)
    ? data.status as Status : 'active';
  return {
    id,
    title: title ?? content.slice(0, 60),
    body: content,
    facet: data.facet,
    space,
    visibility: isVisibility(data.visibility) ? data.visibility : 'agents',
    status,
    tags: Array.isArray(data.tags) ? data.tags.map(String) : [],
    source: str(data.source) ?? 'user',
    confidence: typeof data.confidence === 'number' ? data.confidence : undefined,
    created: str(data.created) ?? new Date(0).toISOString(),
    updated: str(data.updated) ?? str(data.created) ?? new Date(0).toISOString(),
    validFrom: str(data.valid_from),
    validTo: str(data.valid_to),
    supersedes: str(data.supersedes),
    supersededBy: str(data.superseded_by),
  };
}

export function serializeItem(item: Item): string {
  const data: Record<string, unknown> = {
    id: item.id,
    facet: item.facet,
    visibility: item.visibility,
    status: item.status,
    source: item.source,
    created: item.created,
    updated: item.updated,
  };
  if (item.tags.length) data.tags = item.tags;
  if (item.confidence !== undefined) data.confidence = item.confidence;
  if (item.validFrom) data.valid_from = item.validFrom;
  if (item.validTo) data.valid_to = item.validTo;
  if (item.supersedes) data.supersedes = item.supersedes;
  if (item.supersededBy) data.superseded_by = item.supersededBy;
  const fm = YAML.stringify(data).trimEnd();
  return `---\n${fm}\n---\n# ${item.title}\n\n${item.body.trim()}\n`;
}
