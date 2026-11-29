import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { enqueueCapture, drainCaptureQueue } from './capture.js';
import { connect, detectTools, disconnect, inspectConnection } from './connect.js';
import { streamChat } from './lib/llmClient.js';
import { Vault } from './vault.js';

let tmp: string;
let home: string;
let vaultDir: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'zhiwo-conn-'));
  home = join(tmp, 'home');
  vaultDir = join(tmp, 'vault');
  mkdirSync(home, { recursive: true });
  Vault.init(vaultDir);
});

afterEach(() => {
  delete process.env.ZHIWO_LLM_PROVIDER;
  delete process.env.ZHIWO_LLM_API_KEY;
  delete process.env.ZHIWO_LLM_BASE_URL;
  delete process.env.ZHIWO_LLM_MODEL;
  rmSync(tmp, { recursive: true, force: true });
});

describe('core/connect detect, inspect, channels & disconnect', () => {
  it('detects installed tools across config dirs, apps, and PATH binaries without leaking host dirs', () => {
    const empty = detectTools({ home, appDirs: [], pathDirs: [], codexHome: join(home, '.codex'), dshHome: join(home, '.dsh') });
    expect(empty.every((t) => !t.installed)).toBe(true);

    const appDir = join(tmp, 'Applications');
    const binDir = join(tmp, 'bin');
    mkdirSync(join(appDir, 'Cursor.app'), { recursive: true });
    mkdirSync(join(appDir, 'Claude.app'), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, 'claude'), '');
    mkdirSync(join(home, '.gemini', 'config'), { recursive: true });

    const found = detectTools({
      home,
      platform: 'darwin',
      appDirs: [appDir],
      pathDirs: [binDir],
      codexHome: join(home, '.codex'),
      dshHome: join(home, '.dsh'),
    });
    const map = new Map(found.map((f) => [f.target, f]));
    expect(map.get('cursor')?.installed).toBe(true);
    expect(map.get('claude-desktop')?.installed).toBe(true);
    expect(map.get('claude-code')?.installed).toBe(true);
    expect(map.get('antigravity')?.installed).toBe(true);
    expect(map.get('codex')?.installed).toBe(false);
    expect(map.get('claude-desktop')?.supports).toEqual({ mcp: true, sessionStart: false, capture: false });
  });

  it('connects claude-desktop, toggles individual channels, detects outdated paths, and disconnects cleanly', () => {
    const launch = { node: process.execPath, bin: '/opt/zhiwo/bin.js', home: vaultDir };
    const codexHome = join(home, '.codex');
    const dshHome = join(home, '.dsh');

    // Before connecting
    expect(inspectConnection('cursor', launch, { home }).state).toBe('not-connected');
    expect(inspectConnection('claude-desktop', launch, { home, platform: 'darwin' }).state).toBe('not-connected');

    // Claude Desktop (MCP only)
    connect('claude-desktop', launch, { home, platform: 'darwin' });
    const cdFile = join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
    expect(JSON.parse(readFileSync(cdFile, 'utf8')).mcpServers.zhiwo.args).toEqual(
      ['/opt/zhiwo/bin.js', 'mcp', '--client', 'claude-desktop', '--home', vaultDir],
    );
    expect(inspectConnection('claude-desktop', launch, { home, platform: 'darwin' }).state).toBe('connected');
    disconnect('claude-desktop', { home, platform: 'darwin' });
    expect(JSON.parse(readFileSync(cdFile, 'utf8')).mcpServers.zhiwo).toBeUndefined();

    // Cursor: enable MCP + sessionStart ONLY (capture disabled) while keeping existing sibling keys
    mkdirSync(join(home, '.cursor'), { recursive: true });
    writeFileSync(join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { keepMe: { command: 'x' } } }));
    connect('cursor', launch, { home, channels: { mcp: true, sessionStart: true, capture: false } });
    const curPartial = inspectConnection('cursor', launch, { home });
    expect(curPartial).toMatchObject({ state: 'partial', mcp: true, sessionStart: true, capture: false, pathValid: true });

    // Path mismatch -> outdated-path
    const movedLaunch = { ...launch, bin: '/Applications/Zhiwo.app/Contents/Resources/cli/bin.js' };
    const curOutdated = inspectConnection('cursor', movedLaunch, { home });
    expect(curOutdated.state).toBe('outdated-path');
    expect(curOutdated.pathValid).toBe(false);

    // Enable all channels and then cleanly disconnect all while preserving keepMe
    connect('cursor', launch, { home });
    expect(inspectConnection('cursor', launch, { home }).state).toBe('connected');
    disconnect('cursor', { home });
    expect(inspectConnection('cursor', launch, { home }).state).toBe('not-connected');
    expect(JSON.parse(readFileSync(join(home, '.cursor', 'mcp.json'), 'utf8')).mcpServers.keepMe).toEqual({ command: 'x' });
    expect(existsSync(join(home, '.cursor', 'mcp.json.bak-zhiwo'))).toBe(true);

    // Codex, Gemini CLI, Antigravity, DSH connect -> disconnect round-trip
    connect('codex', launch, { home, codexHome });
    expect(inspectConnection('codex', launch, { home, codexHome }).state).toBe('connected');
    disconnect('codex', { home, codexHome });
    expect(inspectConnection('codex', launch, { home, codexHome }).state).toBe('not-connected');

    connect('gemini-cli', launch, { home });
    expect(inspectConnection('gemini-cli', launch, { home }).state).toBe('connected');
    disconnect('gemini-cli', { home });
    expect(inspectConnection('gemini-cli', launch, { home }).state).toBe('not-connected');

    connect('antigravity', launch, { home });
    expect(inspectConnection('antigravity', launch, { home }).state).toBe('connected');
    disconnect('antigravity', { home });
    expect(inspectConnection('antigravity', launch, { home }).state).toBe('not-connected');

    connect('dsh', launch, { home, dshHome, dshPluginPath: '/opt/dsh/index.js' });
    expect(inspectConnection('dsh', launch, { home, dshHome }).state).toBe('connected');
    disconnect('dsh', { home, dshHome });
    expect(inspectConnection('dsh', launch, { home, dshHome }).state).toBe('not-connected');
  });
});

describe('Vault setClientPolicy, setClientCapture & updateItem', () => {
  it('applies presets, per-client capture exclusions, and record edits preserving history and moves', async () => {
    const v = Vault.open(vaultDir);
    try {
      const p1 = v.setClientPolicy('cursor', { preset: 'coding-partner' });
      expect(p1).toMatchObject({ trust: 'trusted', spaces: ['work', 'projects/*'] });
      expect(p1.explicitDelete).toBeUndefined();
      expect(p1.can?.write).toBe(true);
      expect(v.readActivity({ security: true, limit: 5 }).some((a) => a.action === 'client-policy')).toBe(true);

      const p2 = v.setClientPolicy('chatgpt', { preset: 'strict-readonly' });
      expect(p2.can).toEqual({ read: true, propose: false, write: false, delete: false });

      v.setClientCapture('cursor', false);
      expect(v.captureConfig().excludeClients).toContain('cursor');

      const sessionFile = join(tmp, 'cur-sess.jsonl');
      writeFileSync(sessionFile, `${JSON.stringify({ role: 'user', text: '不要采集这行' })}\n`);
      enqueueCapture(vaultDir, {
        client: 'cursor', sessionId: 'c-1', transcriptPath: sessionFile, event: 'end', at: new Date().toISOString(),
      });
      const drained = await drainCaptureQueue(v);
      expect(drained.skipped[0]?.reason).toBe('client cursor capture off');
      expect(v.sources.list()).toHaveLength(0);

      const created = v.remember({ body: '初始笔记内容', facet: 'note', space: 'personal', source: 'user' }).item;
      const moved = v.updateItem(created.id, { body: '升级为团队偏好规则', facet: 'preference', visibility: 'vault', appliesTo: ['coding'] });
      expect(moved.rev).toBe(2);
      expect(moved.facet).toBe('preference');
      expect(moved.visibility).toBe('vault');
      expect(moved.appliesTo).toEqual(['coding']);
      expect(v.revisions(created.id)).toHaveLength(1);
      expect(v.revisions(created.id)[0]!.text).toContain('初始笔记内容');
      expect(v.get(created.id)!.path).toContain('/preference/');
    } finally {
      v.close();
    }
  });
});

describe('streamChat SSE across providers', () => {
  const sseResponse = (chunks: string[]) => new Response(
    new ReadableStream({
      start(controller) {
        const enc = new TextEncoder();
        for (const c of chunks) controller.enqueue(enc.encode(c));
        controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );

  it('streams deltas from openai, anthropic, and gemini endpoints', async () => {
    process.env.ZHIWO_LLM_PROVIDER = 'openai';
    process.env.ZHIWO_LLM_API_KEY = 'sk-test';
    process.env.ZHIWO_LLM_MODEL = 'gpt-test';
    const openAiDeltas: string[] = [];
    const r1 = await streamChat(
      [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }],
      (d) => openAiDeltas.push(d),
      {
        fetchImpl: async () => sseResponse([
          'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"好"}}]}\n\n',
          'data: [DONE]\n\n',
        ]),
      },
    );
    expect(r1.text).toBe('你好');
    expect(openAiDeltas).toEqual(['你', '好']);

    process.env.ZHIWO_LLM_PROVIDER = 'anthropic';
    const anthDeltas: string[] = [];
    const r2 = await streamChat(
      [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }],
      (d) => anthDeltas.push(d),
      {
        fetchImpl: async () => sseResponse([
          'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"收到"}}\n\n',
          'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"！"}}\n\n',
        ]),
      },
    );
    expect(r2.text).toBe('收到！');

    process.env.ZHIWO_LLM_PROVIDER = 'gemini';
    const gemDeltas: string[] = [];
    const r3 = await streamChat(
      [{ role: 'user', content: 'hi' }],
      (d) => gemDeltas.push(d),
      {
        fetchImpl: async () => sseResponse([
          'data: {"candidates":[{"content":{"parts":[{"text":"G1"}]}}]}\n\n',
          'data: {"candidates":[{"content":{"parts":[{"text":"G2"}]}}]}\n\n',
        ]),
      },
    );
    expect(r3.text).toBe('G1G2');
  });
});
