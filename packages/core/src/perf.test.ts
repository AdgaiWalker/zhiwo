import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Vault } from './index.js';

/**
 * Scale targets from plan step 1 (M6). Slow (~40 s locally), so only run when
 * ZHIWO_PERF=1 — CI does, in a separate step. Thresholds leave room for slower
 * CI machines; the local measurements are in the comments.
 */
describe.skipIf(!process.env.ZHIWO_PERF)('10,000 records', () => {
  it('batch-writes them and still starts a session quickly', async () => {
    const root = mkdtempSync(join(tmpdir(), 'zhiwo-perf-'));
    try {
      Vault.init(root);
      const v = Vault.open(root);
      const facets = ['preference', 'voice', 'thinking', 'behavior', 'knowledge', 'fact', 'decision', 'note'] as const;
      const topics = ['回答', '写作', '测试', '部署', '阅读', '跑步', '开会', '读书'];
      let t = performance.now();
      // Ten batches of 1,000, letting the event loop run in between. Everything here is synchronous, and the
      // test runner gives up on a worker that does not answer for 60 s — one batch of 10,000 takes about that
      // long on a slow CI machine, which failed the run although the test had passed.
      for (let start = 0; start < 10_000; start += 1000) {
        v.batch(() => {
          for (let i = start; i < start + 1000; i += 1) {
            v.remember({ body: `记录 ${i}：${topics[i % 8]}相关的说明 ${(i * 7919) % 100_003}`, facet: facets[i % 8]!, space: i % 3 ? 'personal' : 'work', source: 'user' });
          }
        });
        await new Promise((r) => { setImmediate(r); });
      }
      const writeS = (performance.now() - t) / 1000;
      v.close();
      expect(writeS).toBeLessThan(120); // local: 38 s

      const bin = fileURLToPath(new URL('../../cli/dist/bin.js', import.meta.url));
      t = performance.now();
      const out = execFileSync(process.execPath, [bin, 'hook', 'session-start', '--client', 'claude-code', '--home', root], { input: '{}', encoding: 'utf8' });
      const hookMs = performance.now() - t;
      expect(out).toContain('additionalContext');
      expect(hookMs).toBeLessThan(2000); // local: 300 ms
      console.log(`10k: batch write ${writeS.toFixed(1)} s, session-start hook ${hookMs.toFixed(0)} ms`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 300_000);
});
