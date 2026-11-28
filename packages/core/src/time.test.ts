import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Vault, deliver, readReceipts, readsByClient, recallAsOf, searchSources, timeline, type ClientPolicy, type Turn } from './index.js';
import { servedFilter } from './compile.js';

let root: string;
let vault: Vault;
const all: ClientPolicy = { name: 't', spaces: ['*'], facets: ['*'], write: true };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'zhiwo-time-'));
  Vault.init(root);
  vault = Vault.open(root);
});
afterEach(() => {
  vault.close();
  rmSync(root, { recursive: true, force: true });
});

const d = (s: string) => new Date(`${s}T12:00:00Z`);

/** npm (March) → pnpm (June) → bun (October), each replacing the last. */
function history() {
  const a = vault.remember({ body: '项目的包管理器用 npm', facet: 'decision', space: 'work', source: 'user' }, d('2026-03-01'));
  const b = vault.remember({ body: '项目的包管理器改用 pnpm', facet: 'decision', space: 'work', source: 'user', supersedes: a.item.id }, d('2026-06-01'));
  const c = vault.remember({ body: '项目的包管理器改用 bun', facet: 'decision', space: 'work', source: 'user', supersedes: b.item.id }, d('2026-10-01'));
  return { a: a.item.id, b: b.item.id, c: c.item.id };
}

describe('as of a date', () => {
  it('returns what held then, including records replaced since', async () => {
    const ids = history();
    const at = async (day: string) => (await recallAsOf(vault, all, '包管理器', d(day), { receipt: false })).items.map((i) => i.id);
    expect(await at('2026-02-01')).toEqual([]);
    expect(await at('2026-04-15')).toEqual([ids.a]);
    expect(await at('2026-07-15')).toEqual([ids.b]);
    expect(await at('2026-11-15')).toEqual([ids.c]);
  });

  it('never returns retracted, forgotten, held or hypothesis records', async () => {
    const wrong = vault.remember({ body: '项目用 yarn 管理依赖', facet: 'decision', space: 'work', source: 'user' }, d('2026-03-01'));
    vault.retract(wrong.item.id, d('2026-04-01'));
    const gone = vault.remember({ body: '项目用 deno 管理依赖', facet: 'decision', space: 'work', source: 'user' }, d('2026-03-01'));
    vault.forget(gone.item.id);
    vault.remember({ body: '项目用 cargo 管理依赖', facet: 'decision', basis: 'inferred', space: 'work', source: 'agent:x' }, d('2026-03-01'));
    expect((await recallAsOf(vault, all, '管理依赖', d('2026-03-15'), { receipt: false })).items).toHaveLength(0);
  });
});

describe('timeline', () => {
  it('lists every version oldest first, marking replaced ones, and follows supersede links', async () => {
    const ids = history();
    const t = await timeline(vault, all, 'bun', { receipt: false }); // matches only the newest; links pull in the rest
    expect(t.items.map((i) => i.id)).toEqual([ids.a, ids.b, ids.c]);
    expect(t.items.map((i) => i.status)).toEqual(['superseded', 'superseded', 'active']);
  });

  it('respects the client policy', async () => {
    history();
    const narrow: ClientPolicy = { name: 'n', spaces: ['personal'], facets: ['*'], write: false };
    expect((await timeline(vault, narrow, '包管理器', { receipt: false })).items).toHaveLength(0);
  });
});

describe('receipts', () => {
  it('reads back what each client was given, newest first, and filters by record', () => {
    const r = vault.remember({ body: '回答先给结论', facet: 'preference', space: 'personal', source: 'user' });
    const hits = vault.search('结论', servedFilter(all));
    deliver(vault, { ...all, name: 'claude-code' }, hits, { tool: 'recall', query: '结论' });
    deliver(vault, { ...all, name: 'chatgpt' }, hits, { tool: 'get_me' });
    deliver(vault, { ...all, name: 'chatgpt' }, [], { tool: 'recall', query: '别的' });
    expect(readReceipts(vault).map((x) => x.client)).toEqual(['chatgpt', 'chatgpt', 'claude-code']);
    expect(readReceipts(vault, { client: 'claude-code' })[0]).toMatchObject({ tool: 'recall', ids: [r.item.id], versions: [`${r.item.id}@1`] });
    expect(readReceipts(vault, { id: r.item.id })).toHaveLength(2);
    expect(readsByClient(vault)).toEqual([
      expect.objectContaining({ client: 'chatgpt', reads: 2, records: 1 }),
      expect.objectContaining({ client: 'claude-code', reads: 1, records: 1 }),
    ]);
  });
});

describe('lookup in the original wording', () => {
  const t = (role: Turn['role'], text: string): Turn => ({ role, text, at: '2026-11-28T10:00:00Z' });
  const ingest = (id: string, turns: Turn[], space = 'personal') => vault.sources.ingest({
    id, client: 'claude-code', channel: 'hook', kind: 'session', fidelity: 'verbatim', occurredAt: '2026-11-28T10:00:00Z', space, ended: true,
  }, turns);

  it('finds the passage, with a window around it, Chinese included', () => {
    ingest('s1', [t('user', `${'前面的话。'.repeat(80)}我们决定把服务迁到 Cloudflare Workers，主要为了省钱。${'后面的话。'.repeat(80)}`), t('assistant', '好的')]);
    const hits = searchSources(vault, '服务迁到 Workers');
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ source: 'claude-code:s1', turn: 0, role: 'user' });
    expect(hits[0]!.excerpt).toContain('迁到 Cloudflare Workers');
    expect(hits[0]!.excerpt.length).toBeLessThan(500);
  });

  it('gives an AI only sources the user shared, within its spaces', () => {
    ingest('private', [t('user', '我的体检结果出来了')]);
    ingest('shared', [t('user', '体检安排在下周三')], 'personal');
    ingest('work', [t('user', '体检报销走公司流程')], 'work');
    expect(searchSources(vault, '体检')).toHaveLength(3); // the user's own search
    expect(searchSources(vault, '体检', { servableOnly: true, policy: all })).toHaveLength(0);
    vault.sources.update('claude-code:shared', { visibility: 'agents' });
    vault.sources.update('claude-code:work', { visibility: 'agents' });
    expect(searchSources(vault, '体检', { servableOnly: true, policy: all }).map((h) => h.id).sort()).toEqual(['shared', 'work']);
    const personalOnly: ClientPolicy = { name: 'p', spaces: ['personal'], facets: ['*'], write: false };
    expect(searchSources(vault, '体检', { servableOnly: true, policy: personalOnly }).map((h) => h.id)).toEqual(['shared']);
  });
});
