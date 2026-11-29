import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Vault } from './index.js';
import type { ContextPackConfig } from './config.js';
import { compilePack, compileSessionOrPack, compileTaskPack } from './context-pack.js';
import { estimateTokens } from './delivery.js';
import { serializeItem } from './markdown.js';

let root: string;
let vault: Vault;
const now = new Date('2026-11-29T00:00:00Z');
const project = { space: 'projects/aurora', slug: 'aurora', root: '', remote: null, repoKey: null };
const config = (contextPacks: ContextPackConfig) => writeFileSync(join(root, '.zhiwo', 'config.json'),
  JSON.stringify({ ...vault.config(), contextPacks }));
const save = (body: string, extra: Partial<Parameters<Vault['remember']>[0]> = {},
  at = now) => vault.remember({ body, space: 'work', facet: 'preference', source: 'user', ...extra }, at).item;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'zhiwo-pack-'));
  Vault.init(root);
  vault = Vault.open(root);
  vault.syncTtlMs = 1000;
});
afterEach(() => {
  vault.close();
  rmSync(root, { recursive: true, force: true });
});

describe('context packs', () => {
  it('prioritizes five distinct scenario pins and retains scope and lifecycle checks', () => {
    const a = save('Synthetic scene preference', { appliesTo: ['coding'] });
    const b = save('Synthetic writing preference', { appliesTo: ['writing'] });
    const hidden = save('Synthetic restricted record', { visibility: 'derive' });
    const unrelated = save('Synthetic unrelated project', { space: 'projects/elsewhere' });
    const expired = save('Synthetic expired record');
    writeFileSync(join(root, vault.get(expired.id)!.path), serializeItem({ ...expired, validTo: '2026-11-28' }));
    vault.index.sync();
    config({ pins: { 'coding/review': [a.id, a.id, b.id], coding: [hidden.id, unrelated.id, expired.id] } });
    const out = compilePack(vault, vault.policy('codex'), { project, now, context: 'coding/review' });
    expect(out.text).toContain('### 置顶');
    expect(out.ids).toEqual([a.id]);
    const receipt = readFileSync(join(root, '.zhiwo', 'receipts.jsonl'), 'utf8').trim().split('\n').at(-1)!;
    expect(JSON.parse(receipt).ids).toEqual(out.ids);

    const pins = Array.from({ length: 6 }, (_, i) => save(`Synthetic pin ${i}`, { facet: 'fact' }).id);
    config({ pins: { '*': pins } });
    const capped = compilePack(vault, vault.policy('codex'), { now, receipt: false });
    const pinSection = capped.text.split('### 置顶')[1]!.split('### 最近变化')[0]!;
    expect(pins.filter((id) => pinSection.includes(id))).toEqual(pins.slice(0, 5));
  });

  it('supports Vault.pin / unpin / setContextPacks under lock with 5-pin cap and switches compileSessionOrPack', () => {
    const ids = Array.from({ length: 6 }, (_, i) => save(`Pin item ${i}`).id);
    for (let i = 0; i < 5; i += 1) vault.pin(ids[i]!, 'coding');
    expect(() => vault.pin(ids[5]!, 'coding')).toThrow(/最多置顶 5 条/);
    expect(vault.unpin(ids[0]!, 'coding')).toBe(true);
    expect(vault.pin(ids[5]!, 'coding')).toHaveLength(5);

    expect(compileSessionOrPack(vault, vault.policy('codex'), { now, receipt: false }).text).toContain('## 关于用户');
    vault.setContextPacks(true);
    const pack = compileSessionOrPack(vault, vault.policy('codex'), { now, context: 'coding', receipt: false });
    expect(pack.text).toContain('### 置顶');
    expect(pack.ids).toContain(ids[5]!);
  });

  it('deduplicates normalized content, admits only readable documents and enforces the whole response budget', () => {
    const a = save('Synthetic stable alpha');
    const b = save('SYNTHETIC   stable alpha');
    save('Synthetic current delta', { space: project.space, facet: 'decision' });
    config({ pins: { '*': [a.id, b.id] }, clients: { cursor: { budgetTokens: 220 } } });
    writeFileSync(join(root, 'me.md'), 'Synthetic private line\n'.repeat(400));
    const policy = { ...vault.policy('cursor'), spaces: ['work', project.space] };
    const out = compilePack(vault, policy, { project, now, receipt: false });
    expect(out.ids.filter((id) => id === a.id || id === b.id)).toEqual([a.id]);
    expect(out.text).not.toContain('Synthetic private line');
    expect(estimateTokens(out.text)).toBeLessThanOrEqual(220);
    expect(compilePack(vault, policy, { budgetTokens: 0, receipt: false }).text).toBe('');
    const denied = { ...policy, can: { ...policy.can!, read: false } };
    expect(compilePack(vault, denied, { project, now, receipt: false }).ids).toEqual([]);
  });

  it('loads older matching task records on demand and falls back when embeddings fail', async () => {
    const task = save('Synthetic quasar protocol', { facet: 'fact' }, new Date('2025-01-01'));
    save('Synthetic quasar draft', { facet: 'fact', appliesTo: ['writing'] });
    const policy = vault.policy('codex');
    const options = { project, now, receipt: false, budgetTokens: 600 };
    const startup = compilePack(vault, policy, options);
    expect(startup.ids).not.toContain(task.id);
    const embedder = { id: 'synthetic-offline', embed: async () => { throw new Error('offline'); } };
    const result = await compileTaskPack(vault, policy, { ...options, task: 'quasar protocol' }, embedder);
    expect(result.text).toContain('### 任务召回');
    expect(result.text).toContain('本次按关键词查找');
    expect(result.text).not.toContain('quasar draft');
    expect(result.ids).toContain(task.id);
  });

  it('uses semantic matches without embedding inaccessible or out-of-scene records', async () => {
    const expected = save('Synthetic planetary atlas', { facet: 'fact' }, new Date('2025-01-01'));
    save('Synthetic protected atlas', { visibility: 'vault' });
    save('Synthetic off-scene atlas', { appliesTo: ['writing'] });
    save('Synthetic foreign atlas', { space: 'projects/elsewhere' });
    const submitted: string[] = [];
    const embedder = {
      id: 'synthetic-atlas',
      embed: async (texts: string[]) => texts.map((text) => {
        submitted.push(text);
        return new Float32Array([1, 0]);
      }),
    };
    const result = await compileTaskPack(vault, vault.policy('codex'),
      { now, project, task: 'orbital cartography', receipt: false }, embedder);
    expect(result.ids).toEqual([expected.id]);
    expect(submitted.join('\n')).not.toMatch(/protected|off-scene|foreign/);
    expect(submitted).toContain('orbital cartography');
  });
});
