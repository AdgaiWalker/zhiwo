import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Vault, VectorCache, embedConfigFromEnv, ensureEmbedded, loadEnvFile, rememberSemantic, type ClientPolicy, type Embedder } from './index.js';
import { servedFilter } from './compile.js';
import { createEmbedder, normalize } from './lib/embedClient.js';
import { embedText, hybridRecall, vectorCut } from './semantic.js';

/**
 * A deterministic stand-in for a real embedding model: each "concept" is one
 * dimension, and a text lights up the concepts whose trigger words it contains.
 * Enough to give paraphrases the same direction without any network.
 */
const CONCEPTS: string[][] = [
  ['回答', '沟通', '结论', '理由', '风格', 'reply'],
  ['推特', 'tweet', '短句', '反问', 'writing'],
  ['测试', 'testcontainer', '环境', 'schema'],
  ['最小可用', 'mvp', '扩展', '迭代'],
  ['端口', 'port', '监听'],
];
function fakeEmbedder(log: string[] = []): Embedder {
  return {
    id: 'fake/concepts',
    async embed(texts) {
      log.push(...texts);
      return texts.map((t) => {
        const lower = t.toLowerCase();
        const v = CONCEPTS.map((words) => words.filter((w) => lower.includes(w)).length);
        return normalize(v.some(Boolean) ? v : [0.01, 0.01, 0.01, 0.01, 0.01]);
      });
    },
  };
}
const failing: Embedder = { id: 'fake/down', async embed() { throw new Error('503 upstream'); } };

let root: string;
let vault: Vault;
const all: ClientPolicy = { name: 't', spaces: ['*'], facets: ['*'], write: true };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'zhiwo-sem-'));
  Vault.init(root);
  vault = Vault.open(root);
});
afterEach(() => {
  vault.close();
  rmSync(root, { recursive: true, force: true });
});

const seed = () => {
  vault.remember({ body: '回答先给结论，再给理由', facet: 'preference', space: 'personal', source: 'user' });
  vault.remember({ body: '写推特时中英混用，喜欢用短句和反问', facet: 'voice', space: 'personal', source: 'user' });
  vault.remember({ body: '习惯先做最小可用版本，再决定是否扩展', facet: 'thinking', space: 'personal', source: 'user' });
  vault.remember({ body: '订单号前缀是 ZW-7781', facet: 'fact', space: 'work', source: 'user' });
};

describe('hybrid recall', () => {
  it('finds paraphrases the keyword lane misses', async () => {
    seed();
    for (const [q, expected] of [['怎么跟我沟通', '先给结论'], ['tweet writing style', '写推特'], ['MVP', '最小可用']] as const) {
      expect(vault.search(q, servedFilter(all))).toHaveLength(0); // keyword alone: nothing
      const r = await hybridRecall(vault, q, servedFilter(all, { limit: 3 }), fakeEmbedder());
      expect(r.lanes).toEqual({ keyword: true, vector: true });
      expect(r.hits[0]!.item.body).toContain(expected);
    }
  });

  it('still finds exact ids and names the vector lane cannot', async () => {
    seed();
    const r = await hybridRecall(vault, 'ZW-7781', servedFilter(all, { limit: 3 }), fakeEmbedder());
    expect(r.hits[0]!.item.body).toContain('ZW-7781');
  });

  it('ranks a record both lanes agree on first', async () => {
    seed();
    const r = await hybridRecall(vault, '推特 短句', servedFilter(all, { limit: 5 }), fakeEmbedder());
    expect(r.hits[0]!.item.body).toContain('写推特');
  });

  it('degrades to keywords and says so when the API fails', async () => {
    seed();
    const r = await hybridRecall(vault, '短句和反问', servedFilter(all), failing);
    expect(r.degraded).toMatch(/503/);
    expect(r.lanes.vector).toBe(false);
    expect(r.hits[0]!.item.body).toContain('写推特');
  });

  it('is plain keyword search without an embedder', async () => {
    seed();
    const r = await hybridRecall(vault, '短句和反问', servedFilter(all), null);
    expect(r.lanes).toEqual({ keyword: true, vector: false });
    expect(r.hits).toHaveLength(1);
  });

  it('respects the filter: hypotheses and other spaces never enter the vector lane', async () => {
    seed();
    vault.remember({ body: '回答时不要理由只要结论', facet: 'preference', basis: 'inferred', space: 'personal', source: 'agent:t' });
    const r = await hybridRecall(vault, '怎么跟我沟通', servedFilter(all, { spaces: ['personal'] }), fakeEmbedder());
    expect(r.hits.every((h) => h.item.status === 'active' && h.item.space === 'personal')).toBe(true);
  });
});

describe('vector cache', () => {
  it('never sends vault-visibility records to the API', async () => {
    const secret = vault.remember({ body: '私密聊天原文 回答 结论', facet: 'note', space: 'personal', source: 'user', visibility: 'vault' });
    const open = vault.remember({ body: '回答先给结论', facet: 'preference', space: 'personal', source: 'user' });
    const sent: string[] = [];
    const cache = VectorCache.for(vault);
    const p = await ensureEmbedded(cache, fakeEmbedder(sent), [secret.item, open.item]);
    cache.close();
    expect(p).toEqual({ embedded: 1, pending: 0, skipped: 1 });
    expect(sent.join('\n')).not.toContain('私密');
  });

  it('embeds each text once, re-embeds after an edit, and keys by embedder', async () => {
    const a = vault.remember({ body: '回答先给结论', facet: 'preference', space: 'personal', source: 'user' });
    const sent: string[] = [];
    const cache = VectorCache.for(vault);
    await ensureEmbedded(cache, fakeEmbedder(sent), [a.item]);
    await ensureEmbedded(cache, fakeEmbedder(sent), [a.item]);
    expect(sent).toHaveLength(1);
    await ensureEmbedded(cache, fakeEmbedder(sent), [{ ...a.item, body: '回答先给理由' }]);
    expect(sent).toHaveLength(2);
    expect(cache.get('other/model', embedText(a.item))).toBeNull();
    expect(cache.get('fake/concepts', embedText(a.item))).toHaveLength(CONCEPTS.length);
    cache.close();
  });

  it('reports what is still pending when capped', async () => {
    const items = Array.from({ length: 5 }, (_, i) => vault.remember({
      body: `记录 ${i} 回答`, facet: 'note', space: 'personal', source: 'user',
    }).item);
    const cache = VectorCache.for(vault);
    expect(await ensureEmbedded(cache, fakeEmbedder(), items, 2)).toEqual({ embedded: 2, pending: 3, skipped: 0 });
    cache.close();
  });
});

describe('rememberSemantic', () => {
  it('surfaces a same-meaning record that shares no keywords', async () => {
    vault.remember({ body: '沟通时请直接说结论', facet: 'preference', space: 'personal', source: 'user' });
    const plain = vault.remember({ body: 'reply style: lead with the answer', facet: 'preference', space: 'personal', source: 'user' });
    expect(plain.similar).toHaveLength(0);
    const r = await rememberSemantic(vault, {
      body: 'reply style: answer first, reasons after', facet: 'preference', space: 'personal', source: 'user',
    }, fakeEmbedder());
    expect(r.similar.map((n) => n.item.body)).toContain('沟通时请直接说结论');
    expect(r.degraded).toBeUndefined();
  });

  it('still writes when the API is down', async () => {
    const r = await rememberSemantic(vault, { body: '默认用 pnpm', facet: 'preference', space: 'work', source: 'user' }, failing);
    expect(r.item.status).toBe('active');
    expect(r.degraded).toMatch(/503/);
    expect(vault.get(r.item.id)).not.toBeNull();
  });
});

describe('embedClient', () => {
  const KEYS = ['ZHIWO_EMBED_API_KEY', 'ZHIWO_EMBED_BASE_URL', 'ZHIWO_EMBED_MODEL', 'ZHIWO_EMBED_DIMENSIONS',
    'ZHIWO_EMBED_BATCH', 'ZHIWO_EMBED_OFF', 'OPENAI_API_KEY'];
  let saved: Record<string, string | undefined>;
  beforeEach(() => { saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]])); for (const k of KEYS) delete process.env[k]; });
  afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

  it('is off without a key, and never lends an OpenAI key to another host', () => {
    expect(embedConfigFromEnv()).toBeNull();
    process.env.OPENAI_API_KEY = 'sk-test';
    expect(embedConfigFromEnv()?.baseUrl).toBe('https://api.openai.com/v1');
    process.env.ZHIWO_EMBED_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
    expect(embedConfigFromEnv()).toBeNull();
    process.env.ZHIWO_EMBED_API_KEY = 'k';
    expect(embedConfigFromEnv()?.apiKey).toBe('k');
    process.env.ZHIWO_EMBED_OFF = '1';
    expect(embedConfigFromEnv()).toBeNull();
  });

  it('batches, keeps order, normalizes and identifies its vector space', async () => {
    const calls: any[] = [];
    const fetchImpl = (async (url: any, init: any) => {
      const body = JSON.parse(init.body);
      calls.push({ url: String(url), auth: init.headers.authorization, n: body.input.length, model: body.model });
      // Return rows out of order to prove we sort by index.
      const data = body.input.map((t: string, index: number) => ({ index, embedding: [t.length, 0] })).reverse();
      return new Response(JSON.stringify({ data }), { status: 200 });
    }) as typeof fetch;
    const e = createEmbedder({ apiKey: 'k', baseUrl: 'https://api.example.com/v1', model: 'm', batch: 2 }, fetchImpl);
    const out = await e.embed(['a', 'bb', 'ccc']);
    expect(e.id).toBe('api.example.com/m');
    expect(calls.map((c) => c.n)).toEqual([2, 1]);
    expect(calls[0]).toMatchObject({ url: 'https://api.example.com/v1/embeddings', auth: 'Bearer k', model: 'm' });
    expect(out).toHaveLength(3);
    expect(Array.from(out[2]!)).toEqual([1, 0]);
  });

  it('raises a typed error with a short detail on failure', async () => {
    const fetchImpl = (async () => new Response('x'.repeat(2000), { status: 429, statusText: 'Too Many Requests' })) as typeof fetch;
    const e = createEmbedder({ apiKey: 'k', baseUrl: 'https://api.example.com/v1', model: 'm', batch: 10 }, fetchImpl);
    await expect(e.embed(['a'])).rejects.toThrow(/429/);
    await expect(e.embed(['a'])).rejects.toSatisfy((err: Error) => err.message.length < 300);
  });
});

describe('vault secrets', () => {
  it('loads .zhiwo/.env without overriding the environment, and keeps it out of git', () => {
    const file = join(root, '.zhiwo', '.env');
    writeFileSync(file, '# comment\nZHIWO_TEST_A=from-file\nexport ZHIWO_TEST_B="quoted value"\n');
    process.env.ZHIWO_TEST_A = 'from-env';
    delete process.env.ZHIWO_TEST_B;
    loadEnvFile(file);
    expect(process.env.ZHIWO_TEST_A).toBe('from-env');
    expect(process.env.ZHIWO_TEST_B).toBe('quoted value');
    delete process.env.ZHIWO_TEST_A; delete process.env.ZHIWO_TEST_B;

    const ignore = readFileSync(join(root, '.gitignore'), 'utf8');
    expect(ignore).toContain('.zhiwo/.env');
    expect(ignore).toContain('.zhiwo/vectors.sqlite*');
    execFileSync('git', ['init', '-q'], { cwd: root });
    expect(execFileSync('git', ['status', '--porcelain', '--ignored'], { cwd: root, encoding: 'utf8' })).toContain('!! .zhiwo/.env');
  });

  it('adds the ignore lines to a vault created before they existed', () => {
    vault.close();
    writeFileSync(join(root, '.gitignore'), '.zhiwo/index.sqlite*\n');
    vault = Vault.open(root);
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toContain('.zhiwo/.env');
    expect(existsSync(join(root, '.gitignore'))).toBe(true);
  });
});

describe('vectorCut (scores measured on bge-m3, 2026-11-29)', () => {
  const kept = (scores: number[]) => scores.filter((x) => x >= vectorCut(scores));

  it('keeps what stands out from a compressed score range', () => {
    // "tweet writing style": one real match among unrelated records
    expect(kept([0.66, 0.43, 0.43, 0.41, 0.39, 0.37, 0.35, 0.34])).toEqual([0.66]);
    // "回答风格": two close matches
    expect(kept([0.60, 0.60, 0.49, 0.48, 0.46, 0.44, 0.43, 0.42])).toEqual([0.60, 0.60]);
  });

  it('returns nothing when the model sees no signal', () => {
    // "MVP" against Chinese records: flat scores
    expect(kept([0.35, 0.34, 0.34, 0.34, 0.33, 0.32, 0.31, 0.31])).toEqual([]);
    expect(vectorCut([])).toBe(Infinity);
  });

  it('falls back to the relative floor for tiny candidate sets', () => {
    expect(kept([0.6, 0.5, 0.3])).toEqual([0.6, 0.5]);
  });
});

describe('sqlite-vec index (A8)', () => {
  it('when installed, neighbours come from SQLite and match the in-JS ranking; edits re-index', async () => {
    seed();
    const cache = VectorCache.for(vault);
    const indexed = cache.indexed;
    cache.close();
    if (!indexed) return; // sqlite-vec not installed on this platform: the JS path is covered above
    const emb = fakeEmbedder();
    const viaVec = (await hybridRecall(vault, '怎么跟我沟通', servedFilter(all, { limit: 3 }), emb)).hits.map((h) => h.item.id);
    process.env.ZHIWO_VEC = 'off';
    try {
      const viaJs = (await hybridRecall(vault, '怎么跟我沟通', servedFilter(all, { limit: 3 }), emb)).hits.map((h) => h.item.id);
      expect(viaVec).toEqual(viaJs);
    } finally { delete process.env.ZHIWO_VEC; }
    // Editing a record changes its text: the neighbour index follows.
    const target = vault.list({ statuses: ['active'], limit: 10 }).find((h) => h.item.body.includes('订单号'))!.item;
    vault.remember({ body: '订单号前缀改成 ZW-9 了，以后测试环境也用这个', facet: 'fact', space: 'work', source: 'user', supersedes: target.id });
    const c2 = VectorCache.for(vault);
    try {
      const items = vault.list({ statuses: ['active'], limit: 10 }).map((h) => h.item);
      await ensureEmbedded(c2, emb, items);
      const q = (await emb.embed(['测试环境']))[0]!;
      const near = c2.nearest(emb.id, q, 10).map((n) => n.rid);
      const newest = items.find((i) => i.body.includes('ZW-9'))!;
      expect(near[0]).toBe(newest.id);
    } finally { c2.close(); }
  });
});

describe('sqlite-vec with a filter', () => {
  it('records outside the filter never crowd allowed ones out of the neighbours', async () => {
    const cache = VectorCache.for(vault);
    const indexed = cache.indexed;
    cache.close();
    if (!indexed) return;
    // Many personal records about replies (closest to the query), one work record also about replies.
    for (let i = 0; i < 30; i += 1) vault.remember({ body: `回答风格第 ${i} 条：先给结论`, facet: 'preference', space: 'personal', source: 'user' });
    vault.remember({ body: '给客户的回答要附上理由', facet: 'convention', space: 'work', source: 'user' });
    vault.remember({ body: '端口用 8080', facet: 'fact', space: 'work', source: 'user' });
    const emb = fakeEmbedder();
    await hybridRecall(vault, '回答', servedFilter(all, { limit: 50 }), emb); // index everything
    const workOnly: ClientPolicy = { name: 'w', spaces: ['work'], facets: ['*'], write: false };
    const r = await hybridRecall(vault, '沟通方式', servedFilter(workOnly, { limit: 3 }), emb);
    expect(r.hits.map((h) => h.item.body)).toContain('给客户的回答要附上理由');
  });
});

describe('sqlite-vec pruning', () => {
  it('drops rows of records that are no longer live', async () => {
    seed();
    const emb = fakeEmbedder();
    await hybridRecall(vault, '回答', servedFilter(all, { limit: 5 }), emb);
    const cache = VectorCache.for(vault);
    try {
      if (!cache.indexed) return;
      const before = cache.size(emb.id, CONCEPTS.length);
      const gone = vault.list({ statuses: ['active'], limit: 10 })[0]!.item;
      vault.forget(gone.id);
      const live = new Set(vault.list({ statuses: ['active', 'hypothesis'], limit: 100 }).map((h) => h.item.id));
      expect(cache.prune(emb.id, live)).toBe(1);
      expect(cache.size(emb.id, CONCEPTS.length)).toBe(before - 1);
      expect(cache.nearest(emb.id, (await emb.embed(['回答']))[0]!, 10).map((n) => n.rid)).not.toContain(gone.id);
    } finally { cache.close(); }
  });

  it('caps inline ensureEmbedded batching at 10 by default inside hybridRecall and reports remaining pending', async () => {
    for (let i = 0; i < 25; i += 1) {
      vault.remember({ body: `测试批量限制 第 ${i} 条回答`, facet: 'note', space: 'personal', source: 'user' });
    }
    const sent: string[] = [];
    const r = await hybridRecall(vault, '回答', servedFilter(all, { limit: 5 }), fakeEmbedder(sent));
    // 10 record embeddings (default ZHIWO_EMBED_ON_READ=10) + 1 query embedding
    expect(sent).toHaveLength(11);
    expect(r.pending).toBe(15);
  });
});
