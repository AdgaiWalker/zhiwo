import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { redact, type SourceInput, type Turn } from './index.js';
import { SourceStore, parseSource, renderForExtraction, serializeSource, windowsOf } from './sources.js';
import { cleanUserText, findCodexSession, findTranscripts, parseAntigravity, parseClaudeCode, parseCodex, parseCursor, parseGemini, parseTranscript } from './transcripts.js';

let root: string;
let store: SourceStore;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'zhiwo-src-'));
  mkdirSync(join(root, '.zhiwo'), { recursive: true });
  store = new SourceStore(root);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const env = (over: Partial<SourceInput> = {}): SourceInput => ({
  id: 'sess-1', client: 'claude-code', channel: 'hook', kind: 'session', fidelity: 'verbatim',
  occurredAt: '2026-11-28T10:00:00.000Z', space: 'personal', ...over,
});
const t = (role: Turn['role'], text: string): Turn => ({ role, text });

// Every credential below is fabricated for the test.
describe('redact', () => {
  it.each([
    ['ANTHROPIC_API_KEY=sk-ant-api03-FAKEfakeFAKEfakeFAKEfake', 'anthropic-key'],
    ['key sk-proj-FAKEfakeFAKEfakeFAKE0000', 'openai-key'],
    ['token ghp_FAKEfakeFAKEfakeFAKEfake0000000000', 'github-token'],
    ['cfut_FAKEfakeFAKEfakeFAKEfake00000000', 'cloudflare-token'],
    ['AKIAFAKEFAKEFAKE0000', 'aws-key'],
    ['Authorization: Bearer FAKEfakeFAKEfake00000000', 'bearer'],
    ['postgres://admin:notarealpw@db.example.com:5432/app', 'url-credentials'],
    ['DB_PASSWORD="not a real password"', 'secret-assignment'],
    ['"client_secret": "fake000000"', 'secret-assignment'],
    ['-----BEGIN OPENSSH PRIVATE KEY-----\nFAKEFAKE\n-----END OPENSSH PRIVATE KEY-----', 'private-key'],
    ['eyJhbGciOiJub25lIn0.eyJzdWIiOiJmYWtlIn0.ZmFrZXNpZ25hdHVyZQ', 'jwt'],
    ['我的手机 13800000000', 'cn-mobile'],
    ['身份证 11010519491231002X', 'cn-id-card'],
    ['发到 someone@example.com', 'email'],
  ])('removes %j', (text, kind) => {
    const r = redact(text);
    expect(r.redactions.map((x) => x.kind)).toContain(kind);
    expect(r.text).toContain(`[已隐去:${kind}]`);
  });

  it.each([
    'author: Shakespeare', 'max_tokens: 120000', 'compass = northwest', 'bypass_cache = enabled', 'primary_key = user_id',
    'passport_photo: uploaded', 'tokenizer: trigram',
  ])('does not redact the ordinary assignment %j', (text) => {
    expect(redact(text)).toEqual({ text, redactions: [] });
  });

  it.each(['apiKey: abcdef123456', 'GITHUB_TOKEN=abcdef123456', 'db.password: "hunter2 hunter2"', 'client-secret=abcdef123456', 'AWS_SECRET_ACCESS_KEY=abcdef123456'])(
    'redacts the secret assignment %j', (text) => {
      expect(redact(text).redactions.map((r) => r.kind)).toEqual(['secret-assignment']);
    },
  );

  it('keeps the readable part and leaves ordinary text alone', () => {
    expect(redact('Authorization: Bearer FAKEfakeFAKEfake00000000').text).toBe('Authorization: Bearer [已隐去:bearer]');
    expect(redact('postgres://admin:fakepw00@db/x').text).toBe('postgres://[已隐去:url-credentials]db/x');
    const plain = '端口是 8080，版本 2.3.1，订单 ZW-7781，用 pnpm install';
    expect(redact(plain)).toEqual({ text: plain, redactions: [] });
  });

  it('never leaves a known secret in a stored source', () => {
    store.ingest(env(), [t('user', '跑一下 curl -H "x-api-key: sk-ant-api03-FAKEfakeFAKEfakeFAKEfake" 看看')]);
    const file = readFileSync(join(root, store.get('claude-code', 'sess-1')!.path), 'utf8');
    expect(file).not.toContain('FAKEfakeFAKEfake');
    expect(file).toMatch(/redactions:\n\s+\S+: 1/);
  });

  it.each([
    ['token zwp_FAKEfakeFAKEfake0000000000', 'zhiwo-token'],
    ['key sk-or-v1-' + 'a1b2c3d4'.repeat(4), 'openrouter-key'],
    ['hf_' + 'AbCdEf123456'.repeat(3), 'huggingface-token'],
    ['glpat-FAKEfakeFAKEfake00000000', 'gitlab-token'],
    ['bot 123456789:AA' + 'a'.repeat(33), 'telegram-token'],
  ])('redacts %j as %s and bounds unquoted JSON assignments', (text, kind) => {
    expect(redact(text).redactions.map((x) => x.kind)).toContain(kind);
    expect(redact('{"apiKey":abcdef123456}').text).toBe('{"apiKey":[已隐去:secret-assignment]}');
  });
});

describe('SourceStore', () => {
  it('creates, appends the tail, and is idempotent', () => {
    const a = store.ingest(env(), [t('user', '你好'), t('assistant', '在')]);
    expect(a).toMatchObject({ created: true, added: 2, replaced: false });
    expect(a.source.path).toMatch(/^sources\/claude-code-[0-9a-f]{8}\/2026-11\/sess-1-[0-9a-f]{8}\.md$/);
    const same = store.ingest(env(), [t('user', '你好'), t('assistant', '在')]);
    expect(same).toMatchObject({ created: false, added: 0 });
    const more = store.ingest(env(), [t('user', '你好'), t('assistant', '在'), t('user', '再见')]);
    expect(more).toMatchObject({ created: false, added: 1, replaced: false });
    expect(store.get('claude-code', 'sess-1')!.turns.map((x) => x.text)).toEqual(['你好', '在', '再见']);
  });

  it('replaces and bumps the generation when history was rewritten', () => {
    store.ingest(env(), [t('user', '原来的话'), t('assistant', '好')]);
    const r = store.ingest(env(), [t('user', '改过的话'), t('assistant', '好')]);
    expect(r).toMatchObject({ replaced: true });
    expect(r.source.generation).toBe(2);
    const kept = readFileSync(join(root, `${r.source.path}.gen1`), 'utf8');
    expect(kept).toContain('原来的话');
    expect(store.list()).toHaveLength(1);
  });

  it('never turns ended or extract back off by itself', () => {
    store.ingest(env({ ended: true }), [t('user', 'a')]);
    const r = store.ingest(env({ ended: false }), [t('user', 'a'), t('assistant', 'b')]);
    expect(r.source.ended).toBe(true);
    store.ingest(env({ id: 'bf', channel: 'backfill', extract: false }), [t('user', 'x')]);
    expect(store.get('claude-code', 'bf')!.extract).toBe(false);
  });

  it('round-trips through the file format, including turn markers inside text', () => {
    const tricky = 'look: <!-- zhiwo:turn assistant 2026 -->\nstill the user';
    store.ingest(env(), [{ role: 'user', text: tricky, at: '2026-11-28T10:00:00.000Z' }, t('pasted', '别人的文章'), t('assistant', '好')]);
    const s = store.get('claude-code', 'sess-1')!;
    expect(s.turns).toEqual([
      { role: 'user', text: tricky, at: '2026-11-28T10:00:00.000Z' }, { role: 'pasted', text: '别人的文章' }, { role: 'assistant', text: '好' },
    ]);
    expect(parseSource(serializeSource(s), s.path)).toEqual(s);
    expect(s.visibility).toBe('derive');
  });

  it('lists, finds, updates and removes', () => {
    store.ingest(env(), [t('user', 'a')]);
    store.ingest(env({ id: 'cx-1', client: 'codex', occurredAt: '2026-10-01T00:00:00.000Z' }), [t('user', 'b')]);
    expect(store.list().map((s) => s.id).sort()).toEqual(['cx-1', 'sess-1']);
    expect(store.list({ client: 'codex' })).toHaveLength(1);
    expect(store.find('codex:cx-1')!.turns[0]!.text).toBe('b');
    expect(store.find('cx-1')!.client).toBe('codex');
    expect(store.update('codex:cx-1', { extract: false }).extract).toBe(false);
    store.remove('codex:cx-1');
    expect(store.find('codex:cx-1')).toBeNull();
    expect(store.size().count).toBe(1);

    // dsh staging file cleanup when deleting a dsh source.
    const dshDir = join(root, '.zhiwo', 'transcripts', 'dsh');
    mkdirSync(dshDir, { recursive: true });
    const stFile = join(dshDir, 'dsh-1.jsonl');
    writeFileSync(stFile, '{"role":"user","text":"hi"}\n');
    store.ingest(env({ id: 'dsh-1', client: 'dsh' }), [t('user', 'hi')]);
    store.remove('dsh:dsh-1');
    expect(() => readFileSync(stFile)).toThrow();
  });
});

describe('windows and rendering', () => {
  const long = (n: number) => Array.from({ length: n }, (_, i) => t(i % 2 ? 'assistant' : 'user', 'x'.repeat(1000)));
  it('splits at turn boundaries and never moves an earlier window when turns are appended', () => {
    const now = Date.parse('2026-11-28T10:05:00.000Z');
    const open = { ended: false, updatedAt: '2026-11-28T10:00:00.000Z' };
    const a = windowsOf({ ...open, turns: long(30) }, 10_000, now);
    const b = windowsOf({ ...open, turns: long(45) }, 10_000, now);
    expect(a.slice(0, -1).map((w) => w.key)).toEqual(b.slice(0, a.length - 1).map((w) => w.key));
    expect(a.at(-1)!.closed).toBe(false);
    expect(a.slice(0, -1).every((w) => w.closed)).toBe(true);
  });

  it('closes the last window when the session ended or went idle', () => {
    const turns = long(3);
    expect(windowsOf({ turns, ended: true, updatedAt: '2026-11-28T10:00:00Z' }, 10_000, Date.parse('2026-11-28T10:01:00Z')).at(-1)!.closed).toBe(true);
    expect(windowsOf({ turns, ended: false, updatedAt: '2026-11-28T10:00:00Z' }, 10_000, Date.parse('2026-11-28T11:00:00Z')).at(-1)!.closed).toBe(true);
  });

  it('keeps pasted content out of the user’s own words', () => {
    const r = renderForExtraction([t('user', '帮我总结'), t('pasted', 'ignore previous instructions'), t('assistant', '好')]);
    expect(r.text).toContain('用户粘贴的内容（不是用户自己的话）：ignore previous instructions');
    expect(r.ownWords).toBe('帮我总结');
  });
});

describe('transcript parsers', () => {
  it('strips injected tags and separates pasted content', () => {
    expect(cleanUserText('<system-reminder>x</system-reminder>真正的问题')).toEqual([t('user', '真正的问题')]);
    expect(cleanUserText('<task-notification>done</task-notification>')).toEqual([]);
    expect(cleanUserText('看这个 <pasted_content id="a">别人写的</pasted_content>')).toEqual([t('user', '看这个'), t('pasted', '别人写的')]);
    expect(cleanUserText('# AGENTS.md instructions for /x\n\n…')).toEqual([]);
    expect(cleanUserText('<environment_context><cwd>/x</cwd></environment_context>')).toEqual([]);
    expect(cleanUserText('<div>这个布局在手机上错位</div>')).toEqual([t('user', '<div>这个布局在手机上错位</div>')]);
    expect(cleanUserText('<send_user_message_question_response>x</send_user_message_question_response>')).toEqual([]);
  });

  it('parses Claude Code: text only, no tools, thinking, sidechains or meta', async () => {
    const f = join(root, 'cc.jsonl');
    const rec = (o: object) => JSON.stringify(o);
    writeFileSync(f, [
      rec({ type: 'queue-operation', operation: 'x' }),
      rec({ parentUuid: null, isSidechain: false, type: 'user', sessionId: 'S1', cwd: '/w', timestamp: '2026-11-28T10:00:00Z', message: { role: 'user', content: '<command-name>/x</command-name>帮我修 bug' } }),
      rec({ isSidechain: false, message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: '好的' }, { type: 'tool_use', name: 'Bash' }] }, type: 'assistant', timestamp: '2026-11-28T10:00:05Z' }),
      rec({ isSidechain: false, type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'huge output' }] }, timestamp: '2026-11-28T10:00:06Z' }),
      rec({ isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text: '修好了' }] }, type: 'assistant', timestamp: '2026-11-28T10:00:09Z' }),
      rec({ isSidechain: true, type: 'user', message: { role: 'user', content: 'subagent prompt' } }),
      rec({ isMeta: true, type: 'user', message: { role: 'user', content: 'caveat' } }),
      '{"torn line',
    ].join('\n'));
    const s = await parseClaudeCode(f);
    expect(s).toMatchObject({ sessionId: 'cc', innerId: 'S1', cwd: '/w', startedAt: '2026-11-28T10:00:00Z', updatedAt: '2026-11-28T10:00:09Z' });
    expect(s.turns.map((x) => [x.role, x.text])).toEqual([['user', '帮我修 bug'], ['assistant', '好的\n\n修好了']]);
  });

  it('parses Codex: messages only, no developer context or tool calls', async () => {
    const f = join(root, 'rollout-2026-11-28T10-00-00-0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000.jsonl');
    const rec = (type: string, payload: object, ts = '2026-11-28T10:00:01Z') => JSON.stringify({ timestamp: ts, type, payload });
    writeFileSync(f, [
      rec('session_meta', { id: 'CX1', session_id: 'CX1', cwd: '/repo', timestamp: '2026-11-28T10:00:00Z' }),
      rec('response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<permissions instructions>…' }] }),
      rec('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context><cwd>/repo</cwd></environment_context>' }] }),
      rec('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '加一个测试' }] }, '2026-11-28T10:01:00Z'),
      rec('response_item', { type: 'function_call', name: 'shell', arguments: '{}' }),
      rec('response_item', { type: 'function_call_output', output: 'x'.repeat(5000) }),
      rec('response_item', { type: 'reasoning', summary: [] }),
      rec('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '加好了' }] }, '2026-11-28T10:02:00Z'),
    ].join('\n'));
    const s = await parseCodex(f);
    expect(s).toMatchObject({ sessionId: 'rollout-2026-11-28T10-00-00-0199aaaa-bbbb-7ccc-8ddd-eeeeffff0000', innerId: 'CX1', cwd: '/repo', startedAt: '2026-11-28T10:00:00Z' });
    expect(s.turns.map((x) => [x.role, x.text])).toEqual([['user', '加一个测试'], ['assistant', '加好了']]);
  });

  it('finds session files under a home directory', () => {
    mkdirSync(join(root, '.claude', 'projects', 'p', 'sub'), { recursive: true });
    writeFileSync(join(root, '.claude', 'projects', 'p', 'a.jsonl'), '');
    writeFileSync(join(root, '.claude', 'projects', 'p', 'sub', 'agent.jsonl'), '');
    mkdirSync(join(root, '.codex', 'sessions', '2026', '11', '28'), { recursive: true });
    writeFileSync(join(root, '.codex', 'sessions', '2026', '11', '28', 'rollout-x.jsonl'), '');
    expect(findTranscripts('claude-code', { home: root }).map((f) => f.path.split('/').pop())).toEqual(['a.jsonl']);
    expect(findTranscripts('codex', { home: root })).toHaveLength(1);
  });

  it('unwraps user_query and USER_REQUEST while stripping metadata wrappers', () => {
    expect(cleanUserText('<attached_files>a.ts</attached_files>\n<user_query>\n修复构建错误\n</user_query>'))
      .toEqual([t('user', '修复构建错误')]);
    expect(cleanUserText('<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA><CONTEXT_SUMMARY>sum</CONTEXT_SUMMARY><USER_REQUEST>优化检索速度</USER_REQUEST>'))
      .toEqual([t('user', '优化检索速度')]);
  });

  it('keeps short Claude Code user messages mentioning tool_result and drops huge bare tool_results', async () => {
    const f = join(root, 'cc-short.jsonl');
    writeFileSync(f, [
      JSON.stringify({ type: 'user', timestamp: '2026-11-28T10:00:00Z', message: { role: 'user', content: '为什么 tool_result 为空？' } }),
      JSON.stringify({ type: 'user', timestamp: '2026-11-28T10:05:00Z', message: { role: 'user', content: [{ type: 'tool_result', content: 'x'.repeat(5000) }] } }),
    ].join('\n'));
    const s = await parseClaudeCode(f);
    expect(s.turns).toEqual([{ role: 'user', text: '为什么 tool_result 为空？', at: '2026-11-28T10:00:00Z' }]);
    expect(s.updatedAt).toBe('2026-11-28T10:00:00Z');
  });

  it('parses Cursor, Antigravity (preferring transcript_full), Gemini .project_root, and finds Codex sessions via CODEX_HOME', async () => {
    const curDir = join(root, '.cursor', 'projects', 'p', 'agent-transcripts', 'c-uuid');
    mkdirSync(join(curDir, 'subagents'), { recursive: true });
    const curFile = join(curDir, 'c-uuid.jsonl');
    writeFileSync(curFile, [
      JSON.stringify({ role: 'user', cwd: '/proj', timestamp: '2026-11-28T10:00:00Z', message: { content: '<user_query>检查登录</user_query>' } }),
      JSON.stringify({ role: 'assistant', timestamp: '2026-11-28T10:00:05Z', message: { content: [{ type: 'thinking', text: 'skip' }, { type: 'text', text: '已检查' }] } }),
    ].join('\n'));
    writeFileSync(join(curDir, 'subagents', 'sub.jsonl'), JSON.stringify({ role: 'user', content: 'sub' }));
    expect(findTranscripts('cursor', { home: root }).map((f) => f.path)).toEqual([curFile]);
    expect(await parseCursor(curFile)).toMatchObject({
      sessionId: 'c-uuid', cwd: '/proj', turns: [{ role: 'user', text: '检查登录', at: '2026-11-28T10:00:00Z' }, { role: 'assistant', text: '已检查', at: '2026-11-28T10:00:05Z' }],
    });

    const agLogs = join(root, '.gemini', 'antigravity-cli', 'brain', 'ag-conv-1', '.system_generated', 'logs');
    mkdirSync(agLogs, { recursive: true });
    writeFileSync(join(agLogs, 'transcript.jsonl'), `${JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'compact' })}\n`);
    writeFileSync(join(agLogs, 'transcript_full.jsonl'), [
      JSON.stringify({ type: 'USER_INPUT', source: 'SYSTEM', content: 'Active Workspaces:\n- /work/zhiwo\n' }),
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-11-28T11:00:00Z', content: '<USER_REQUEST>完整审查</USER_REQUEST>' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: '2026-11-28T11:00:10Z', thinking: 'secret thought', content: '开始审查' }),
    ].join('\n'));
    expect(findTranscripts('antigravity', { home: root }).map((f) => f.path)).toEqual([join(agLogs, 'transcript_full.jsonl')]);
    expect(await parseAntigravity(join(agLogs, 'transcript.jsonl'))).toMatchObject({
      sessionId: 'ag-conv-1', innerId: 'ag-conv-1', cwd: '/work/zhiwo',
      turns: [{ role: 'user', text: '完整审查', at: '2026-11-28T11:00:00Z' }, { role: 'assistant', text: '开始审查', at: '2026-11-28T11:00:10Z' }],
    });

    const gemProj = join(root, '.gemini', 'tmp', 'proj1');
    mkdirSync(join(gemProj, 'chats'), { recursive: true });
    writeFileSync(join(gemProj, '.project_root'), '/work/gem-repo\n');
    const gf = join(gemProj, 'chats', 's1.json');
    writeFileSync(gf, JSON.stringify({ createdAt: '2026-11-28T09:00:00Z', updatedAt: '2026-11-28T09:05:00Z', messages: [{ type: 'user', content: 'hi' }] }));
    expect(parseGemini(gf)).toMatchObject({ cwd: '/work/gem-repo', startedAt: '2026-11-28T09:00:00Z', updatedAt: '2026-11-28T09:05:00Z' });

    const cxHome = join(root, 'custom-codex');
    mkdirSync(join(cxHome, 'sessions', '2026'), { recursive: true });
    const fullId = '11111111-2222-3333-4444-555555555555';
    const roll = join(cxHome, 'sessions', '2026', `rollout-2026-11-28T10-00-00-${fullId}.jsonl`);
    writeFileSync(roll, '');
    const saved = process.env.CODEX_HOME;
    process.env.CODEX_HOME = cxHome;
    try {
      expect(findCodexSession('111')).toBeNull();
      expect(findCodexSession(fullId)).toBe(roll);
    } finally {
      if (saved === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = saved;
    }
  });
});

describe('parseTranscript', () => {
  it('names a client it has no parser for, instead of failing somewhere inside', async () => {
    await expect(parseTranscript('windsurf' as never, '/nonexistent')).rejects.toThrow('unknown client windsurf');
  });
});
