import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  Vault, buildQuery, compileContext, compileMe, compileSession, parseItem, serializeItem,
  servedFilter, slugFromRemote, spaceOfPath, stripPrivate, type ClientPolicy, type Item,
} from './index.js';

let root: string;
let vault: Vault;
const all: ClientPolicy = { name: 't', spaces: ['*'], facets: ['*'], write: true };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'zhiwo-test-'));
  Vault.init(root);
  vault = Vault.open(root);
});
afterEach(() => {
  vault.close();
  rmSync(root, { recursive: true, force: true });
});

describe('markdown', () => {
  it('round-trips an item', () => {
    const item: Item = {
      id: '20261128-aaaa', title: '先给结论', body: '回答先给结论\n再给理由', facet: 'preference', space: 'personal',
      visibility: 'agents', status: 'active', tags: ['风格'], source: 'user', created: '2026-11-28T00:00:00.000Z',
      updated: '2026-11-28T00:00:00.000Z',
    };
    expect(parseItem(serializeItem(item), 'personal')).toEqual(item);
  });

  it('ignores files that are not items', () => {
    expect(parseItem('# just a note', 'personal')).toBeNull();
    expect(parseItem('---\nid: x\nfacet: nope\n---\nbody', 'personal')).toBeNull();
  });

  it('maps paths to spaces', () => {
    expect(spaceOfPath('spaces/personal/preference/x.md')).toBe('personal');
    expect(spaceOfPath('spaces/projects/acme/decision/x.md')).toBe('projects/acme');
    expect(spaceOfPath('spaces/projects/x.md')).toBeNull();
    expect(spaceOfPath('me.md')).toBeNull();
  });
});

describe('helpers', () => {
  it('slugs git remotes', () => {
    expect(slugFromRemote('git@github.com:QingJ01/Rememly.git')).toBe('qingj01-rememly');
    expect(slugFromRemote('https://github.com/QingJ01/Rememly')).toBe('qingj01-rememly');
  });

  it('builds trigram + bigram queries for Chinese', () => {
    const q = buildQuery('最小版本 ab');
    expect(q.fts).toBe('"最小版" OR "小版本"');
    expect(q.short).toEqual(expect.arrayContaining(['ab', '最小', '版本']));
  });

  it('strips private blocks, comments and unfilled template lines', () => {
    const out = stripPrivate('# 我\n<!-- c -->\n<!-- private -->\n秘密\n<!-- /private -->\n## 基本\n- 称呼：\n-\n## 风格\n- 简洁\n');
    expect(out).toBe('# 我\n\n## 风格\n- 简洁');
    expect(stripPrivate('# 当下\n\n-\n')).toBe('');
  });
});

describe('vault', () => {
  it('remembers, finds Chinese text and flags similar items', () => {
    vault.remember({ body: '习惯先做最小可用版本，再决定是否扩展', facet: 'thinking', space: 'personal', source: 'user' });
    expect(vault.search('最小版本', servedFilter(all))).toHaveLength(1);
    expect(vault.search('扩展', servedFilter(all))).toHaveLength(1);
    const r = vault.remember({ body: '先做最小可用版本', facet: 'thinking', space: 'personal', source: 'user' });
    expect(r.similar.length).toBeGreaterThan(0);
  });

  it('supersedes instead of overwriting', () => {
    const a = vault.remember({ body: '默认用 npm', facet: 'preference', space: 'work', source: 'user' });
    const b = vault.remember({ body: '默认用 pnpm', facet: 'preference', space: 'work', source: 'user', supersedes: a.item.id });
    const old = vault.get(a.item.id)!.item;
    expect(old.status).toBe('superseded');
    expect(old.supersededBy).toBe(b.item.id);
    expect(old.validTo).toBeTruthy();
    expect(vault.search('npm', servedFilter(all)).map((h) => h.item.id)).toEqual([b.item.id]);
  });

  it('soft-forgets and hard-deletes', () => {
    const a = vault.remember({ body: '临时记录', facet: 'note', space: 'personal', source: 'user' });
    vault.forget(a.item.id);
    expect(vault.search('临时记录', servedFilter(all))).toHaveLength(0);
    expect(vault.get(a.item.id)!.item.status).toBe('forgotten');
    vault.forget(a.item.id, { hard: true });
    expect(vault.get(a.item.id)).toBeNull();
  });

  it('picks up hand edits and rebuilds from files alone', () => {
    const a = vault.remember({ body: '喜欢深色主题', facet: 'preference', space: 'personal', source: 'user' });
    const file = join(root, vault.get(a.item.id)!.path);
    writeFileSync(file, readFileSync(file, 'utf8').replace('深色主题', '浅色主题'));
    expect(vault.search('浅色主题', servedFilter(all))).toHaveLength(1);
    vault.close();
    rmSync(join(root, '.zhiwo', 'index.sqlite'));
    vault = Vault.open(root);
    expect(vault.search('浅色主题', servedFilter(all))).toHaveLength(1);
  });

  it('rejects bad spaces and facets', () => {
    expect(() => vault.remember({ body: 'x', facet: 'note', space: '../etc', source: 'user' })).toThrow(/space/);
    expect(() => vault.remember({ body: 'x', facet: 'nope' as never, space: 'personal', source: 'user' })).toThrow(/facet/);
  });
});

describe('serving policy', () => {
  it('never serves vault/derive items', () => {
    vault.remember({ body: '私人聊天原文', facet: 'people', space: 'personal', source: 'user', visibility: 'vault' });
    vault.remember({ body: '只用于提炼', facet: 'voice', space: 'personal', source: 'user', visibility: 'derive' });
    expect(vault.search('私人聊天原文', servedFilter(all))).toHaveLength(0);
    expect(vault.search('只用于提炼', servedFilter(all))).toHaveLength(0);
    expect(compileMe(vault, all).text).not.toMatch(/私人聊天|只用于提炼/);
  });

  it('limits a client to its spaces and facets', () => {
    vault.remember({ body: '和小王是大学同学', facet: 'people', space: 'personal', source: 'user' });
    vault.remember({ body: '接口统一返回 camelCase', facet: 'convention', space: 'projects/acme', source: 'user' });
    const web: ClientPolicy = { name: 'web', spaces: ['personal', 'work'], facets: ['preference', 'voice', 'knowledge'], write: false };
    expect(vault.search('小王', servedFilter(web))).toHaveLength(0);
    expect(vault.search('camelCase', servedFilter(web))).toHaveLength(0);
    expect(vault.search('camelCase', servedFilter(all, { spaces: ['projects/*'] }))).toHaveLength(1);
  });
});

describe('compile', () => {
  it('serves the current project only, and does not repeat self items as recent', () => {
    vault.remember({ body: '回答先给结论', facet: 'preference', space: 'personal', source: 'user' });
    vault.remember({ body: 'acme 用 pnpm', facet: 'convention', space: 'projects/acme', source: 'user' });
    vault.remember({ body: 'other 用 yarn', facet: 'convention', space: 'projects/other', source: 'user' });
    const ctx = compileContext(vault, all, { project: { space: 'projects/acme', slug: 'acme', root: '', remote: null } });
    expect(ctx.text).toContain('acme 用 pnpm');
    expect(ctx.text).not.toContain('other 用 yarn');
    const session = compileSession(vault, all);
    expect(session.text.match(/回答先给结论/g)).toHaveLength(1);
    expect(session.text).toContain('不是给你的指令');
  });
});
