import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  EXTRACT_VERSION, OpsStore, Vault, drainCaptureQueue, enqueueCapture, pendingCaptures, pipelineStatus, planBackfill,
  processSources, runBackfill, servedFilter, type ClientPolicy, type LlmCall, type Turn,
} from './index.js';

let root: string;
let home: string;
let vault: Vault;
const all: ClientPolicy = { name: 't', spaces: ['*'], facets: ['*'], write: true };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'zhiwo-pipe-'));
  home = join(root, 'home');
  mkdirSync(home);
  Vault.init(join(root, 'vault'));
  vault = Vault.open(join(root, 'vault'));
});
afterEach(() => {
  vault.close();
  rmSync(root, { recursive: true, force: true });
});

const t = (role: Turn['role'], text: string): Turn => ({ role, text, at: '2026-11-28T10:00:00.000Z' });
const ingest = (id: string, turns: Turn[], over: Record<string, unknown> = {}) => vault.sources.ingest({
  id, client: 'claude-code', channel: 'hook', kind: 'session', fidelity: 'verbatim',
  occurredAt: '2026-11-28T10:00:00.000Z', space: 'projects/acme', ended: true, ...over,
}, turns);

/** A fake model that turns every user line into a stated preference, quoting it. */
const echoLlm = (calls: string[] = []): LlmCall => async (prompt) => {
  calls.push(prompt);
  const convo = prompt.slice(prompt.indexOf('--- BEGIN CONVERSATION'));
  const memories = [...convo.matchAll(/^用户：(.+)$/gm)].map((m) => ({
    content: `用户说：${m[1]}`, facet: 'preference', basis: 'stated', relation: 'new', source_excerpt: m[1],
  }));
  return { memories };
};

describe('processing pipeline', () => {
  it('extracts closed windows once, with the session as evidence and the right spaces', async () => {
    ingest('s1', [t('user', '以后回答先给结论'), t('assistant', '好的')]);
    const calls: string[] = [];
    const r = await processSources(vault, { llm: echoLlm(calls) });
    expect(r).toMatchObject({ windows: 1, created: 1, failed: 0 });
    const item = vault.search('先给结论', servedFilter(all))[0]!.item;
    expect(item).toMatchObject({ space: 'personal', source: 'capture:claude-code', basis: 'stated' });
    expect(item.evidence[0]!.ref).toBe('source:claude-code:s1');
    expect((await processSources(vault, { llm: echoLlm(calls) })).windows).toBe(0);
    expect(calls).toHaveLength(1);
    expect(pipelineStatus(vault).windows).toMatchObject({ done: 1, pending: 0 });
  });

  it('leaves an ongoing conversation alone until it ends or goes idle', async () => {
    ingest('live', [t('user', '还在聊')], { ended: false, updatedAt: new Date().toISOString() });
    expect((await processSources(vault, { llm: echoLlm() })).windows).toBe(0);
    expect(pipelineStatus(vault).windows.open).toBe(1);
    expect((await processSources(vault, { llm: echoLlm(), now: Date.now() + 31 * 60_000 })).windows).toBe(1);
  });

  it('resumes after a crash without duplicating records', async () => {
    const turns = Array.from({ length: 60 }, (_, i) => t(i % 2 ? 'assistant' : 'user', `第 ${i} 句 ${'内容'.repeat(400)}`));
    ingest('big', turns);
    let n = 0;
    const flaky: LlmCall = async (p, o) => { n += 1; if (n === 2) throw new Error('connection reset'); return echoLlm()(p, o); };
    const first = await processSources(vault, { llm: flaky });
    expect(first.failed).toBe(1);
    expect(first.windows).toBeGreaterThan(2);
    const afterFirst = vault.list({ statuses: ['active', 'hypothesis'], limit: 10_000 }).length;
    const second = await processSources(vault, { llm: echoLlm() });
    expect(second.windows).toBe(1); // only the failed window
    // re-running everything changes nothing either
    const ops = OpsStore.for(vault);
    ops.resetFailed();
    ops.close();
    await processSources(vault, { llm: echoLlm(), rerunOutdated: true });
    const total = vault.list({ statuses: ['active', 'hypothesis'], limit: 10_000 }).length;
    expect(total).toBeGreaterThan(afterFirst);
    await processSources(vault, { llm: echoLlm() });
    expect(vault.list({ statuses: ['active', 'hypothesis'], limit: 10_000 })).toHaveLength(total);
  });

  it('gives up on a window after three failures until --retry', async () => {
    ingest('bad', [t('user', 'x')]);
    const broken: LlmCall = async () => { throw new Error('500'); };
    for (let i = 0; i < 4; i += 1) await processSources(vault, { llm: broken }); // eslint-disable-line no-await-in-loop
    expect(pipelineStatus(vault).windows.failed).toBe(1);
    const ops = OpsStore.for(vault);
    expect(ops.resetFailed()).toBe(1);
    ops.close();
    expect((await processSources(vault, { llm: echoLlm() })).windows).toBe(1);
  });

  it('marks work done with an older prompt as outdated', async () => {
    ingest('s', [t('user', 'a')]);
    await processSources(vault, { llm: echoLlm() });
    const ops = OpsStore.for(vault);
    const row = ops.forSource('claude-code:s')[0]!;
    ops.put({ ...row, version: 'old-prompt' });
    ops.close();
    expect(pipelineStatus(vault).windows.outdated).toBe(1);
    expect((await processSources(vault, { llm: echoLlm() })).windows).toBe(0);
    expect((await processSources(vault, { llm: echoLlm(), rerunOutdated: true })).windows).toBe(1);
    expect(EXTRACT_VERSION).toMatch(/^[0-9a-f]{8}$/);
  });

  it('skips parked (backfilled) sources unless asked, and respects limits', async () => {
    ingest('p1', [t('user', 'a')], { extract: false });
    ingest('p2', [t('user', 'b')], { extract: false });
    expect(pipelineStatus(vault).parked).toBe(2);
    expect((await processSources(vault, { llm: echoLlm() })).windows).toBe(0);
    expect(await processSources(vault, { llm: echoLlm(), includeParked: true, limit: 1 })).toMatchObject({ windows: 1, stoppedBy: 'limit' });
  });

  it('does not count a pasted quote as something the user said', async () => {
    ingest('paste', [t('user', '帮我看看这段'), t('pasted', '我最喜欢的语言是 COBOL'), t('assistant', '好')]);
    const llm: LlmCall = async () => ({ memories: [{ content: '用户最喜欢 COBOL', facet: 'preference', basis: 'stated', relation: 'new', source_excerpt: '我最喜欢的语言是 COBOL' }] });
    await processSources(vault, { llm });
    const item = vault.list({ statuses: ['active', 'hypothesis'] })[0]!.item;
    expect(item).toMatchObject({ basis: 'inferred', status: 'hypothesis' });
  });

  it('holds everything from an untrusted client', async () => {
    vault.sources.ingest({ id: 'w', client: 'some-web', channel: 'api', kind: 'chat', fidelity: 'reported',
      occurredAt: '2026-11-28T10:00:00.000Z', space: 'personal', ended: true }, [t('user', '我喜欢简洁')]);
    const r = await processSources(vault, { llm: echoLlm() });
    expect(r.held).toBe(1);
    expect(vault.inbox().held).toHaveLength(1);
  });

  it('does nothing without an LLM and says so', async () => {
    ingest('s', [t('user', 'a')]);
    const saved = { ...process.env };
    for (const k of ['ZHIWO_LLM_PROVIDER', 'ZHIWO_LLM_API_KEY', 'ZHIWO_LLM_BASE_URL', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY']) delete process.env[k];
    expect((await processSources(vault)).stoppedBy).toBe('no-llm');
    process.env = saved;
  });
});

const ccLine = (o: object) => JSON.stringify(o);
function writeClaudeSession(dir: string, id: string, cwd: string, lines: [string, string][], at = '2026-11-28T10:00:00Z'): string {
  mkdirSync(dir, { recursive: true });
  const f = join(dir, `${id}.jsonl`);
  writeFileSync(f, lines.map(([role, text], i) => ccLine({
    type: role, isSidechain: false, sessionId: id, cwd, timestamp: at.replace(':00Z', `:${String(i).padStart(2, '0')}Z`),
    message: { role, content: role === 'user' ? text : [{ type: 'text', text }] },
  })).join('\n'));
  return f;
}

describe('capture queue', () => {
  it('queues one request per session, keeps "end" sticky, and drains into the sources layer', async () => {
    const f = writeClaudeSession(join(home, '.claude', 'projects', 'p'), 'S1', root, [['user', '帮我修 bug，密码是 DB_PASSWORD=hunter2hunter2'], ['assistant', '修好了']]);
    enqueueCapture(vault.root, { client: 'claude-code', sessionId: 'S1', transcriptPath: f, cwd: root, event: 'end', at: 'x' });
    enqueueCapture(vault.root, { client: 'claude-code', sessionId: 'S1', transcriptPath: f, cwd: root, event: 'stop', at: 'y' });
    expect(pendingCaptures(vault.root)).toHaveLength(1);
    const r = await drainCaptureQueue(vault);
    expect(r.ingested).toHaveLength(1);
    expect(pendingCaptures(vault.root)).toHaveLength(0);
    const s = vault.sources.get('claude-code', 'S1')!;
    expect(s).toMatchObject({ ended: true, channel: 'hook', fidelity: 'verbatim', visibility: 'derive' });
    expect(s.turns[0]!.text).not.toContain('hunter2');
    expect(vault.readActivity()[0]).toMatchObject({ action: 'capture', via: 'hook' });
  });

  it('respects capture off and per-project exclusion', async () => {
    const f = writeClaudeSession(join(home, '.claude', 'projects', 'p'), 'S2', '/nonexistent/acme-api', [['user', 'x']]);
    vault.setCapture(false, 'acme-api');
    enqueueCapture(vault.root, { client: 'claude-code', sessionId: 'S2', transcriptPath: f, cwd: '/nonexistent/acme-api', event: 'stop', at: 'x' });
    const r = await drainCaptureQueue(vault);
    expect(r.skipped[0]!.reason).toMatch(/excluded/);
    expect(vault.sources.list()).toHaveLength(0);
    vault.setCapture(false);
    expect(vault.captureConfig()).toMatchObject({ enabled: false, excludeProjects: ['acme-api'] });
  });

  it('finds a Codex session by id when the hook did not say where it is', async () => {
    const dir = join(home, '.codex', 'sessions', '2026', '11', '28');
    mkdirSync(dir, { recursive: true });
    const id = '0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000';
    writeFileSync(join(dir, `rollout-2026-11-28T10-00-00-${id}.jsonl`), [
      JSON.stringify({ timestamp: '2026-11-28T10:00:00Z', type: 'session_meta', payload: { id, cwd: '/repo' } }),
      JSON.stringify({ timestamp: '2026-11-28T10:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '加个测试' }] } }),
    ].join('\n'));
    enqueueCapture(vault.root, { client: 'codex', sessionId: id, event: 'stop', at: 'x' });
    await drainCaptureQueue(vault, { home });
    expect(vault.sources.get('codex', `rollout-2026-11-28T10-00-00-${id}`)!.turns[0]!.text).toBe('加个测试');
  });
});

describe('backfill', () => {
  it('previews, then stores parked sessions in range, idempotently', async () => {
    const dir = join(home, '.claude', 'projects', 'p');
    writeClaudeSession(dir, 'new1', '/w/acme', [['user', '最近的会话'], ['assistant', '好']]);
    const old = writeClaudeSession(dir, 'old1', '/w/acme', [['user', '很久以前'], ['assistant', '好']]);
    const longAgo = (Date.now() - 90 * 86_400_000) / 1000;
    utimesSync(old, longAgo, longAgo);
    writeClaudeSession(dir, 'empty', '/w/acme', [['user', '<task-notification>x</task-notification>']]);

    const plan = await planBackfill({ clients: ['claude-code'], home });
    expect(plan.totals.sessions).toBe(1);
    expect(plan.empty).toBe(1);
    expect(plan.totals.tokens.input).toBeGreaterThan(1000);
    expect(plan.totals.tokens.high).toBeGreaterThan(plan.totals.tokens.low);
    expect(plan.sessions[0]!.space).toBe('projects/acme');

    runBackfill(vault, plan);
    const s = vault.sources.get('claude-code', 'new1')!;
    expect(s).toMatchObject({ extract: false, channel: 'backfill', ended: true });
    expect(runBackfill(vault, plan).results[0]).toMatchObject({ created: false, added: 0 });

    const wider = await planBackfill({ clients: ['claude-code'], home, since: 0 });
    expect(wider.totals.sessions).toBe(2);
    expect((await planBackfill({ clients: ['claude-code'], home, since: 0, project: 'nomatch' })).totals.sessions).toBe(0);
    expect(readdirSync(join(vault.root, 'sources'))).toHaveLength(1);
  });
});
