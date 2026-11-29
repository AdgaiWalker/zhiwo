import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  Vault, planDocImport, readFeishuConfig, runDocImport, saveFeishuConfig, syncFeishu,
} from './index.js';
import {
  docxXmlToMarkdown, extractDocxMarkdown, feishuBlocksToMarkdown, parseFeishuMinutes, parseFeishuRef,
} from './feishu.js';

let root: string;
let vault: Vault;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'zhiwo-feishu-'));
  Vault.init(join(root, 'vault'));
  vault = Vault.open(join(root, 'vault'));
});

afterEach(() => {
  vault.close();
  delete process.env.ZHIWO_FEISHU_APP_ID;
  delete process.env.ZHIWO_FEISHU_APP_SECRET;
  delete process.env.ZHIWO_FEISHU_USER_TOKEN;
  delete process.env.ZHIWO_FEISHU_BASE_URL;
  rmSync(root, { recursive: true, force: true });
});

function writeZip(path: string, files: Record<string, string | Buffer>, method: 0 | 8 = 8): void {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, raw] of Object.entries(files)) {
    const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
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
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(locals.length / 3, 8);
  eocd.writeUInt16LE(locals.length / 3, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  writeFileSync(path, Buffer.concat([...locals, cd, eocd]));
}

describe('docx & Feishu Minutes parsers', () => {
  it('converts OOXML word/document.xml and zipped .docx into clean Markdown without external packages', async () => {
    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<w:document><w:body>',
      '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>架构评审 &amp; 结论</w:t></w:r></w:p>',
      '<w:p><w:pPr><w:pStyle w:val="ListParagraph"/></w:pPr><w:r><w:t>统一用 TypeScript &lt;strict&gt;</w:t></w:r></w:p>',
      '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>模块</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>状态</w:t></w:r></w:p></w:tc></w:tr>',
      '<w:tr><w:tc><w:p><w:r><w:t>core</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>done</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
      '</w:body></w:document>',
    ].join('');

    const md = docxXmlToMarkdown(xml);
    expect(md).toContain('# 架构评审 & 结论');
    expect(md).toContain('- 统一用 TypeScript <strict>');
    expect(md).toContain('core | done');

    const docxPath = join(root, 'review.docx');
    writeZip(docxPath, { '[Content_Types].xml': '<Types/>', 'word/document.xml': xml });
    const extracted = await extractDocxMarkdown(docxPath);
    expect(extracted).toContain('# 架构评审 & 结论');
    expect(extracted).toContain('- 统一用 TypeScript <strict>');
  });

  it('isolates own speech in Feishu Minutes .txt and .srt transcripts when --me is supplied', () => {
    const txt = [
      '说话人 1 00:00:02',
      '我们先对齐下周上线节奏。',
      '阿青 00:00:15',
      '发布前必须跑完回归测试，这是底线。',
      '说话人 2 00:00:28',
      '收到，我来补测试。',
    ].join('\n');
    const parsedTxt = parseFeishuMinutes(txt, { me: '阿青', defaultAt: '2026-11-28T10:00:00Z' });
    expect(parsedTxt.hasUser).toBe(true);
    expect(parsedTxt.turns.map((t) => [t.role, t.text])).toEqual([
      ['pasted', '[说话人 1] 我们先对齐下周上线节奏。'],
      ['user', '发布前必须跑完回归测试，这是底线。'],
      ['pasted', '[说话人 2] 收到，我来补测试。'],
    ]);

    const srt = [
      '1',
      '00:00:01,000 --> 00:00:04,000',
      '阿青: 我偏好文档先写结论',
      '',
      '2',
      '00:00:05,000 --> 00:00:08,000',
      '同事: 同意，表格更直观',
    ].join('\n');
    const parsedSrt = parseFeishuMinutes(srt, { me: '阿青' });
    expect(parsedSrt.hasUser).toBe(true);
    expect(parsedSrt.turns[0]!.role).toBe('user');
    expect(parsedSrt.turns[1]!.role).toBe('pasted');
  });
});

describe('local doc, Notion & Obsidian importers', () => {
  it('strips Notion UUID suffixes, unwinds nested ZIPs, skips Zhiwo records, and respects team vs me', async () => {
    const notionInner = join(root, 'inner-notion.zip');
    writeZip(notionInner, {
      '工作规范 0123456789abcdef0123456789abcdef.md': '# 工作规范\n\n接口密钥 token=sk-secret-value-123456 严禁入库。',
    });
    const outerZip = join(root, 'export-bundle.zip');
    writeZip(outerZip, {
      'Export-1.zip': readFileSync(notionInner),
      'ObsidianVault/.obsidian/app.json': '{}',
      'ObsidianVault/架构日记.md': '# 架构日记\n\n选择 SQLite FTS5 作为索引底座。',
      'ObsidianVault/20261128-aaaabbbb.md': '---\nid: 20261128-aaaabbbb\nfacet: decision\n---\n# 应被跳过\n',
      '会议妙记.srt': '1\n00:00:01,000 --> 00:00:03,000\n阿青: 下周做灰测\n',
    });

    const plan = await planDocImport(outerZip, { me: '阿青', authoredBy: 'team' });
    expect(plan.skipped).toBe(1);
    expect(plan.redactions).toBeGreaterThanOrEqual(1);
    expect(plan.docs).toHaveLength(3);
    const srtDoc = plan.docs.find((d) => d.relPath.endsWith('.srt'))!;
    expect(srtDoc.localOnly).toBe(true);
    expect(srtDoc.fidelity).toBe('verbatim');

    const mdDoc = plan.docs.find((d) => d.relPath.endsWith('架构日记.md'))!;
    expect(mdDoc.fidelity).toBe('reported');
    expect(mdDoc.space).toBe('work');

    const firstRun = await runDocImport(vault, outerZip, { me: '阿青', authoredBy: 'team' });
    expect(firstRun.imported).toBe(3);
    const secondRun = await runDocImport(vault, outerZip, { me: '阿青', authoredBy: 'team' });
    expect(secondRun.unchanged).toBe(3);
    expect(vault.sources.list().length).toBe(3);

    // Folder Obsidian auto-detection
    const obsDir = join(root, 'obsidian-dir');
    mkdirSync(join(obsDir, '.obsidian'), { recursive: true });
    writeFileSync(join(obsDir, '读书笔记.md'), '# 读书笔记\n\n保持函数短小。');
    const dirPlan = await planDocImport(obsDir);
    expect(dirPlan.docs[0]!.client).toBe('obsidian');
    expect(dirPlan.docs[0]!.fidelity).toBe('verbatim');
  });
});

describe('Feishu Open Platform incremental sync', () => {
  it('parses Feishu URLs/blocks, persists config/cursors, skips unchanged revisions, and honors force', async () => {
    expect(parseFeishuRef('https://my.feishu.cn/wiki/wikcnAbc123')).toEqual({ kind: 'wiki', token: 'wikcnAbc123' });
    expect(parseFeishuRef('https://my.feishu.cn/docx/doxcnXyz789?from=from_copylink')).toEqual({ kind: 'docx', token: 'doxcnXyz789' });
    expect(parseFeishuRef('https://my.feishu.cn/minutes/obcnMin456')).toEqual({ kind: 'minutes', token: 'obcnMin456' });

    expect(feishuBlocksToMarkdown([
      { block_type: 1, heading1: { elements: [{ text_run: { content: '研发手册' } }] } },
      { block_type: 12, bullet: { elements: [{ text_run: { content: '发布审批由' } }, { mention_user: { user_id: 'ou_1' } }] } },
    ])).toBe('# 研发手册\n\n- 发布审批由@ou_1');

    process.env.ZHIWO_FEISHU_APP_ID = 'cli_test_app';
    process.env.ZHIWO_FEISHU_APP_SECRET = 'sec_test_123';
    saveFeishuConfig(vault.root, {
      wikiSpaces: ['sp_team'],
      folderTokens: ['fld_drive'],
      docUrls: ['https://my.feishu.cn/minutes/obcnMin999'],
      space: 'work',
      authoredBy: 'team',
      me: '阿青',
      localOnly: true,
    });
    expect(readFeishuConfig(vault.root).wikiSpaces).toEqual(['sp_team']);

    let blockFetchCount = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-token-1' }), { status: 200 });
      }
      if (url.includes('/open-apis/wiki/v2/spaces/sp_team/nodes')) {
        return new Response(JSON.stringify({
          code: 0,
          data: {
            has_more: false,
            items: [{ node_token: 'wk1', obj_token: 'doc_wiki_1', obj_type: 'docx', title: '团队规范', obj_edit_time: '1700000100' }],
          },
        }), { status: 200 });
      }
      if (url.includes('/open-apis/drive/v1/files')) {
        return new Response(JSON.stringify({
          code: 0,
          data: {
            has_more: false,
            files: [{ token: 'doc_fld_1', type: 'docx', name: '部署清单', modified_time: '1700000200' }],
          },
        }), { status: 200 });
      }
      if (url.includes('/open-apis/docx/v1/documents/') && url.includes('/blocks')) {
        blockFetchCount += 1;
        return new Response(JSON.stringify({
          code: 0,
          data: {
            has_more: false,
            items: [{ block_type: 2, text: { elements: [{ text_run: { content: '每周三下午发布版本。' } }] } }],
          },
        }), { status: 200 });
      }
      if (url.includes('/open-apis/minutes/v1/minutes/obcnMin999/transcript')) {
        return new Response(JSON.stringify({
          code: 0,
          data: { transcript: '阿青 00:00:01\n飞书妙记也要走 localOnly。\n同事 00:00:05\n了解。' },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 404, msg: `unhandled: ${url}` }), { status: 404 });
    };

    const dry = await syncFeishu(vault, { dryRun: true, fetchImpl: mockFetch });
    expect(dry.targetsTotal).toBe(3);
    expect(dry.items.every((i) => i.status === 'preview')).toBe(true);
    expect(blockFetchCount).toBe(0);

    const first = await syncFeishu(vault, { fetchImpl: mockFetch });
    expect(first.fetched).toBe(3);
    expect(first.skippedUnchanged).toBe(0);
    expect(blockFetchCount).toBe(2);
    const sources = vault.sources.list({ client: 'feishu' });
    expect(sources).toHaveLength(3);
    expect(sources.every((s) => s.localOnly === true)).toBe(true);

    // Second run: doc_wiki_1 & doc_fld_1 have editTime cursors -> skipped without refetching blocks
    const second = await syncFeishu(vault, { fetchImpl: mockFetch });
    expect(second.skippedUnchanged).toBe(2);
    expect(blockFetchCount).toBe(2);

    // Force run ignores cursors
    const forced = await syncFeishu(vault, { force: true, fetchImpl: mockFetch });
    expect(forced.skippedUnchanged).toBe(0);
    expect(blockFetchCount).toBe(4);
  });
});
