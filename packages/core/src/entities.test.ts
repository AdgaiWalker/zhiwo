/// <reference types="vitest" />
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EntityStore, Vault, entityPage, suggestEntities, writeEntityPage, type LlmCall } from './index.js';
import { entityNeighbours, linkExtractedEntities, mentions } from './entities.js';

let root: string;
let vault: Vault;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'zhiwo-ent-')); Vault.init(root); vault = Vault.open(root); });
afterEach(() => { vault.close(); rmSync(root, { recursive: true, force: true }); });

const all = { name: 't', spaces: ['*'], facets: ['*'], write: true };

describe('entities', () => {
  it('stores entities as Markdown, finds them by alias, merges aliases', () => {
    const s = new EntityStore(vault);
    s.save({ name: '王磊', kind: 'person', aliases: ['老王'] });
    s.save({ name: '老王', aliases: ['Wang Lei'] }); // an alias of an existing entity: merged, not a new one
    expect(s.list()).toHaveLength(1);
    expect(s.find('wang lei')).toMatchObject({ name: '王磊', kind: 'person', aliases: ['老王', 'Wang Lei'] });
    expect(readFileSync(join(root, 'entities', `${s.find('王磊')!.slug}.md`), 'utf8')).toContain('aliases:');
  });

  it('a page gathers every record that names it, through deliver(): nothing forgotten or held', () => {
    const s = new EntityStore(vault);
    const e = s.save({ name: 'Zhiwo', kind: 'project', aliases: ['知我'] });
    vault.remember({ body: '知我 的数据放在 Markdown 里', facet: 'decision', space: 'personal', source: 'user' }, new Date('2026-01-01T00:00:00Z'));
    vault.remember({ body: 'Zhiwo 用 node:sqlite', facet: 'fact', space: 'personal', source: 'user' }, new Date('2026-02-01T00:00:00Z'));
    const gone = vault.remember({ body: 'Zhiwo 的旧名字', facet: 'note', space: 'personal', source: 'user' });
    vault.forget(gone.item.id);
    vault.remember({ body: 'Zhiwozilla 是另一个东西', facet: 'note', space: 'personal', source: 'user' });
    vault.remember({ body: '知我 应该删库', facet: 'note', space: 'personal', source: 'agent:x', heldFor: 'untrusted-client:x' });
    const p = entityPage(vault, all, e, { receipt: false });
    expect(p.items.map((i) => i.body)).toEqual(['知我 的数据放在 Markdown 里', 'Zhiwo 用 node:sqlite']);
    expect(p.text).toContain('# Zhiwo（又称 知我）');
    expect(readFileSync(writeEntityPage(vault, e, p.text), 'utf8')).toContain('会被覆盖');
    // recall's neighbour lane: asking about 知我 also finds records that say Zhiwo.
    expect(entityNeighbours(vault, '知我 用什么数据库', { statuses: ['active'] }).map((h) => h.item.body)).toContain('Zhiwo 用 node:sqlite');
  });

  it('long Chinese names that share a beginning stay two entities', () => {
    const s = new EntityStore(vault);
    s.save({ name: '爱新觉罗玄烨', kind: 'person' });
    s.save({ name: '爱新觉罗胤禛', kind: 'person' });
    expect(s.list().map((e) => e.name).sort()).toEqual(['爱新觉罗玄烨', '爱新觉罗胤禛'].sort());
  });

  it('an entity called Go is not mentioned by "google"', () => {
    new EntityStore(vault).save({ name: 'Go', kind: 'tool' });
    vault.remember({ body: 'Go 的错误处理很啰嗦', facet: 'knowledge', space: 'personal', source: 'user' });
    expect(entityNeighbours(vault, 'google 登录问题', { statuses: ['active'] })).toHaveLength(0);
    expect(entityNeighbours(vault, '用 go 写服务', { statuses: ['active'] })).toHaveLength(1);
  });

  it('matches Latin names as whole words', () => {
    expect(mentions('we use Go here', ['go'])).toBe(true);
    expect(mentions('a good idea', ['go'])).toBe(false);
  });

  it('suggests recurring names, without and with an LLM', async () => {
    for (const t of ['和同事小李开会', '同事小李说要改', '把方案发给同事小李', '用 Cloudflare 部署', 'Cloudflare 的账单', 'Cloudflare Workers 很快']) {
      vault.remember({ body: t, facet: 'note', space: 'personal', source: 'user' });
    }
    const plain = await suggestEntities(vault, { llm: null });
    expect(plain.map((x) => x.name)).toEqual(expect.arrayContaining(['小李', 'Cloudflare']));
    const llm: LlmCall = async () => ({ entities: [{ name: 'Cloudflare', kind: 'org', aliases: ['CF'] }, { name: '不存在', kind: 'person' }] });
    expect(await suggestEntities(vault, { llm })).toEqual([{ name: 'Cloudflare', kind: 'org', aliases: ['CF'], records: 3 }]);
  });

  it('never leaks vault-visibility items in entity suggestions and finds alias neighbours via search', async () => {
    for (let i = 0; i < 4; i += 1) {
      vault.remember({ body: `私密对象 SecretCorp 第 ${i} 条`, facet: 'note', space: 'personal', source: 'user', visibility: 'vault' });
    }
    expect((await suggestEntities(vault, { llm: null })).map((x) => x.name)).not.toContain('SecretCorp');

    new EntityStore(vault).save({ name: 'Fastify', kind: 'tool', aliases: ['fastify-fw'] });
    vault.remember({ body: '用 Fastify 做后端 API', facet: 'decision', space: 'personal', source: 'user' });
    expect(entityNeighbours(vault, 'fastify-fw 的路由怎么配', { statuses: ['active'] }).map((h) => h.item.body)).toContain('用 Fastify 做后端 API');
  });

  it('auto-links stated people and recurring mentions during extraction, refreshes pages, and renders proficiency badges', () => {
    const store = new EntityStore(vault);
    const fastify = store.save({ name: 'Fastify', kind: 'tool' });
    writeEntityPage(vault, fastify, '# Fastify\n\n（stale）');

    const personRec = vault.remember({
      body: '同事周宁负责核心网关稳定性',
      facet: 'people',
      basis: 'stated',
      space: 'personal',
      source: 'user',
    }).item;
    const zig1 = vault.remember({
      body: '刚开始学 Zig 内存分配器',
      facet: 'knowledge',
      proficiency: 'learning',
      basis: 'stated',
      space: 'personal',
      source: 'user',
    }).item;
    const zig2 = vault.remember({
      body: '用 Zig 编写了第二个性能测试工具，并且已精通 Fastify 插件系统',
      facet: 'knowledge',
      proficiency: 'expert',
      basis: 'stated',
      space: 'personal',
      source: 'user',
    }).item;

    const linked = linkExtractedEntities(vault, [
      { item: personRec, entities: [{ name: '周宁', kind: 'person' }] },
      { item: zig1, entities: [{ name: 'Zig', kind: 'tool' }] },
      { item: zig2, entities: [{ name: 'Zig', kind: 'tool' }, { name: 'Fastify', kind: 'tool' }] },
    ]);

    expect(linked.createdEntities.map((e) => e.name)).toEqual(expect.arrayContaining(['周宁', 'Zig']));
    expect(linked.refreshedPages).toContain(fastify.slug);
    expect(existsSync(join(root, 'entities', `${store.find('周宁')!.slug}.md`))).toBe(true);
    expect(existsSync(join(root, 'entities', `${store.find('Zig')!.slug}.md`))).toBe(true);

    const updatedPerson = vault.get(personRec.id)!.item;
    expect(updatedPerson.tags).toContain(`entity:${store.find('周宁')!.slug}`);
    const updatedZig2 = vault.get(zig2.id)!.item;
    expect(updatedZig2.tags).toEqual(expect.arrayContaining([`entity:${store.find('Zig')!.slug}`, `entity:${fastify.slug}`]));

    const refreshedFastify = readFileSync(join(root, 'pages', `${fastify.slug}.md`), 'utf8');
    expect(refreshedFastify).toContain('〔精通〕');
    expect(refreshedFastify).toContain('Fastify 插件系统');

    const zigPage = entityPage(vault, all, store.find('Zig')!, { receipt: false });
    expect(zigPage.text).toContain('〔正在学〕');
    expect(zigPage.text).toContain('〔精通〕');
  });
});
