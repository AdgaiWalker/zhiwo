import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join, relative } from 'node:path';
import { atomicWrite } from './fsutil.js';
import { statePath } from './layout.js';
import { parseFrontmatter } from './markdown.js';
import { WINDOW_CHARS, estimateWindowTokens } from './pipeline.js';
import { redact } from './redact.js';
import { renderForExtraction, windowsOf, type SourceInput, type Turn } from './sources.js';
import { isValidSpace } from './types.js';
import type { Vault } from './vault.js';
import { listZip, openZipEntry } from './zip.js';

/**
 * Document, workspace note & Feishu (Lark) knowledge / minutes importers
 * (roadmap D3). Handles local folders/ZIPs (Feishu Docx/Markdown/Minutes,
 * Notion exports with UUID suffixes & nested ZIPs, Obsidian vaults) as well as
 * direct incremental sync via Feishu Open Platform APIs.
 */

export type DocSourceKind = 'auto' | 'feishu' | 'notion' | 'obsidian' | 'minutes';

export interface DocImportOptions {
  from?: DocSourceKind;
  space?: string;
  authoredBy?: 'me' | 'team';
  me?: string;
  localOnly?: boolean;
  extract?: boolean;
}

export interface PlannedDoc {
  id: string;
  relPath: string;
  client: 'feishu' | 'notion' | 'obsidian';
  title: string;
  space: string;
  fidelity: 'verbatim' | 'reported';
  localOnly: boolean;
  occurredAt: string;
  updatedAt: string;
  chars: number;
  redactions: number;
  turns: Turn[];
}

export interface DocImportPlan {
  docs: PlannedDoc[];
  skipped: number;
  chars: number;
  redactions: number;
  windows: number;
  tokens: { input: number; low: number; high: number };
}

export interface DocImportResult {
  imported: number;
  updated: number;
  unchanged: number;
  skipped: number;
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => String.fromCodePoint(Number.parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Convert OOXML `word/document.xml` bytes to readable Markdown without external dependencies. */
export function docxXmlToMarkdown(xml: string): string {
  const clean = xml.replace(/<w:br\b[^>]*\/>/g, '\n').replace(/<w:tab\b[^>]*\/>/g, '  ');
  const lines: string[] = [];

  const textOfXml = (snippet: string): string => {
    const parts: string[] = [];
    const textRe = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g;
    let tm: RegExpExecArray | null;
    while ((tm = textRe.exec(snippet)) !== null) parts.push(decodeXmlEntities(tm[1]!));
    return parts.join('').replace(/\r\n/g, '\n').trim();
  };

  // Match tables as a unit before standalone paragraphs so table cells render as pipe-delimited rows.
  const blockRe = /<w:tbl\b[\s\S]*?<\/w:tbl>|<w:p\b[\s\S]*?<\/w:p>/g;
  const styleRe = /<w:pStyle\b[^>]*w:val=["']([^"']+)["']/;

  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(clean)) !== null) {
    const bXml = m[0];
    if (bXml.startsWith('<w:tbl')) {
      const rowRe = /<w:tr\b[\s\S]*?<\/w:tr>/g;
      const cellRe = /<w:tc\b[\s\S]*?<\/w:tc>/g;
      let rm: RegExpExecArray | null;
      while ((rm = rowRe.exec(bXml)) !== null) {
        const cells: string[] = [];
        let cm: RegExpExecArray | null;
        while ((cm = cellRe.exec(rm[0])) !== null) {
          cells.push(textOfXml(cm[0]).replace(/\n+/g, ' '));
        }
        cellRe.lastIndex = 0;
        const rowLine = cells.join(' | ').trim();
        if (rowLine) lines.push(rowLine);
      }
      rowRe.lastIndex = 0;
      continue;
    }

    const raw = textOfXml(bXml);
    if (!raw) continue;

    const st = styleRe.exec(bXml)?.[1] ?? '';
    const hMatch = /(?:Heading|标题\s*)(\d)/i.exec(st) ?? /^(\d)$/.exec(st);
    if (/title/i.test(st)) {
      lines.push(`# ${raw}`);
    } else if (hMatch) {
      const level = Math.min(4, Math.max(1, Number(hMatch[1])));
      lines.push(`${'#'.repeat(level)} ${raw}`);
    } else if (/<w:numPr\b/.test(bXml) || /List/i.test(st)) {
      lines.push(`- ${raw}`);
    } else {
      lines.push(raw);
    }
  }
  return lines.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
}

async function readZipEntryBuffer(zipPath: string, entry: ReturnType<typeof listZip>[number]): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of openZipEntry(zipPath, entry)) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
  return Buffer.concat(chunks);
}

/** Extract Markdown text from a `.docx` file on disk using Node's built-in zip reader. */
export async function extractDocxMarkdown(docxPath: string): Promise<string> {
  const entries = listZip(docxPath);
  const docEntry = entries.find((e) => e.name === 'word/document.xml');
  if (!docEntry) return '';
  const buf = await readZipEntryBuffer(docxPath, docEntry);
  return docxXmlToMarkdown(buf.toString('utf8'));
}

async function extractDocxMarkdownFromBuffer(buf: Buffer): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'zhiwo-docx-'));
  try {
    const file = join(dir, 'doc.docx');
    writeFileSync(file, buf);
    return await extractDocxMarkdown(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Parse Feishu Minutes `.txt` or `.srt` transcripts, isolating the user's own speech when `me` is provided. */
export function parseFeishuMinutes(
  rawText: string,
  opts: { me?: string; defaultAt?: string } = {},
): { turns: Turn[]; speakers: string[]; hasUser: boolean } {
  const text = rawText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  if (!text) return { turns: [], speakers: [], hasUser: false };

  const blocks: { speaker: string; text: string }[] = [];
  const lines = text.split('\n');

  // 1) Try SRT style (`1\n00:00:01,000 --> 00:00:04,000\n张三: 好的`)
  const isSrt = lines.some((l) => /^\d{2}:\d{2}:\d{2}[,.]\d{3}\s+-->\s+\d{2}:\d{2}:\d{2}/.test(l.trim()));
  if (isSrt) {
    let curSpeaker = '发言人';
    let buf: string[] = [];
    const flush = () => {
      const content = buf.join(' ').trim();
      if (content) blocks.push({ speaker: curSpeaker, text: content });
      buf = [];
    };
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || /^\d+$/.test(line) || /^\d{2}:\d{2}:\d{2}[,.]\d{3}\s+-->/.test(line)) {
        if (!line) flush();
        continue;
      }
      const sp = /^([^\s:：]{1,32})\s*[:：]\s*(.+)$/.exec(line);
      if (sp) {
        if (buf.length && sp[1] !== curSpeaker) flush();
        curSpeaker = sp[1]!.trim();
        buf.push(sp[2]!.trim());
      } else {
        buf.push(line);
      }
    }
    flush();
  } else {
    // 2) Feishu TXT styles:
    //    `说话人 1 00:01:23` or `张三 2026-11-28 14:20:00` or `[00:01:23] 张三: 内容`
    const hdr1 = /^(.{1,32}?)\s+(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+)?\d{1,2}:\d{2}(?::\d{2})?\s*$/;
    const hdr2 = /^\[(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+)?\d{1,2}:\d{2}(?::\d{2})?\]\s*([^\s:：]{1,32})\s*[:：]?\s*(.*)$/;
    let cur: { speaker: string; parts: string[] } | null = null;
    const flush = () => {
      if (!cur) return;
      const t = cur.parts.join('\n').trim();
      if (t) blocks.push({ speaker: cur.speaker, text: t });
      cur = null;
    };
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      const m2 = hdr2.exec(trimmed);
      if (m2) {
        flush();
        cur = { speaker: m2[1]!.trim(), parts: m2[2]?.trim() ? [m2[2].trim()] : [] };
        continue;
      }
      const m1 = hdr1.exec(trimmed);
      if (m1 && !/^https?:/i.test(trimmed)) {
        flush();
        cur = { speaker: m1[1]!.trim(), parts: [] };
        continue;
      }
      if (cur && trimmed) cur.parts.push(trimmed);
      else if (!cur && trimmed && !/^关键词|^总结|^章节|^会议纪要|^文字记录/.test(trimmed)) {
        cur = { speaker: '会议记录', parts: [trimmed] };
      }
    }
    flush();
  }

  const speakers = [...new Set(blocks.map((b) => b.speaker))];
  const meLower = opts.me?.trim().toLowerCase();
  let hasUser = false;
  const turns: Turn[] = [];
  for (const b of blocks) {
    const isMe = Boolean(meLower && b.speaker.toLowerCase() === meLower);
    if (isMe) {
      hasUser = true;
      turns.push({ role: 'user', text: b.text, ...(opts.defaultAt ? { at: opts.defaultAt } : {}) });
    } else {
      turns.push({ role: 'pasted', text: `[${b.speaker}] ${b.text}`, ...(opts.defaultAt ? { at: opts.defaultAt } : {}) });
    }
  }
  return { turns, speakers, hasUser };
}

const stripNotionUuid = (name: string): string => name.replace(/\s+[0-9a-f]{32}$/i, '').trim();
const isZhiwoRecordMd = (text: string): boolean => {
  const { data } = parseFrontmatter(text);
  return typeof data.id === 'string' && typeof data.facet === 'string';
};

interface CollectedRawDoc {
  relPath: string;
  ext: '.md' | '.docx' | '.txt' | '.srt';
  mtimeIso: string;
  readText: () => Promise<string>;
}

async function collectRawDocs(targetPath: string, nestedDepth = 0): Promise<{ docs: CollectedRawDoc[]; hasObsidianMarker: boolean }> {
  const st = statSync(targetPath);
  const docs: CollectedRawDoc[] = [];
  let hasObsidianMarker = false;

  if (st.isFile()) {
    const lower = targetPath.toLowerCase();
    if (lower.endsWith('.zip') && nestedDepth < 2) {
      const entries = listZip(targetPath);
      hasObsidianMarker = entries.some((e) => /(^|\/)\.obsidian\//.test(e.name));
      for (const e of entries) {
        const name = e.name.replace(/\\/g, '/');
        if (name.endsWith('/') || /(^|\/)\./.test(name) || /(^|\/)node_modules\//.test(name)) continue;
        const ext = extname(name).toLowerCase();
        if (ext === '.zip' && nestedDepth < 1) {
          const buf = await readZipEntryBuffer(targetPath, e);
          const dir = mkdtempSync(join(tmpdir(), 'zhiwo-nzip-'));
          try {
            const subZip = join(dir, basename(name));
            writeFileSync(subZip, buf);
            const inner = await collectRawDocs(subZip, nestedDepth + 1);
            if (inner.hasObsidianMarker) hasObsidianMarker = true;
            for (const d of inner.docs) {
              const bufferedText = await d.readText();
              docs.push({ relPath: d.relPath, ext: d.ext, mtimeIso: d.mtimeIso, readText: async () => bufferedText });
            }
          } finally {
            rmSync(dir, { recursive: true, force: true });
          }
          continue;
        }
        if (ext === '.md' || ext === '.docx' || ext === '.txt' || ext === '.srt') {
          docs.push({
            relPath: name,
            ext,
            mtimeIso: new Date(st.mtimeMs).toISOString(),
            readText: async () => {
              const buf = await readZipEntryBuffer(targetPath, e);
              return ext === '.docx' ? extractDocxMarkdownFromBuffer(buf) : buf.toString('utf8');
            },
          });
        }
      }
      return { docs, hasObsidianMarker };
    }
    const ext = extname(lower);
    if (ext === '.md' || ext === '.docx' || ext === '.txt' || ext === '.srt') {
      docs.push({
        relPath: basename(targetPath),
        ext,
        mtimeIso: new Date(st.mtimeMs).toISOString(),
        readText: async () => (ext === '.docx' ? extractDocxMarkdown(targetPath) : readFileSync(targetPath, 'utf8')),
      });
    }
    return { docs, hasObsidianMarker };
  }

  hasObsidianMarker = existsSync(join(targetPath, '.obsidian'));
  const walk = (dir: string, depth: number) => {
    if (depth > 6) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const abs = join(dir, e.name);
      if (e.isDirectory()) { walk(abs, depth + 1); continue; }
      const ext = extname(e.name).toLowerCase();
      if (ext === '.md' || ext === '.docx' || ext === '.txt' || ext === '.srt') {
        const est = statSync(abs);
        docs.push({
          relPath: relative(targetPath, abs).split('\\').join('/'),
          ext,
          mtimeIso: new Date(est.mtimeMs).toISOString(),
          readText: async () => (ext === '.docx' ? extractDocxMarkdown(abs) : readFileSync(abs, 'utf8')),
        });
      }
    }
  };
  walk(targetPath, 0);
  return { docs, hasObsidianMarker };
}

function docClientFor(raw: CollectedRawDoc, from: DocSourceKind, hasObsidianMarker: boolean): 'feishu' | 'notion' | 'obsidian' {
  if (from === 'notion') return 'notion';
  if (from === 'obsidian') return 'obsidian';
  if (from === 'feishu' || from === 'minutes') return 'feishu';
  if (raw.ext === '.docx' || raw.ext === '.srt' || raw.ext === '.txt') return 'feishu';
  if (hasObsidianMarker) return 'obsidian';
  if (/\s+[0-9a-f]{32}\.md$/i.test(raw.relPath)) return 'notion';
  return 'obsidian';
}

/** Plan importing Feishu docs/minutes, Notion exports, or Obsidian notes into the sources layer. */
export async function planDocImport(targetPath: string, opts: DocImportOptions = {}): Promise<DocImportPlan> {
  const from = opts.from ?? 'auto';
  const space = opts.space?.trim() || (opts.authoredBy === 'team' ? 'work' : 'personal');
  if (!isValidSpace(space)) throw new Error(`无效空间名称：${space}`);

  const { docs: rawDocs, hasObsidianMarker } = await collectRawDocs(targetPath);
  const docs: PlannedDoc[] = [];
  let skipped = 0;
  let chars = 0;
  let redactions = 0;
  let windows = 0;
  const tokens = { input: 0, low: 0, high: 0 };

  for (const raw of rawDocs) {
    const text = (await raw.readText()).trim();
    if (!text) { skipped += 1; continue; }
    if (raw.ext === '.md' && isZhiwoRecordMd(text)) { skipped += 1; continue; }

    const client = docClientFor(raw, from, hasObsidianMarker);
    const baseName = stripNotionUuid(basename(raw.relPath, raw.ext));
    const titleMatch = raw.ext === '.md' ? /^#\s+(.+)$/m.exec(text) : null;
    const title = (titleMatch?.[1]?.trim() || baseName || raw.relPath).slice(0, 120);

    let turns: Turn[];
    let fidelity: 'verbatim' | 'reported';
    let localOnly = opts.localOnly ?? false;
    const isMinutes = from === 'minutes' || raw.ext === '.srt'
      || (raw.ext === '.txt' && (/说话人|^\[\d{1,2}:\d{2}/m.test(text) || /[^\n]+\s+\d{1,2}:\d{2}/m.test(text)));

    if (isMinutes) {
      const parsed = parseFeishuMinutes(text, { me: opts.me, defaultAt: raw.mtimeIso });
      if (!parsed.turns.length) { skipped += 1; continue; }
      turns = parsed.turns;
      fidelity = parsed.hasUser ? 'verbatim' : 'reported';
      if (opts.localOnly === undefined) localOnly = true;
    } else {
      const body = raw.ext === '.md' ? parseFrontmatter(text).body.trim() : text;
      if (!body) { skipped += 1; continue; }
      const isMe = (opts.authoredBy ?? (from === 'obsidian' ? 'me' : 'me')) === 'me';
      fidelity = isMe ? 'verbatim' : 'reported';
      turns = [{ role: isMe ? 'user' : 'pasted', text: body, at: raw.mtimeIso }];
    }

    const idHash = createHash('sha256').update(raw.relPath).digest('hex').slice(0, 8);
    const slug = baseName.replace(/[^A-Za-z0-9\u4e00-\u9fff._-]+/g, '-').slice(0, 48).replace(/^-+|-+$/g, '') || 'doc';
    const docId = `doc-${slug}-${idHash}`;

    let docChars = 0;
    let docReds = 0;
    for (const t of turns) {
      docChars += t.text.length;
      docReds += redact(t.text).redactions.reduce((n, r) => n + r.count, 0);
    }
    chars += docChars;
    redactions += docReds;
    for (const w of windowsOf({ turns, ended: true, updatedAt: raw.mtimeIso }, WINDOW_CHARS)) {
      const e = estimateWindowTokens(renderForExtraction(turns.slice(w.start, w.end)).text);
      windows += 1;
      tokens.input += e.input; tokens.low += e.low; tokens.high += e.high;
    }

    docs.push({
      id: docId,
      relPath: raw.relPath,
      client,
      title,
      space,
      fidelity,
      localOnly,
      occurredAt: raw.mtimeIso,
      updatedAt: raw.mtimeIso,
      chars: docChars,
      redactions: docReds,
      turns,
    });
  }

  return { docs, skipped, chars, redactions, windows, tokens };
}

/** Ingest planned documents into `vault.sources` (parked by default, ready for `internalize` or `--extract`). */
export async function runDocImport(vault: Vault, targetPath: string, opts: DocImportOptions = {}): Promise<DocImportResult> {
  const plan = await planDocImport(targetPath, opts);
  let imported = 0;
  let updated = 0;
  let unchanged = 0;

  for (const doc of plan.docs) {
    const input: SourceInput = {
      id: doc.id,
      client: doc.client,
      channel: 'import',
      kind: 'doc',
      fidelity: doc.fidelity,
      occurredAt: doc.occurredAt,
      updatedAt: doc.updatedAt,
      space: doc.space,
      title: doc.title,
      conversation: doc.id,
      ended: true,
      extract: opts.extract === true,
      ...(doc.localOnly ? { localOnly: true } : {}),
    };
    const r = vault.sources.ingest(input, doc.turns);
    if (r.created) imported += 1;
    else if (r.added > 0 || r.grew || r.replaced) updated += 1;
    else unchanged += 1;
  }

  vault.activity({
    action: 'import-docs',
    detail: `${basename(targetPath)}：新增 ${imported}，更新 ${updated}，未变 ${unchanged}（${opts.extract ? '会抽取' : '只存不抽取'}）`,
  });
  return { imported, updated, unchanged, skipped: plan.skipped };
}

// ---------------------------------------------------------------- Feishu Open Platform incremental sync

export interface FeishuSyncConfig {
  baseUrl: string;
  appId?: string;
  wikiSpaces: string[];
  folderTokens: string[];
  docUrls: string[];
  space: string;
  authoredBy: 'me' | 'team';
  me?: string;
  localOnly: boolean;
  extract: boolean;
  cursors: Record<string, string>;
}

const DEFAULT_FEISHU_CFG: FeishuSyncConfig = {
  baseUrl: 'https://open.feishu.cn',
  wikiSpaces: [],
  folderTokens: [],
  docUrls: [],
  space: 'work',
  authoredBy: 'me',
  localOnly: true,
  extract: false,
  cursors: {},
};

const FEISHU_FILE = 'feishu.json';

export function readFeishuConfig(root: string): FeishuSyncConfig {
  try {
    const raw = JSON.parse(readFileSync(statePath(root, FEISHU_FILE), 'utf8')) as Partial<FeishuSyncConfig>;
    return {
      ...DEFAULT_FEISHU_CFG,
      ...raw,
      wikiSpaces: Array.isArray(raw.wikiSpaces) ? raw.wikiSpaces.map(String) : [],
      folderTokens: Array.isArray(raw.folderTokens) ? raw.folderTokens.map(String) : [],
      docUrls: Array.isArray(raw.docUrls) ? raw.docUrls.map(String) : [],
      cursors: raw.cursors && typeof raw.cursors === 'object' ? { ...raw.cursors } : {},
    };
  } catch {
    return { ...DEFAULT_FEISHU_CFG, wikiSpaces: [], folderTokens: [], docUrls: [], cursors: {} };
  }
}

export function saveFeishuConfig(root: string, patch: Partial<FeishuSyncConfig>): FeishuSyncConfig {
  const cur = readFeishuConfig(root);
  const next: FeishuSyncConfig = {
    ...cur,
    ...patch,
    baseUrl: (patch.baseUrl ?? cur.baseUrl).trim().replace(/\/+$/, '') || 'https://open.feishu.cn',
    wikiSpaces: patch.wikiSpaces ?? cur.wikiSpaces,
    folderTokens: patch.folderTokens ?? cur.folderTokens,
    docUrls: patch.docUrls ?? cur.docUrls,
    cursors: patch.cursors ?? cur.cursors,
  };
  mkdirSync(statePath(root), { recursive: true });
  atomicWrite(statePath(root, FEISHU_FILE), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export interface FeishuParsedRef {
  kind: 'docx' | 'wiki' | 'minutes';
  token: string;
}

export function parseFeishuRef(input: string): FeishuParsedRef {
  const clean = input.trim();
  if (/^wiki:/i.test(clean)) return { kind: 'wiki', token: clean.slice(5).trim() };
  if (/^minutes:/i.test(clean)) return { kind: 'minutes', token: clean.slice(8).trim() };
  if (/^docx?:/i.test(clean)) return { kind: 'docx', token: clean.replace(/^docx?:/i, '').trim() };
  const wikiM = /\/wiki\/([A-Za-z0-9]+)/.exec(clean);
  if (wikiM) return { kind: 'wiki', token: wikiM[1]! };
  const minM = /\/minutes\/([A-Za-z0-9]+)/.exec(clean);
  if (minM) return { kind: 'minutes', token: minM[1]! };
  const docM = /\/docx?\/([A-Za-z0-9]+)/.exec(clean);
  if (docM) return { kind: 'docx', token: docM[1]! };
  return { kind: 'docx', token: clean };
}

function feishuBlockText(block: Record<string, any>): string {
  const payload = block.text ?? block.heading1 ?? block.heading2 ?? block.heading3 ?? block.heading4
    ?? block.heading5 ?? block.heading6 ?? block.bullet ?? block.ordered ?? block.quote ?? block.todo ?? block.code;
  const elems = Array.isArray(payload?.elements) ? payload.elements : [];
  return elems.map((el: Record<string, any>) => (
    typeof el?.text_run?.content === 'string' ? el.text_run.content
      : typeof el?.mention_user?.user_id === 'string' ? `@${el.mention_user.user_id}`
        : ''
  )).join('');
}

/** Convert Feishu Open Platform docx blocks array into clean Markdown lines. */
export function feishuBlocksToMarkdown(blocks: Record<string, any>[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    const type = b.block_type;
    const text = feishuBlockText(b).trim();
    if (!text) continue;
    if (type === 1) out.push(`# ${text}`); // page title
    else if (type >= 3 && type <= 8) out.push(`${'#'.repeat(Math.min(4, type - 2))} ${text}`);
    else if (type === 12) out.push(`- ${text}`);
    else if (type === 13) out.push(`1. ${text}`);
    else if (type === 14) out.push(`\`\`\`\n${text}\n\`\`\``);
    else if (type === 15) out.push(`> ${text}`);
    else if (type === 17) out.push(`- [ ] ${text}`);
    else out.push(text);
  }
  return out.join('\n\n').trim();
}

export interface FeishuSyncResult {
  fetched: number;
  updated: number;
  skippedUnchanged: number;
  targetsTotal: number;
  items: { token: string; kind: string; title: string; status: 'created' | 'updated' | 'unchanged' | 'skipped' | 'preview' }[];
}

/** Incrementally pull documents/wiki pages/minutes from Feishu Open Platform into `vault.sources`. */
export async function syncFeishu(
  vault: Vault,
  opts: { dryRun?: boolean; force?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<FeishuSyncResult> {
  const cfg = readFeishuConfig(vault.root);
  const fetchFn = opts.fetchImpl ?? fetch;
  const baseUrl = (process.env.ZHIWO_FEISHU_BASE_URL?.trim() || cfg.baseUrl).replace(/\/+$/, '');
  const userToken = process.env.ZHIWO_FEISHU_USER_TOKEN?.trim();
  const appId = process.env.ZHIWO_FEISHU_APP_ID?.trim() || cfg.appId;
  const appSecret = process.env.ZHIWO_FEISHU_APP_SECRET?.trim();

  if (!userToken && (!appId || !appSecret)) {
    throw new Error('缺少飞书认证信息：请设置 ZHIWO_FEISHU_APP_ID + ZHIWO_FEISHU_APP_SECRET（或 ZHIWO_FEISHU_USER_TOKEN）');
  }
  if (!cfg.wikiSpaces.length && !cfg.folderTokens.length && !cfg.docUrls.length) {
    throw new Error('还没有配置要同步的飞书目标：请先添加知识库 Space ID、云盘 Folder Token 或文档/妙记链接');
  }

  let bearer = userToken ?? '';
  if (!bearer) {
    const authRes = await fetchFn(`${baseUrl}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    });
    const authJson = (await authRes.json()) as { code?: number; msg?: string; tenant_access_token?: string };
    if (!authRes.ok || (authJson.code && authJson.code !== 0) || !authJson.tenant_access_token) {
      throw new Error(`飞书鉴权失败：${authJson.msg ?? authRes.status}`);
    }
    bearer = authJson.tenant_access_token;
  }

  const getJson = async (pathAndQuery: string): Promise<Record<string, any>> => {
    const res = await fetchFn(`${baseUrl}${pathAndQuery}`, {
      headers: { authorization: `Bearer ${bearer}` },
    });
    const j = (await res.json()) as Record<string, any>;
    if (!res.ok || (typeof j.code === 'number' && j.code !== 0)) {
      throw new Error(`飞书接口错误 (${pathAndQuery})：${j.msg ?? res.status}`);
    }
    return (j.data ?? j) as Record<string, any>;
  };

  interface TargetDoc { key: string; kind: 'docx' | 'minutes'; token: string; title: string; editTime: string }
  const targets = new Map<string, TargetDoc>();

  for (const spaceId of cfg.wikiSpaces) {
    let pageToken = '';
    do {
      const q = pageToken ? `?page_size=50&page_token=${encodeURIComponent(pageToken)}` : '?page_size=50';
      // eslint-disable-next-line no-await-in-loop
      const d = await getJson(`/open-apis/wiki/v2/spaces/${encodeURIComponent(spaceId)}/nodes${q}`);
      for (const n of Array.isArray(d.items) ? d.items : []) {
        const objType = String(n.obj_type ?? '');
        if ((objType === 'docx' || objType === 'doc') && n.obj_token) {
          const tok = String(n.obj_token);
          targets.set(`docx:${tok}`, {
            key: `docx:${tok}`,
            kind: 'docx',
            token: tok,
            title: String(n.title || tok),
            editTime: String(n.obj_edit_time ?? ''),
          });
        }
      }
      pageToken = d.has_more && d.page_token ? String(d.page_token) : '';
    } while (pageToken);
  }

  for (const folderTok of cfg.folderTokens) {
    let pageToken = '';
    do {
      const q = `?folder_token=${encodeURIComponent(folderTok)}&page_size=50${pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : ''}`;
      // eslint-disable-next-line no-await-in-loop
      const d = await getJson(`/open-apis/drive/v1/files${q}`);
      for (const f of Array.isArray(d.files) ? d.files : []) {
        const type = String(f.type ?? '');
        if ((type === 'docx' || type === 'doc') && f.token) {
          const tok = String(f.token);
          targets.set(`docx:${tok}`, {
            key: `docx:${tok}`,
            kind: 'docx',
            token: tok,
            title: String(f.name || tok),
            editTime: String(f.modified_time ?? ''),
          });
        }
      }
      pageToken = d.next_page_token ? String(d.next_page_token) : '';
    } while (pageToken);
  }

  for (const rawUrl of cfg.docUrls) {
    const ref = parseFeishuRef(rawUrl);
    if (!ref.token) continue;
    if (ref.kind === 'wiki') {
      // eslint-disable-next-line no-await-in-loop
      const node = (await getJson(`/open-apis/wiki/v2/spaces/get_node?token=${encodeURIComponent(ref.token)}`)).node as Record<string, any> | undefined;
      if (node?.obj_token) {
        const tok = String(node.obj_token);
        targets.set(`docx:${tok}`, {
          key: `docx:${tok}`,
          kind: 'docx',
          token: tok,
          title: String(node.title || tok),
          editTime: String(node.obj_edit_time ?? ''),
        });
      }
    } else {
      const key = `${ref.kind}:${ref.token}`;
      targets.set(key, { key, kind: ref.kind, token: ref.token, title: ref.token, editTime: '' });
    }
  }

  const res: FeishuSyncResult = { fetched: 0, updated: 0, skippedUnchanged: 0, targetsTotal: targets.size, items: [] };
  const nextCursors = { ...cfg.cursors };
  const space = isValidSpace(cfg.space) ? cfg.space : 'work';

  for (const t of targets.values()) {
    if (!opts.force && t.editTime && nextCursors[t.key] === t.editTime) {
      res.skippedUnchanged += 1;
      res.items.push({ token: t.token, kind: t.kind, title: t.title, status: 'skipped' });
      continue;
    }
    if (opts.dryRun) {
      res.items.push({ token: t.token, kind: t.kind, title: t.title, status: 'preview' });
      continue;
    }

    const nowIso = new Date().toISOString();
    let turns: Turn[] = [];
    let fidelity: 'verbatim' | 'reported' = cfg.authoredBy === 'me' ? 'verbatim' : 'reported';

    if (t.kind === 'minutes') {
      // eslint-disable-next-line no-await-in-loop
      const d = await getJson(`/open-apis/minutes/v1/minutes/${encodeURIComponent(t.token)}/transcript`);
      const rawTxt = typeof d.transcript === 'string'
        ? d.transcript
        : Array.isArray(d.paragraphs)
          ? d.paragraphs.map((p: Record<string, any>) => `${p.speaker?.user_name ?? '说话人'} 00:00:00\n${(p.sentences ?? []).map((s: Record<string, any>) => s.content ?? '').join('')}`).join('\n')
          : '';
      const parsed = parseFeishuMinutes(rawTxt, { me: cfg.me, defaultAt: nowIso });
      turns = parsed.turns;
      fidelity = parsed.hasUser ? 'verbatim' : 'reported';
    } else {
      let blocks: Record<string, any>[] = [];
      try {
        let pageToken = '';
        do {
          const q = `?page_size=200${pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : ''}`;
          // eslint-disable-next-line no-await-in-loop
          const bd = await getJson(`/open-apis/docx/v1/documents/${encodeURIComponent(t.token)}/blocks${q}`);
          if (Array.isArray(bd.items)) blocks.push(...bd.items);
          pageToken = bd.has_more && bd.page_token ? String(bd.page_token) : '';
        } while (pageToken);
      } catch { /* fallback to raw_content */ }
      let md = feishuBlocksToMarkdown(blocks);
      if (!md) {
        // eslint-disable-next-line no-await-in-loop
        const raw = await getJson(`/open-apis/docx/v1/documents/${encodeURIComponent(t.token)}/raw_content`);
        md = String(raw.content ?? '').trim();
      }
      if (md) {
        const isMe = cfg.authoredBy === 'me';
        fidelity = isMe ? 'verbatim' : 'reported';
        turns = [{ role: isMe ? 'user' : 'pasted', text: md, at: nowIso }];
      }
    }

    if (!turns.length) {
      res.items.push({ token: t.token, kind: t.kind, title: t.title, status: 'skipped' });
      continue;
    }

    const r = vault.sources.ingest({
      id: `feishu-${t.kind}-${t.token}`,
      client: 'feishu',
      channel: 'api',
      kind: 'doc',
      fidelity,
      occurredAt: t.editTime && /^\d+$/.test(t.editTime) ? new Date(Number(t.editTime) * 1000).toISOString() : nowIso,
      updatedAt: nowIso,
      space,
      title: t.title,
      conversation: `feishu-${t.kind}-${t.token}`,
      ended: true,
      extract: cfg.extract,
      ...(cfg.localOnly ? { localOnly: true } : {}),
    }, turns);

    if (r.created) res.fetched += 1;
    else if (r.added > 0 || r.grew || r.replaced) res.updated += 1;
    if (t.editTime) nextCursors[t.key] = t.editTime;
    res.items.push({
      token: t.token,
      kind: t.kind,
      title: t.title,
      status: r.created ? 'created' : (r.added > 0 || r.grew || r.replaced) ? 'updated' : 'unchanged',
    });
  }

  if (!opts.dryRun) {
    saveFeishuConfig(vault.root, { cursors: nextCursors });
    vault.activity({
      action: 'feishu-sync',
      detail: `飞书同步：新增 ${res.fetched}，更新 ${res.updated}，跳过未改 ${res.skippedUnchanged}`,
    });
  }
  return res;
}
