/// <reference types="vitest" />
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EntityStore, Vault, recall } from './index.js';

let root: string;
let vault: Vault;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'zhiwo-recall-')); Vault.init(root); vault = Vault.open(root); });
afterEach(() => { vault.close(); rmSync(root, { recursive: true, force: true }); });

describe('recall()', () => {
  it('finds records under another name of an entity the query mentions, and writes one receipt', async () => {
    new EntityStore(vault).save({ name: '王磊', kind: 'person', aliases: ['老王'] });
    const a = vault.remember({ body: '老王 负责后端评审', facet: 'people', space: 'personal', source: 'user' });
    const d = await recall(vault, vault.policy('cli'), '王磊 评审', { embedder: null });
    expect(d.items.map((i) => i.id)).toContain(a.item.id);
    expect(d.query).toBe('王磊 评审');
    expect(d.pending).toBe(0);
  });

  it('an empty query delivers nothing and writes no receipt', async () => {
    const d = await recall(vault, vault.policy('cli'), '   ', { embedder: null });
    expect(d.items).toEqual([]);
  });

  it('honours the policy: a client without the space sees nothing', async () => {
    vault.remember({ body: '只在个人空间的偏好：喝美式', facet: 'preference', space: 'personal', source: 'user' });
    const policy = { ...vault.policy('cli'), spaces: ['projects/*'] };
    expect((await recall(vault, policy, '美式', { embedder: null })).items).toEqual([]);
  });
});

describe('canonical recall and its rules', () => {
  it('parseAsOf: a bare date means the end of that day; junk is null', async () => {
    const { parseAsOf } = await import('./time.js');
    expect(parseAsOf('2026-03-01')!.toISOString()).toBe('2026-03-01T23:59:59.000Z');
    expect(parseAsOf('2026-03-01T08:00:00Z')!.toISOString()).toBe('2026-03-01T08:00:00.000Z');
    expect(parseAsOf('不是日期')).toBeNull();
  });

  it('defaultSpaceFor: project facets go to the project, the rest to personal', async () => {
    const { defaultSpaceFor, projectFromSlug } = await import('./project.js');
    const p = projectFromSlug('acme-api');
    expect(p.space).toBe('projects/acme-api');
    expect(defaultSpaceFor('decision', p)).toBe('projects/acme-api');
    expect(defaultSpaceFor('preference', p)).toBe('personal');
    expect(defaultSpaceFor('decision', null)).toBe('personal');
  });

  it('policyCoversSpace: star, exact and prefix patterns', async () => {
    const { policyCoversSpace } = await import('./delivery.js');
    const pol = (spaces: string[]) => ({ name: 'x', spaces, facets: ['*'] }) as never;
    expect(policyCoversSpace(pol(['*']), 'projects/a')).toBe(true);
    expect(policyCoversSpace(pol(['projects/*']), 'projects/a')).toBe(true);
    expect(policyCoversSpace(pol(['projects/*']), 'personal')).toBe(false);
    expect(policyCoversSpace(pol(['personal']), 'personal')).toBe(true);
  });
});
