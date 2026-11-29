import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Vault, enqueueCapture } from '@zhiwo/core';
import { createAppApi, dispatchAppAction, type AppRuntimeHooks } from './index.js';

let tmp: string;
let home: string;
let vaultDir: string;
let appPrefs: Record<string, unknown>;
let hooks: AppRuntimeHooks;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'zhiwo-app-api-'));
  home = join(tmp, 'home');
  vaultDir = join(tmp, 'vault');
  mkdirSync(home, { recursive: true });
  Vault.init(vaultDir);
  appPrefs = {};
  hooks = {
    vaultRoot: () => vaultDir,
    homeDir: () => home,
    launch: () => ({ node: process.execPath, bin: '/opt/zhiwo/bin.js', home: vaultDir }),
    appPrefs: () => ({ ...appPrefs }),
    saveAppPrefs: (patch) => {
      appPrefs = { ...appPrefs, ...patch };
      return { ...appPrefs };
    },
  };
});

afterEach(() => {
  delete process.env.ZHIWO_LLM_PROVIDER;
  delete process.env.ZHIWO_LLM_API_KEY;
  delete process.env.ZHIWO_LLM_BASE_URL;
  delete process.env.ZHIWO_LLM_MODEL;
  delete process.env.ZHIWO_EMBED_API_KEY;
  delete process.env.ZHIWO_EMBED_BASE_URL;
  delete process.env.ZHIWO_EMBED_MODEL;
  rmSync(tmp, { recursive: true, force: true });
});

describe('@zhiwo/app-api', () => {
  it('drives pulse, 6-in-1 governance, now.md proposal diff, and observability remediation', async () => {
    const api = createAppApi(hooks);
    const v = Vault.open(vaultDir);
    let heldId = '';
    try {
      const held = v.remember({ body: '网页端想写进来的喜好', facet: 'preference', space: 'personal', source: 'agent:web', heldFor: 'untrusted-client:web' }).item;
      heldId = held.id;
      v.remember({ body: '接口统一用 camelCase', facet: 'convention', space: 'work', source: 'user' });
      v.remember({ body: '接口统一用 camelCase!', facet: 'convention', space: 'work', source: 'user' });
      enqueueCapture(vaultDir, {
        client: 'cursor', sessionId: 'bad-sess', transcriptPath: join(tmp, 'missing.jsonl'), event: 'stop', at: new Date().toISOString(),
      });
    } finally {
      v.close();
    }

    const pulse = await api.getPulse();
    expect(pulse.vaultExists).toBe(true);
    expect(pulse.pendingCount).toBeGreaterThanOrEqual(2);
    expect(pulse.queuePending).toBe(1);

    await api.actGovernance({ action: 'now-propose' });
    const gov = await api.getGovernance();
    expect(gov.inbox.held.map((i) => i.id)).toContain(heldId);
    expect(gov.duplicates).toHaveLength(1);
    expect(gov.proposedNow).toContain('camelCase');

    await api.actGovernance({ action: 'confirm', id: heldId });
    await api.actGovernance({ action: 'compact-all' });
    await api.actGovernance({ action: 'now-apply' });

    const gov2 = await api.getGovernance();
    expect(gov2.inbox.held).toHaveLength(0);
    expect(gov2.duplicates).toHaveLength(0);
    expect(readFileSync(join(vaultDir, 'now.md'), 'utf8')).toContain('camelCase');

    // Observability + receipt remediation
    await api.previewAgentContext({ client: 'cursor', usePack: true });
    const v2 = Vault.open(vaultDir);
    try {
      v2.receipt({ client: 'cursor', tool: 'recall', query: '测试', ids: [heldId] });
    } finally {
      v2.close();
    }
    const obs = await api.getObservability({ securityOnly: false });
    expect(obs.readsByClient.some((r) => r.client === 'cursor')).toBe(true);
    expect(obs.activity.length).toBeGreaterThan(0);

    await api.remediateReceipt({ mode: 'vault', itemId: heldId });
    const detail = await api.getMemoryDetail(heldId);
    expect(detail.item.visibility).toBe('vault');
    expect(api.exportObservabilityLogs({ kind: 'activity', format: 'csv' })).toContain('ts,action,actor');
  });

  it('manages memories, --as-of snapshot, undo, docs, entities, voice, and skills', async () => {
    const api = createAppApi(hooks);
    const vOld = Vault.open(vaultDir);
    let oldId = '';
    try {
      oldId = vOld.remember({ body: '第一版记录内容：使用 ESLint', facet: 'convention', space: 'work', source: 'user' }, new Date('2026-01-10T10:00:00Z')).item.id;
    } finally {
      vOld.close();
    }
    const updated = await dispatchAppAction(api, 'updateMemory', { id: oldId, body: '第二版记录内容：改用 Biome' }) as { rev: number };
    expect(updated.rev).toBe(2);

    const byOld = await api.queryMemories({ query: 'ESLint', asOf: '2026-03-01' });
    expect(byOld.items.some((i) => i.body.includes('ESLint'))).toBe(true);

    const restored = await api.undoMemory({ id: oldId });
    expect(restored.body).toContain('ESLint');

    await api.saveDoc({ name: 'me', content: '# 关于我\n\n我是工程师\n' });
    expect(readFileSync(join(vaultDir, 'me.md'), 'utf8')).toContain('我是工程师');

    const ent = await api.saveEntity({ name: '知我', kind: 'project', aliases: ['Zhiwo'] });
    expect(ent.entity.aliases).toContain('Zhiwo');
    await api.saveUserSkill('---\nname: 测试技能\ndescription: 快速验证步骤\n---\n1. 运行 npm test\n');
    const portrait = await api.getPortrait();
    expect(portrait.skills.some((s) => s.name === '测试技能')).toBe(true);
  });

  it('connects local agents selectively, toggles capture, previews context, and isolates source localOnly/share', async () => {
    const api = createAppApi(hooks);
    mkdirSync(join(home, '.cursor'), { recursive: true });
    await api.applyAgentConnect({ target: 'cursor', channels: { mcp: true, sessionStart: true, capture: false } });
    await api.applyAgentConnect({ target: 'claude-desktop', channels: { mcp: true } });

    const overview = await api.getAgentsOverview();
    const cur = overview.local.find((a) => a.target === 'cursor')!;
    expect(cur.connection.mcp).toBe(true);
    expect(cur.connection.sessionStart).toBe(true);
    expect(cur.connection.capture).toBe(false);
    expect(cur.connection.effectiveCapture).toBe(false);

    await api.updateAgentPolicy({ client: 'cursor', patch: { preset: 'strict-readonly' } });
    const cur2 = (await api.getAgentsOverview()).local.find((a) => a.target === 'cursor')!;
    expect(cur2.policy.write).toBe(false);

    await api.createMemory({ body: '项目规则测试预览', facet: 'decision', space: 'work' });
    const ctx = await api.previewAgentContext({ client: 'cursor' });
    expect(ctx.text).toContain('项目规则测试预览');
    expect(ctx.tokens).toBeGreaterThan(0);

    const tok = await api.createConnectorToken('chatgpt');
    expect(tok.token).toMatch(/^zwp_/);
    expect((await api.getConnectorOverview()).tokens.length).toBeGreaterThanOrEqual(1);
    expect((await api.revokeConnectorToken(tok.id)).revoked).toBe(1);

    await api.disconnectAgent('cursor');
    expect((await api.getAgentsOverview()).local.find((a) => a.target === 'cursor')!.connection.state).toBe('not-connected');
  });

  it('supports offline chat note/?search, incognito streaming chat, and masked model settings', async () => {
    const api = createAppApi(hooks);
    // Offline fallback without LLM: note + ?query
    const noteTurn = await api.streamAppChat({ messages: [{ role: 'user', content: '记得周五上线前做回归测试' }] });
    expect(noteTurn.offlineMode).toBe(true);
    expect(noteTurn.savedCards).toHaveLength(1);

    const searchTurn = await api.streamAppChat({ messages: [{ role: 'user', content: '? 回归测试' }] });
    expect(searchTurn.reply).toContain('周五上线前做回归测试');

    // Configured OpenAI streaming SSE + post-turn extraction
    await api.saveModelSettings({
      llm: { provider: 'openai', apiKey: 'sk-super-secret-9999', model: 'gpt-test', baseUrl: 'http://127.0.0.1:9999/v1' },
    });
    const settings = await api.getSettings();
    expect(settings.llm.hasKey).toBe(true);
    expect(settings.llm.keyHint).toBe('****9999');
    expect(JSON.stringify(settings)).not.toContain('sk-super-secret');
    expect(existsSync(join(vaultDir, '.zhiwo', '.env'))).toBe(true);

    let callNo = 0;
    const apiWithFetch = createAppApi({
      ...hooks,
      fetchImpl: async () => {
        callNo += 1;
        if (callNo === 1) {
          return new Response(
            new ReadableStream({
              start(c) {
                const enc = new TextEncoder();
                c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"好的，"}}]}\n\n'));
                c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"记下了。"}}]}\n\n'));
                c.enqueue(enc.encode('data: [DONE]\n\n'));
                c.close();
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                memories: [{
                  title: '部署用 Docker',
                  content: '部署统一用 Docker Compose',
                  facet: 'convention',
                  basis: 'stated',
                  kind: 'fact',
                  relation: 'new',
                  source_excerpt: '部署统一用 Docker Compose',
                }],
              }),
            },
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });

    const deltas: string[] = [];
    const live = await apiWithFetch.streamAppChat({
      conversationId: 'conv-1',
      messages: [{ role: 'user', content: '以后我们的服务部署统一用 Docker Compose' }],
    }, (d) => deltas.push(d));
    expect(live.reply).toBe('好的，记下了。');
    expect(deltas).toEqual(['好的，', '记下了。']);
    expect(live.savedCards).toHaveLength(1);
    expect((await apiWithFetch.listAppChats()).length).toBe(1);

    // Incognito leaves no source
    const incog = await apiWithFetch.streamAppChat({
      conversationId: 'conv-incog',
      incognito: true,
      messages: [{ role: 'user', content: '无痕测试' }],
    });
    expect(incog.incognito).toBe(true);
    expect(await apiWithFetch.getAppChat('conv-incog')).toBeNull();
  });
});
