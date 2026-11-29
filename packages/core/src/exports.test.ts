import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { crc32, deflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Vault, findExports, pipelineStatus, planChatImport, readAgentDocs, processSources, runChatImport, type LlmCall } from './index.js';
import { parseChatGPT, parseClaudeExport, parseGeminiActivity, parseGenericChats, readExport } from './exports.js';
import { jsonArrayElements, listZip, openZipEntry } from './zip.js';

let root: string;
let vault: Vault;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'zhiwo-exp-'));
  Vault.init(join(root, 'vault'));
  vault = Vault.open(join(root, 'vault'));
});
afterEach(() => {
  vault.close();
  rmSync(root, { recursive: true, force: true });
});

/** A minimal ZIP writer for fixtures: deflated or stored entries. */
function writeZip(path: string, files: Record<string, string>, method: 0 | 8 = 8): void {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const body = method === 8 ? deflateRawSync(data) : data;
    const nameBuf = Buffer.from(name);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10); central.writeUInt32LE(crc, 16); central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, body);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  writeFileSync(path, Buffer.concat([...locals, cd, eocd]));
}

const node = (id: string, parent: string | null, children: string[], message: object | null) => ({ id, parent, children, message });
const msg = (role: string, parts: unknown[], extra: object = {}) => ({
  author: { role }, create_time: 1764324000, content: { content_type: 'text', parts }, ...extra,
});

/** A ChatGPT conversation with an edited user message (two branches). */
const chatgptConversation = {
  title: '部署问题', create_time: 1764324000, update_time: 1764327600, conversation_id: 'c-1', current_node: 'a2',
  mapping: {
    root: node('root', null, ['sys'], null),
    sys: node('sys', 'root', ['u1'], msg('system', [''], { metadata: { is_visually_hidden_from_conversation: true } })),
    u1: node('u1', 'sys', ['a1'], msg('user', ['我们用 npm 部署'])),
    a1: node('a1', 'u1', ['u2-old', 'u2'], msg('assistant', ['好的'], { recipient: 'all' })),
    'u2-old': node('u2-old', 'a1', [], msg('user', ['（被编辑前的旧问题）'])),
    u2: node('u2', 'a1', ['t1'], msg('user', ['纠正一下，现在改用 pnpm 了', { content_type: 'image_asset_pointer' }])),
    t1: node('t1', 'u2', ['a2'], msg('assistant', ['{"query":"pnpm"}'], { recipient: 'browser' })),
    a2: node('a2', 't1', [], msg('assistant', ['明白，以后按 pnpm 来。'], { recipient: 'all' })),
  },
};

const claudeConversation = {
  uuid: 'k-1', name: '写作风格', created_at: '2026-11-20T08:00:00Z', updated_at: '2026-11-20T09:00:00Z',
  chat_messages: [
    { sender: 'human', text: '帮我改这段，语气直接一点', created_at: '2026-11-20T08:00:00Z',
      attachments: [{ file_name: 'draft.txt', extracted_content: '这是我粘贴进来的草稿正文' }] },
    { sender: 'assistant', content: [{ type: 'text', text: '改好了：' }, { type: 'tool_use', name: 'x' }], created_at: '2026-11-20T08:01:00Z' },
  ],
};
/** The variant some exports use. */
const claudeVariant = {
  uuid: 'k-2', name: '', created_at: '2026-11-21T08:00:00Z', updated_at: '2026-11-21T08:05:00Z',
  messages: [{ role: 'user', content: [{ type: 'text', text: '我平时写 TypeScript' }] }, { role: 'assistant', text: '好的' }],
};

describe('parsers', () => {
  it('ChatGPT: follows the visible branch, drops hidden, tool and image parts', () => {
    const c = parseChatGPT(chatgptConversation)!;
    expect(c).toMatchObject({ format: 'chatgpt', id: 'c-1', title: '部署问题' });
    expect(c.turns.map((t) => [t.role, t.text])).toEqual([
      ['user', '我们用 npm 部署'], ['assistant', '好的'], ['user', '纠正一下，现在改用 pnpm 了'], ['assistant', '明白，以后按 pnpm 来。'],
    ]);
    expect(c.startedAt).toBe('2025-11-28T10:00:00.000Z');
  });

  it('ChatGPT: without current_node, takes the latest leaf', () => {
    const { current_node: _drop, ...rest } = chatgptConversation;
    expect(parseChatGPT(rest)!.turns.at(-1)!.text).toBe('明白，以后按 pnpm 来。');
  });

  it('Claude: both field variants, attachments as pasted content', () => {
    const a = parseClaudeExport(claudeConversation)!;
    expect(a.turns.map((t) => [t.role, t.text])).toEqual([
      ['user', '帮我改这段，语气直接一点'], ['pasted', '这是我粘贴进来的草稿正文'], ['assistant', '改好了：'],
    ]);
    const b = parseClaudeExport(claudeVariant)!;
    expect(b.turns.map((t) => [t.role, t.text])).toEqual([['user', '我平时写 TypeScript'], ['assistant', '好的']]);
    expect(b.title).toBeUndefined();
  });
});

describe('streaming', () => {
  it('splits a JSON array across arbitrary chunk boundaries, strings with braces and escapes included', async () => {
    const items = [{ a: '} ] { [ \\" tricky "quoted"' }, { b: [1, { c: '中文' }] }, { d: '' }];
    const bytes = Buffer.from(JSON.stringify(items));
    for (const size of [1, 2, 3, 7, 64]) {
      const chunks: Buffer[] = [];
      for (let i = 0; i < bytes.length; i += size) chunks.push(bytes.subarray(i, i + size));
      const got: unknown[] = [];
      for await (const x of jsonArrayElements(Readable.from(chunks))) got.push(x); // eslint-disable-line no-await-in-loop
      expect(got).toEqual(items);
    }
  });

  it('reads deflated and stored zip entries', async () => {
    for (const method of [8, 0] as const) {
      const z = join(root, `t${method}.zip`);
      writeZip(z, { 'a.txt': 'hello', 'conversations.json': '[{"x":1}]' }, method);
      const entries = listZip(z);
      expect(entries.map((e) => e.name)).toEqual(['a.txt', 'conversations.json']);
      const chunks: Buffer[] = [];
      for await (const c of openZipEntry(z, entries[1]!)) chunks.push(c as Buffer); // eslint-disable-line no-await-in-loop
      expect(Buffer.concat(chunks).toString()).toBe('[{"x":1}]');
    }
    writeFileSync(join(root, 'bad.zip'), 'not a zip');
    expect(() => listZip(join(root, 'bad.zip'))).toThrow(/not a zip/);
  });
});

describe('import', () => {
  it('reads a ChatGPT export zip split into several files, and a Claude export folder', async () => {
    const zip = join(root, 'chatgpt.zip');
    writeZip(zip, {
      'conversations-0.json': JSON.stringify([chatgptConversation]),
      'conversations-1.json': JSON.stringify([{ ...chatgptConversation, conversation_id: 'c-2', title: '第二段' }]),
      'chat.html': '<html></html>',
    });
    expect((await (async () => { const ids = []; for await (const c of readExport(zip)) ids.push(c.id); return ids; })())).toEqual(['c-1', 'c-2']);
    const dir = join(root, 'claude-export');
    mkdirSync(dir);
    writeFileSync(join(dir, 'conversations.json'), JSON.stringify([claudeConversation, claudeVariant, { uuid: 'k-empty', chat_messages: [] }]));
    const plan = await planChatImport(dir);
    expect(plan).toMatchObject({ formats: ['claude'], conversations: 2, empty: 1 });
    expect(plan.tokens.input).toBeGreaterThan(2000);
  });

  it('stores conversations parked, idempotently, and adds only what is new on re-import', async () => {
    const file = join(root, 'conversations.json');
    writeFileSync(file, JSON.stringify([chatgptConversation]));
    const first = await runChatImport(vault, file);
    expect(first.results[0]).toMatchObject({ created: true });
    const s = vault.sources.get('chatgpt', 'c-1')!;
    expect(s).toMatchObject({ channel: 'import', kind: 'chat', fidelity: 'verbatim', extract: false, ended: true, title: '部署问题', space: 'personal' });
    expect((await runChatImport(vault, file)).results[0]).toMatchObject({ created: false, added: 0 });
    // A later export of the same account: the conversation continued.
    const later = structuredClone(chatgptConversation) as any;
    later.mapping.a2.children = ['u3'];
    later.mapping.u3 = node('u3', 'a2', [], msg('user', ['还有，CI 用 GitHub Actions']));
    later.current_node = 'u3';
    writeFileSync(file, JSON.stringify([later]));
    expect((await runChatImport(vault, file)).results[0]).toMatchObject({ created: false, added: 1 });
    expect(pipelineStatus(vault).parked).toBe(1);
  });

  it('reads Gemini activity from a Takeout zip and from the innermost "Gemini Apps" folder', async () => {
    const activity = JSON.stringify([{ header: 'Gemini Apps', title: 'Prompted 我喜欢先看结论', time: '2025-03-01T10:00:00Z',
      products: ['Gemini Apps'], safeHtmlItem: [{ html: '<p>好的</p>' }] }]);
    const zip = join(root, 'takeout.zip');
    writeZip(zip, { 'Takeout/My Activity/Gemini Apps/MyActivity.json': activity, 'Takeout/gemini-notes/readme.json': '[]' });
    const fromZip: string[] = [];
    for await (const c of readExport(zip)) fromZip.push(c.id); // eslint-disable-line no-await-in-loop
    expect(fromZip).toEqual(['gemini-20250301100000']);
    const inner = join(root, 'Takeout', 'My Activity', 'Gemini Apps');
    mkdirSync(inner, { recursive: true });
    writeFileSync(join(inner, 'MyActivity.json'), activity);
    const fromFolder: string[] = [];
    for await (const c of readExport(inner)) fromFolder.push(c.id); // eslint-disable-line no-await-in-loop
    expect(fromFolder).toEqual(['gemini-20250301100000']);
  });

  it('honours --since', async () => {
    const file = join(root, 'conversations.json');
    writeFileSync(file, JSON.stringify([claudeConversation, claudeVariant]));
    const plan = await planChatImport(file, { since: Date.parse('2026-11-21T00:00:00Z') });
    expect(plan).toMatchObject({ conversations: 1, skipped: 1 });
  });

  it('extracts imported chats as the user’s own, not as an untrusted client', async () => {
    const file = join(root, 'conversations.json');
    writeFileSync(file, JSON.stringify([chatgptConversation]));
    await runChatImport(vault, file, { extract: true });
    const llm: LlmCall = async () => ({ memories: [{ content: '部署改用 pnpm', facet: 'decision', basis: 'corrected', relation: 'new', source_excerpt: '纠正一下，现在改用 pnpm 了' }] });
    const r = await processSources(vault, { llm });
    expect(r).toMatchObject({ created: 1, held: 0 });
    const item = vault.list({ statuses: ['active'] })[0]!.item;
    expect(item).toMatchObject({ basis: 'corrected', source: 'capture:chatgpt' });
    expect(item.evidence[0]!.ref).toBe('source:chatgpt:c-1');
  });
});

describe('formats nobody documents (Meta Muse, Meta AI)', () => {
  it('finds conversations by shape: nested lists, flat message lists grouped by thread, assorted field names', () => {
    const nested = { data: { chats: [
      { id: 'c1', title: '周末', messages: [{ role: 'user', text: '我周末喜欢爬山', timestamp: 1764324000 }, { role: 'assistant', text: '不错' }] },
      { uuid: 'c2', turns: [{ sender: 'Muse', content: [{ type: 'text', text: '早上好' }] }, { sender: 'me', content: '早' }] },
    ] } };
    const convs = parseGenericChats(nested, 'muse');
    expect(convs.map((c) => [c.id, c.turns.map((t) => `${t.role}:${t.text}`)])).toEqual([
      ['c1', ['user:我周末喜欢爬山', 'assistant:不错']],
      ['c2', ['assistant:早上好', 'user:早']],
    ]);
    const flat = [
      { thread_id: 't1', author: 'user', message: '帮我订明早的闹钟', created_at: '2026-11-01T07:00:00Z' },
      { thread_id: 't1', author: 'Meta AI', message: '好的', created_at: '2026-11-01T07:00:01Z' },
      { thread_id: 't2', author: 'user', message: '另一件事', created_at: '2026-11-02T07:00:00Z' },
    ];
    expect(parseGenericChats(flat).map((c) => [c.id, c.turns.length])).toEqual([['t1', 2], ['t2', 1]]);
    expect(parseGenericChats({ settings: { theme: 'dark' }, list: [1, 2, 3] })).toEqual([]);
  });

  it('reads Memory.md / Soul.md / Identity.md from a zip or a folder', async () => {
    const zip = join(root, 'muse.zip');
    writeZip(zip, { 'muse/Memory.md': '- 喜欢爬山\n- 早上 7 点起床', 'muse/Soul.md': '说话温和', 'muse/chats.json': '[]' });
    expect((await readAgentDocs(zip)).map((d) => d.name).sort()).toEqual(['memory', 'soul']);
    const dir = join(root, 'muse-folder', 'files');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'IDENTITY.md'), 'name: Muse');
    expect((await readAgentDocs(join(root, 'muse-folder'))).map((d) => d.name)).toEqual(['identity']);
  });

  it('imports generic chats under the given client', async () => {
    const dir = join(root, 'export');
    mkdirSync(dir);
    writeFileSync(join(dir, 'conversations_data.json'), JSON.stringify({ conversations: [{ id: 'm1', messages: [{ role: 'user', text: '我在学日语' }, { role: 'assistant', text: '加油' }] }] }));
    await expect(planChatImport(dir)).rejects.toThrow(/没有聊天记录/); // unknown formats are only read when asked
    await runChatImport(vault, dir, { generic: true, client: 'muse' });
    expect(vault.sources.get('muse', 'm1')).toMatchObject({ channel: 'import', fidelity: 'verbatim' });
  });
});

describe('generic exports that name people instead of roles', () => {
  it('the one unknown name beside a known assistant is the user; otherwise --me decides, and skips are counted', async () => {
    const named = [{ id: 'n1', messages: [{ author: 'Qing Jiang', text: '我在学日语' }, { author: 'Muse', text: '加油' }] }];
    expect(parseGenericChats(named)[0]!.turns.map((t) => t.role)).toEqual(['user', 'assistant']);
    const twoNames = [{ id: 'n2', messages: [{ author: 'Qing', text: '你好' }, { author: 'Lily', text: '在吗' }] }];
    expect(parseGenericChats(twoNames)[0]).toMatchObject({ turns: [], skipped: 2 });
    expect(parseGenericChats(twoNames, 'x', 'Qing')[0]!.turns.map((t) => t.text)).toEqual(['你好']);
    const dir = join(root, 'named');
    mkdirSync(dir);
    writeFileSync(join(dir, 'chats.json'), JSON.stringify(twoNames));
    expect((await planChatImport(dir, { generic: true })).unknownSpeaker).toBe(2);
  });
});

describe('non-speakers in generic exports', () => {
  it('system and tool messages are never the user', () => {
    const c = parseGenericChats([{ id: 's1', messages: [
      { role: 'system', text: 'Muse 已连接你的日历' }, { role: 'assistant', text: '早上好' }, { author: 'Qing', text: '早' },
    ] }])[0]!;
    expect(c.turns.map((t) => [t.role, t.text])).toEqual([['assistant', '早上好'], ['user', '早']]);
    const onlySystem = parseGenericChats([{ id: 's2', messages: [{ role: 'tool', text: '{"ok":true}' }, { role: 'assistant', text: '好了' }] }])[0]!;
    expect(onlySystem.turns.map((t) => t.role)).toEqual(['assistant']);
  });

  it('strips Chinese Takeout Gemini prefixes and watches sharded conversations-0.json exports', () => {
    const convs = parseGeminiActivity([{
      header: 'Gemini Apps', title: '向 Gemini 发送了提示：写一个快排', time: '2026-11-28T10:00:00Z',
      products: ['Gemini Apps'], safeHtmlItem: [{ html: '<p>好的</p>' }],
    }]);
    expect(convs[0]!.turns[0]!.text).toBe('写一个快排');

    const dl = join(root, 'downloads');
    const unpacked = join(dl, 'chatgpt-export');
    mkdirSync(unpacked, { recursive: true });
    writeFileSync(join(unpacked, 'conversations-0.json'), '[]');
    const found = findExports(dl, { now: Date.now() + 60_000 });
    expect(found).toHaveLength(1);
    expect(found[0]!.kinds).toContain('conversations');
  });
});
