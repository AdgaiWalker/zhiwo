/// <reference types="vitest" />
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Vault, compileJournalDay, listJournalDays, writeJournalViews, type ClientPolicy } from './index.js';
import { refreshJournalForItems } from './journal.js';

let root: string;
let vault: Vault;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'zhiwo-journal-'));
  Vault.init(root);
  vault = Vault.open(root);
});
afterEach(() => {
  vault.close();
  rmSync(root, { recursive: true, force: true });
});

const all: ClientPolicy = { name: 't', spaces: ['*'], facets: ['*'], write: true };

describe('L1 journal views', () => {
  it('lists and compiles episodes and dated decisions through deliver(), respecting policy and visibility', () => {
    vault.remember({
      title: '团队架构评审',
      body: '和架构组完成网关切换演练',
      facet: 'fact',
      kind: 'episode',
      eventDate: '2026-05-10',
      space: 'work',
      source: 'user',
    });
    vault.remember({
      title: '决定改用 PostgreSQL',
      body: '评估后决定新服务主库统一用 PostgreSQL',
      facet: 'decision',
      kind: 'fact',
      eventDate: '2026-05-10',
      space: 'projects/api',
      source: 'user',
    });
    // Undated fact should not appear in L1 journal
    vault.remember({
      body: '日常习惯早起喝水',
      facet: 'behavior',
      kind: 'trait',
      space: 'personal',
      source: 'user',
    });
    // Vault-only or held episodes must never be delivered into journal output
    vault.remember({
      body: '仅归档的私密就诊经历',
      facet: 'fact',
      kind: 'episode',
      eventDate: '2026-05-10',
      visibility: 'vault',
      space: 'personal',
      source: 'user',
    });
    vault.remember({
      body: '待放行的经历',
      facet: 'fact',
      kind: 'episode',
      eventDate: '2026-05-10',
      space: 'work',
      source: 'agent:untrusted',
      heldFor: 'untrusted-client:x',
    });

    const days = listJournalDays(vault, all);
    expect(days).toHaveLength(1);
    expect(days[0]).toMatchObject({
      date: '2026-05-10',
      count: 2,
      episodes: 1,
      decisions: 1,
      spaces: ['projects/api', 'work'],
    });
    expect(days[0]!.titles).toEqual(expect.arrayContaining(['团队架构评审', '决定改用 PostgreSQL']));

    const compiled = compileJournalDay(vault, all, '2026-05-10', { receipt: false });
    expect(compiled.items).toHaveLength(2);
    expect(compiled.text).toContain('# 2026-05-10 经历与决定');
    expect(compiled.text).toContain('## work');
    expect(compiled.text).toContain('## projects/api');
    expect(compiled.text).toContain('[经历]');
    expect(compiled.text).toContain('[决定]');
    expect(compiled.text).not.toContain('仅归档的私密就诊经历');
    expect(compiled.text).not.toContain('待放行的经历');

    const workOnly: ClientPolicy = { name: 'work-only', spaces: ['work'], facets: ['*'], write: false };
    const filtered = compileJournalDay(vault, workOnly, '2026-05-10', { receipt: false });
    expect(filtered.items).toHaveLength(1);
    expect(filtered.text).toContain('网关切换演练');
    expect(filtered.text).not.toContain('PostgreSQL');
  });

  it('writes derived journal/yyyy/mm/dd.md files and refreshes existing journal days incrementally', () => {
    const first = vault.remember({
      body: '上线新版客户端并收集首批反馈',
      facet: 'fact',
      kind: 'episode',
      eventDate: '2026-06-01',
      space: 'projects/app',
      source: 'user',
    });

    // Before journal/ exists, incremental refresh is a no-op so opted-out vaults stay clean.
    expect(refreshJournalForItems(vault, [first.item])).toEqual([]);
    expect(existsSync(join(root, 'journal'))).toBe(false);

    const written = writeJournalViews(vault, { date: '2026-06-01' });
    expect(written.days).toBe(1);
    const mdFile = join(root, 'journal', '2026', '06', '01.md');
    expect(written.written).toEqual([mdFile]);
    expect(readFileSync(mdFile, 'utf8')).toContain('会被覆盖；记录真值在 spaces/ 下');
    expect(readFileSync(mdFile, 'utf8')).toContain('上线新版客户端');

    const second = vault.remember({
      body: '决定本周冻结新特性，专注修稳定性',
      facet: 'decision',
      kind: 'fact',
      eventDate: '2026-06-01',
      space: 'work',
      source: 'user',
    });
    const refreshed = refreshJournalForItems(vault, [second.item]);
    expect(refreshed).toEqual([mdFile]);
    expect(readFileSync(mdFile, 'utf8')).toContain('冻结新特性');
  });
});
