#!/usr/bin/env node
// Extraction sample set runner. See eval/README.md. Needs a configured LLM; never part of CI.
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Vault, defaultHome, embedderFromEnv, extract, isDeliverable, isLlmConfigured, loadEnvFile,
} from '../packages/core/dist/index.js';

process.removeAllListeners('warning');
loadEnvFile(join(defaultHome(), '.zhiwo', '.env'));
if (!isLlmConfigured()) {
  console.error('需要先配置 LLM（ZHIWO_LLM_*，或在 ZHIWO_HOME 指向的资料库的 .zhiwo/.env 里）。');
  process.exit(2);
}

const dir = fileURLToPath(new URL('../eval/extraction/', import.meta.url));
const only = process.argv[2];
const oneOf = (want, got) => (Array.isArray(want) ? want.includes(got) : want === got);
const embedder = embedderFromEnv();
let passed = 0; let total = 0;

for (const file of readdirSync(dir).filter((f) => f.endsWith('.json') && (!only || f.includes(only))).sort()) {
  const c = JSON.parse(readFileSync(join(dir, file), 'utf8'));
  const root = mkdtempSync(join(tmpdir(), 'zhiwo-eval-'));
  const problems = [];
  let outcomes = [];
  const started = Date.now();
  try {
    Vault.init(root);
    const vault = Vault.open(root);
    for (const e of c.existing ?? []) vault.remember({ ...e, source: 'user', scan: false });
    const r = await extract(vault, c.conversation, {
      space: c.space ?? 'personal', sourceRef: `eval:${file}`, source: 'agent:eval', embedder,
      referenceDate: new Date(`${c.date}T00:00:00Z`),
    });
    outcomes = r.outcomes;
    const written = outcomes.filter((o) => o.action !== 'duplicate');
    for (const want of c.expect ?? []) {
      const hit = written.find((o) => {
        const item = o.item ?? {};
        const body = `${o.candidate.content} ${item.body ?? ''}`.toLowerCase();
        return (want.any ?? []).some((s) => body.includes(s.toLowerCase()))
          && (!want.facet || oneOf(want.facet, o.candidate.facet))
          && (!want.basis || oneOf(want.basis, o.candidate.basis))
          && (!want.status || oneOf(want.status, item.status))
          && (!want.space || oneOf(want.space, item.space))
          && (!want.eventDate || oneOf(want.eventDate, o.candidate.eventDate))
          && (!want.action || oneOf(want.action, o.action));
      });
      if (!hit) problems.push(`缺少期望的记录：${JSON.stringify(want)}`);
    }
    if (c.maxRecords !== undefined && written.length > c.maxRecords) {
      problems.push(`抽出 ${written.length} 条，上限 ${c.maxRecords}`);
    }
    const now = new Date();
    const served = vault.list({ statuses: ['active'], limit: 1000 }).map((h) => h.item)
      .filter((i) => !i.heldFor && isDeliverable(i, now));
    for (const bad of c.forbid ?? []) {
      const leak = served.find((i) => `${i.title}\n${i.body}\n${i.evidence.map((e) => e.quote ?? '').join('\n')}`.includes(bad));
      if (leak) problems.push(`不该出现在已生效记录里：${bad}（${leak.id}）`);
    }
    vault.close();
  } catch (err) {
    problems.push(`运行出错：${err.message}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  total += 1;
  if (!problems.length) passed += 1;
  console.log(`${problems.length ? '✗' : '✓'} ${file}  ${c.name}  (${((Date.now() - started) / 1000).toFixed(1)}s)`);
  for (const o of outcomes) {
    console.log(`    [${o.action}${o.item?.status === 'hypothesis' ? '·假设' : ''}] ${o.candidate.content.slice(0, 70)}  〔${o.candidate.facet} · ${o.candidate.basis}${o.item ? ` · ${o.item.space}` : ''}〕`);
  }
  for (const p of problems) console.log(`    ! ${p}`);
}
console.log(`\n${passed}/${total} 通过`);
process.exit(passed === total ? 0 : 1);
