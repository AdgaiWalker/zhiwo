import { createReadStream, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { importDrafts, parseImport } from './extract.js';
import { embedderFromEnv } from './lib/embedClient.js';
import { isLlmLocal } from './lib/llmClient.js';
import { WINDOW_CHARS, estimateWindowTokens } from './pipeline.js';
import { redact } from './redact.js';
import { renderForExtraction, windowsOf, type IngestResult, type Turn } from './sources.js';
import { cleanUserText } from './transcripts.js';
import type { Vault } from './vault.js';
import { jsonArrayElements, listZip, openZipEntry } from './zip.js';

/**
 * Importing official data exports (plan step 1, M10; backlog E4): the whole
 * chat history of a web assistant, verbatim. Neither vendor documents the
 * format, and variants exist, so the parsers accept every shape seen in the
 * wild and skip what they do not understand instead of failing.
 *
 *  - ChatGPT (Settings → Data controls → Export): a zip with
 *    `conversations.json`, or `conversations-0.json`, `-1`, … for large
 *    accounts. Each conversation is a TREE (`mapping`): edits and regenerations
 *    are branches. The thread the user actually saw is the path from
 *    `current_node` back to the root.
 *  - Claude (Settings → Privacy → Export data): a zip with `conversations.json`.
 *    Messages under `chat_messages` (or `messages`), speaker in `sender` (or
 *    `role`), text in `text` (or `content[].text`); attachment text arrives as
 *    `attachments[].extracted_content`.
 *
 *  - Gemini (Google Takeout → My Activity → Gemini Apps, JSON format): NOT
 *    conversations but one activity entry per prompt (`title` "Prompted …",
 *    the answer as HTML in `safeHtmlItem`). Entries are sorted by time and cut
 *    into conversations wherever two are more than 30 minutes apart; a
 *    conversation's id is its first entry's time, so a later Takeout of the
 *    same account extends it instead of duplicating it.
 *
 * Large files are streamed one conversation at a time.
 */

export type ExportFormat =
  | 'chatgpt'
  | 'claude'
  | 'gemini'
  | 'deepseek'
  | 'grok'
  | 'markdown-chat'
  | 'twitter'
  | 'wechat'
  | 'generic';

/** Source client names for imported web chats and archives. */
const EXPORT_CLIENT: Record<ExportFormat, string> = {
  chatgpt: 'chatgpt',
  claude: 'claude-ai',
  gemini: 'gemini',
  deepseek: 'deepseek',
  grok: 'grok',
  'markdown-chat': 'imported-md',
  twitter: 'twitter',
  wechat: 'wechat',
  generic: 'imported',
};

export interface ExportedConversation {
  format: ExportFormat;
  id: string;
  title?: string;
  startedAt: string;
  updatedAt: string;
  turns: Turn[];
  /** Messages left out because their speaker could not be told (generic formats only). */
  skipped?: number;
}

const iso = (v: unknown): string | undefined => {
  if (typeof v === 'number' && Number.isFinite(v)) return new Date(v < 1e12 ? v * 1000 : v).toISOString();
  if (typeof v === 'string' && v) { const t = Date.parse(v); return Number.isFinite(t) ? new Date(t).toISOString() : undefined; }
  return undefined;
};

function push(turns: Turn[], t: Turn): void {
  const text = t.text.trim();
  if (!text) return;
  const last = turns[turns.length - 1];
  if (last && last.role === t.role && t.role === 'assistant') last.text = `${last.text}\n\n${text}`;
  else turns.push({ ...t, text });
}

function detectFormat(conversation: unknown): ExportFormat | null {
  if (!conversation || typeof conversation !== 'object') return null;
  const c = conversation as Record<string, unknown>;
  if (c.conversation && typeof c.conversation === 'object' && Array.isArray(c.responses)) return 'grok';
  if (c.mapping && typeof c.mapping === 'object') {
    const nodes = Object.values(c.mapping as Record<string, Record<string, unknown>>);
    const hasDeepSeekFragments = nodes.some((n) => Array.isArray((n?.message as Record<string, unknown> | undefined)?.fragments));
    return hasDeepSeekFragments ? 'deepseek' : 'chatgpt';
  }
  if (Array.isArray(c.messages) && c.messages.some((m) => Array.isArray((m as Record<string, unknown>)?.fragments))) return 'deepseek';
  if (Array.isArray(c.chat_messages) || (Array.isArray(c.messages) && (c.uuid || c.name !== undefined))) return 'claude';
  return null;
}

export function parseDeepSeekExport(raw: unknown): ExportedConversation | null {
  const c = raw as Record<string, any>;
  if (!c || typeof c !== 'object') return null;
  const turns: Turn[] = [];
  const pushFragments = (frags: unknown[], at?: string) => {
    for (const f of frags) {
      if (!f || typeof f !== 'object') continue;
      const frag = f as Record<string, unknown>;
      const type = String(frag.type ?? '').toUpperCase();
      const text = typeof frag.content === 'string' ? frag.content : '';
      if (!text.trim()) continue;
      if (type === 'REQUEST' || type === 'USER') {
        for (const t of cleanUserText(text)) push(turns, { ...t, ...(at ? { at } : {}) });
      } else if (type === 'RESPONSE' || type === 'ASSISTANT') {
        push(turns, { role: 'assistant', text, ...(at ? { at } : {}) });
      }
    }
  };

  if (c.mapping && typeof c.mapping === 'object') {
    const mapping = c.mapping as Record<string, { message?: Record<string, any> | null; parent?: string | null; children?: string[] }>;
    let node: string | null | undefined = c.current_node;
    if (!node || !mapping[node]) {
      const leaves = Object.entries(mapping).filter(([, n]) => !n.children?.length);
      leaves.sort((a, b) => Date.parse(String(a[1].message?.inserted_at ?? 0)) - Date.parse(String(b[1].message?.inserted_at ?? 0)));
      node = leaves.at(-1)?.[0];
    }
    const path: Record<string, any>[] = [];
    const seen = new Set<string>();
    while (node && mapping[node] && !seen.has(node)) {
      seen.add(node);
      if (mapping[node]!.message) path.push(mapping[node]!.message!);
      node = mapping[node]!.parent ?? null;
    }
    if (path.length) path.reverse();
    else {
      // Fallback: walk BFS/DFS from root children when `parent` links are absent.
      const queue = ['root', ...(mapping.root?.children ?? [])];
      const visited = new Set<string>();
      while (queue.length) {
        const key = queue.shift()!;
        if (visited.has(key) || !mapping[key]) continue;
        visited.add(key);
        if (mapping[key]!.message) path.push(mapping[key]!.message!);
        for (const ch of mapping[key]!.children ?? []) queue.push(ch);
      }
    }
    for (const m of path) {
      const at = iso(m.inserted_at ?? m.create_time ?? m.created_at);
      if (Array.isArray(m.fragments)) pushFragments(m.fragments, at);
      else if (typeof m.content === 'string') {
        const r = String(m.role ?? m.sender ?? '').toLowerCase();
        if (r === 'user' || r === 'human') for (const t of cleanUserText(m.content)) push(turns, { ...t, ...(at ? { at } : {}) });
        else if (r === 'assistant') push(turns, { role: 'assistant', text: m.content, ...(at ? { at } : {}) });
      }
    }
  } else if (Array.isArray(c.messages)) {
    for (const m of c.messages) {
      const at = iso(m.inserted_at ?? m.create_time ?? m.created_at);
      if (Array.isArray(m.fragments)) pushFragments(m.fragments, at);
      else if (typeof m.content === 'string') {
        const r = String(m.role ?? '').toLowerCase();
        if (r === 'user') for (const t of cleanUserText(m.content)) push(turns, { ...t, ...(at ? { at } : {}) });
        else if (r === 'assistant') push(turns, { role: 'assistant', text: m.content, ...(at ? { at } : {}) });
      }
    }
  }
  const id = String(c.id ?? c.chat_session_id ?? c.conversation_id ?? '');
  if (!id || !turns.length) return null;
  const startedAt = iso(c.inserted_at ?? c.create_time ?? c.created_at) ?? turns[0]?.at ?? new Date().toISOString();
  return {
    format: 'deepseek',
    id,
    title: typeof c.title === 'string' && c.title ? c.title : undefined,
    startedAt,
    updatedAt: iso(c.updated_at ?? c.update_time) ?? turns.at(-1)?.at ?? startedAt,
    turns,
  };
}

export function parseGrokExport(raw: unknown): ExportedConversation | null {
  if (!raw || typeof raw !== 'object') return null;
  const root = raw as Record<string, any>;
  const convMeta = (root.conversation && typeof root.conversation === 'object' ? root.conversation : root) as Record<string, any>;
  const items = (Array.isArray(root.responses) ? root.responses : Array.isArray(root.messages) ? root.messages : []) as Record<string, any>[];
  const msgs = items.map((x) => (x?.response && typeof x.response === 'object' ? x.response : x) as Record<string, any>);
  msgs.sort((a, b) => (iso(a.create_time ?? a.created_at) ?? '').localeCompare(iso(b.create_time ?? b.created_at) ?? ''));
  const turns: Turn[] = [];
  for (const m of msgs) {
    const who = String(m.sender ?? m.role ?? '').toLowerCase();
    const text = typeof m.message === 'string' ? m.message : typeof m.text === 'string' ? m.text : typeof m.content === 'string' ? m.content : '';
    const at = iso(m.create_time ?? m.created_at ?? m.timestamp);
    if (!text.trim()) continue;
    if (who === 'human' || who === 'user') {
      for (const t of cleanUserText(text)) push(turns, { ...t, ...(at ? { at } : {}) });
    } else if (who === 'grok' || who === 'assistant' || who === 'ai') {
      push(turns, { role: 'assistant', text, ...(at ? { at } : {}) });
    }
  }
  const id = String(convMeta.id ?? convMeta.conversation_id ?? '');
  if (!id || !turns.length) return null;
  const startedAt = iso(convMeta.create_time ?? convMeta.created_at) ?? turns[0]?.at ?? new Date().toISOString();
  return {
    format: 'grok',
    id,
    title: typeof convMeta.title === 'string' && convMeta.title ? convMeta.title : undefined,
    startedAt,
    updatedAt: iso(convMeta.modify_time ?? convMeta.update_time ?? convMeta.updated_at) ?? turns.at(-1)?.at ?? startedAt,
    turns,
  };
}

const MD_TURN_RE = /^(?:#{1,4}\s*|\*\*\s*)?(User|Human|You|Me|我|提问|Assistant|AI|ChatGPT|Claude|DeepSeek|Kimi|豆包|元宝|Grok|Gemini|Perplexity|Model)(?:\s*\*\*)?\s*[:：]?\s*(.*)$/i;
const MD_USER_WHO = /^(user|human|you|me|我|提问)$/i;

/** Parse exported chat Markdown (`## User` / `**ChatGPT:**` etc.). Returns null for ordinary prose Markdown. */
export function parseMarkdownChat(rawText: string, fallbackId = 'markdown-chat'): ExportedConversation | null {
  const clean = rawText.replace(/\r\n/g, '\n');
  let title: string | undefined;
  let dateHint: string | undefined;
  let body = clean;
  const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(clean);
  if (fm) {
    const tMatch = /^title:\s*(.+)$/m.exec(fm[1]!);
    if (tMatch) title = tMatch[1]!.replace(/^['"]|['"]$/g, '').trim();
    const dMatch = /^(?:date|created|occurred_at):\s*(.+)$/m.exec(fm[1]!);
    if (dMatch) dateHint = iso(dMatch[1]!.replace(/^['"]|['"]$/g, '').trim());
    body = clean.slice(fm[0].length);
  }
  const lines = body.split('\n');
  let curRole: 'user' | 'assistant' | null = null;
  let curLines: string[] = [];
  const rawTurns: { role: 'user' | 'assistant'; text: string }[] = [];
  const sawRoles = new Set<string>();

  const flush = () => {
    if (!curRole) return;
    const text = curLines.join('\n').trim();
    if (text) rawTurns.push({ role: curRole, text });
    curLines = [];
  };

  for (const line of lines) {
    if (!title && /^#\s+(.+)/.test(line) && !MD_TURN_RE.test(line)) {
      title = line.replace(/^#\s+/, '').trim();
      continue;
    }
    const m = MD_TURN_RE.exec(line.trim());
    // Require either heading `#` or `**` bold marker or explicit `:` separator on short single speaker tag lines.
    const looksLikeSpeakerLine = m && (
      line.trim().startsWith('#') || line.trim().startsWith('**') || line.trim().includes(':') || line.trim().includes('：') || !m[2]
    );
    if (m && looksLikeSpeakerLine) {
      flush();
      curRole = MD_USER_WHO.test(m[1]!) ? 'user' : 'assistant';
      sawRoles.add(curRole);
      if (m[2]?.trim()) curLines.push(m[2].trim());
      continue;
    }
    if (curRole) curLines.push(line);
  }
  flush();

  if (rawTurns.length < 2 || sawRoles.size < 2) return null;
  const turns: Turn[] = [];
  const ts = dateHint ?? new Date().toISOString();
  for (const t of rawTurns) {
    if (t.role === 'user') for (const p of cleanUserText(t.text)) push(turns, { ...p, at: ts });
    else push(turns, { role: 'assistant', text: t.text, at: ts });
  }
  if (!turns.length) return null;
  return { format: 'markdown-chat', id: fallbackId, title, startedAt: ts, updatedAt: ts, turns };
}

/** Parse X/Twitter `tweets.js` / `tweet.js` into monthly verbatim user journals. */
export function parseTwitterArchive(rawText: string): ExportedConversation[] {
  const stripped = rawText.trim().replace(/^window\.YTD\.[^\s=]+\s*=\s*/, '');
  let arr: unknown;
  try { arr = JSON.parse(stripped); } catch { return []; }
  if (!Array.isArray(arr)) return [];

  const rows: { id: string; at: string; text: string }[] = [];
  for (const entry of arr) {
    const t = ((entry as Record<string, any>)?.tweet ?? entry) as Record<string, any>;
    if (!t || typeof t !== 'object') continue;
    const text = String(t.full_text ?? t.text ?? '').trim();
    if (!text || text.startsWith('RT @')) continue;
    const at = iso(t.created_at) ?? new Date().toISOString();
    rows.push({ id: String(t.id_str ?? t.id ?? ''), at, text });
  }
  rows.sort((a, b) => a.at.localeCompare(b.at));
  const byMonth = new Map<string, { id: string; at: string; text: string }[]>();
  for (const r of rows) {
    const month = r.at.slice(0, 7);
    byMonth.set(month, [...(byMonth.get(month) ?? []), r]);
  }
  return [...byMonth.entries()].map(([month, group]) => ({
    format: 'twitter' as const,
    id: `twitter-${month}`,
    title: `Twitter 推文归档 (${month})`,
    startedAt: group[0]!.at,
    updatedAt: group.at(-1)!.at,
    turns: group.map((g) => ({ role: 'user' as const, text: g.text, at: g.at })),
  }));
}

function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuote = false;
  const clean = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i]!;
    if (inQuote) {
      if (ch === '"' && clean[i + 1] === '"') { cell += '"'; i += 1; }
      else if (ch === '"') inQuote = false;
      else cell += ch;
    } else if (ch === '"') {
      inQuote = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

/** Parse WeChat JSON / CSV / TXT exports while separating own messages via `IsSender` or `me`. */
export function parseWeChatExport(rawText: string, fallbackId = 'wechat', me?: string): ExportedConversation[] {
  const trimmed = rawText.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return [];

  interface WcMsg { conv: string; isUser: boolean | null; speaker: string; text: string; at?: string }
  const msgs: WcMsg[] = [];
  const parseSenderFlag = (v: unknown): boolean | null => (
    v === 1 || v === '1' || v === true ? true : v === 0 || v === '0' || v === false ? false : null
  );

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : ((parsed as Record<string, unknown>)?.messages ?? (parsed as Record<string, unknown>)?.records ?? []) as unknown[];
      if (Array.isArray(list)) {
        for (const item of list) {
          if (!item || typeof item !== 'object') continue;
          const m = item as Record<string, unknown>;
          const text = String(m.StrContent ?? m.content ?? m.text ?? m.msg ?? '').trim();
          if (!text) continue;
          const speaker = String(m.NickName ?? m.senderName ?? m.sender ?? m.Talker ?? m.talker ?? '').trim();
          const flag = parseSenderFlag(m.IsSender ?? m.is_sender ?? m.isSelf);
          const isUser = flag !== null ? flag : me && speaker ? speaker.toLowerCase() === me.toLowerCase() : null;
          msgs.push({
            conv: String(m.talker ?? m.Talker ?? m.chat_id ?? fallbackId),
            isUser,
            speaker: speaker || (isUser ? '我' : '对方'),
            text,
            at: iso(m.CreateTime ?? m.create_time ?? m.timestamp ?? m.time),
          });
        }
      }
    } catch { /* fall through */ }
  } else {
    const csvRows = parseCsvRows(trimmed);
    const header = csvRows[0]?.map((h) => h.trim().toLowerCase()) ?? [];
    const findCol = (names: string[]): number => {
      for (const n of names) {
        const idx = header.indexOf(n);
        if (idx >= 0) return idx;
      }
      return -1;
    };
    const colText = findCol(['strcontent', 'content', 'text', 'message', 'msg']);
    if (csvRows.length >= 2 && colText >= 0) {
      const colFlag = findCol(['issender', 'is_sender', 'is_self', 'isself']);
      const colSpeaker = findCol(['nickname', 'sender_name', 'sender', 'from', 'talker']);
      const colTime = findCol(['createtime', 'create_time', 'strtime', 'time', 'timestamp']);
      const colTalker = findCol(['talker', 'talkerid', 'chat', 'room']);
      for (const row of csvRows.slice(1)) {
        const text = (row[colText] ?? '').trim();
        if (!text) continue;
        const speaker = colSpeaker >= 0 ? (row[colSpeaker] ?? '').trim() : '';
        const flag = colFlag >= 0 ? parseSenderFlag(row[colFlag]?.trim()) : null;
        const isUser = flag !== null ? flag : me && speaker ? speaker.toLowerCase() === me.toLowerCase() : null;
        msgs.push({
          conv: colTalker >= 0 && row[colTalker]?.trim() ? row[colTalker]!.trim() : fallbackId,
          isUser,
          speaker: speaker || (isUser ? '我' : '对方'),
          text,
          at: colTime >= 0 ? iso(row[colTime]?.trim()) : undefined,
        });
      }
    } else {
      // Plain text lines: `YYYY-MM-DD HH:mm:ss 发言人` followed by content lines
      const headerRe = /^(\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?)\s+(.+)$/;
      let cur: { at?: string; speaker: string; lines: string[] } | null = null;
      const flushTxt = () => {
        if (!cur) return;
        const text = cur.lines.join('\n').trim();
        if (text) {
          const isUser = me ? cur.speaker.toLowerCase() === me.toLowerCase() : null;
          msgs.push({ conv: fallbackId, isUser, speaker: cur.speaker, text, at: cur.at });
        }
        cur = null;
      };
      for (const line of trimmed.split('\n')) {
        const m = headerRe.exec(line.trim());
        if (m) {
          flushTxt();
          cur = { at: iso(m[1]!.replace(/\//g, '-')), speaker: m[2]!.trim(), lines: [] };
        } else if (cur) {
          cur.lines.push(line);
        }
      }
      flushTxt();
    }
  }

  if (!msgs.length) return [];
  const groups = new Map<string, WcMsg[]>();
  for (const m of msgs) groups.set(m.conv, [...(groups.get(m.conv) ?? []), m]);
  const out: ExportedConversation[] = [];
  for (const [conv, group] of groups) {
    group.sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''));
    const turns: Turn[] = [];
    let skipped = 0;
    for (const m of group) {
      if (m.isUser === null) { skipped += 1; continue; }
      if (m.isUser) {
        for (const t of cleanUserText(m.text)) push(turns, { ...t, ...(m.at ? { at: m.at } : {}) });
      } else {
        push(turns, { role: 'assistant', text: `[${m.speaker}] ${m.text}`, ...(m.at ? { at: m.at } : {}) });
      }
    }
    const startedAt = group.find((g) => g.at)?.at ?? new Date().toISOString();
    const updatedAt = [...group].reverse().find((g) => g.at)?.at ?? startedAt;
    if (turns.length || skipped) {
      out.push({
        format: 'wechat',
        id: `wc-${conv.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 60)}`,
        title: `微信对话 (${conv})`,
        startedAt,
        updatedAt,
        turns,
        ...(skipped ? { skipped } : {}),
      });
    }
  }
  return out;
}

/** Content types that are the assistant's working, not what it said. */
const CHATGPT_SKIP = new Set([
  'user_editable_context', 'model_editable_context', 'tether_browsing_display', 'tether_quote', 'thoughts',
  'reasoning_recap', 'system_error', 'execution_output', 'sonic_webpage',
]);

function chatgptText(content: Record<string, any> | undefined): string {
  if (!content || CHATGPT_SKIP.has(content.content_type)) return '';
  if (Array.isArray(content.parts)) {
    return content.parts.map((p: unknown) => (typeof p === 'string' ? p
      : p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' ? (p as { text: string }).text : '')).join('\n');
  }
  return typeof content.text === 'string' ? content.text : '';
}

export function parseChatGPT(raw: unknown): ExportedConversation | null {
  const c = raw as Record<string, any>;
  const mapping = (c?.mapping ?? {}) as Record<string, { message?: Record<string, any> | null; parent?: string | null; children?: string[] }>;
  // The visible thread: from the current leaf back to the root.
  let node: string | null | undefined = c.current_node;
  if (!node || !mapping[node]) {
    // No current_node: take the most recent leaf.
    const leaves = Object.entries(mapping).filter(([, n]) => !n.children?.length);
    leaves.sort((a, b) => (a[1].message?.create_time ?? 0) - (b[1].message?.create_time ?? 0));
    node = leaves.at(-1)?.[0];
  }
  const path: Record<string, any>[] = [];
  const seen = new Set<string>();
  while (node && mapping[node] && !seen.has(node)) {
    seen.add(node);
    if (mapping[node]!.message) path.push(mapping[node]!.message!);
    node = mapping[node]!.parent ?? null;
  }
  path.reverse();
  const turns: Turn[] = [];
  for (const m of path) {
    if (m.metadata?.is_visually_hidden_from_conversation) continue;
    const role = m.author?.role;
    const at = iso(m.create_time);
    const text = chatgptText(m.content);
    if (role === 'user') {
      for (const t of cleanUserText(text)) push(turns, { ...t, ...(at ? { at } : {}) });
    } else if (role === 'assistant' && (m.recipient === undefined || m.recipient === 'all')) {
      push(turns, { role: 'assistant', text, ...(at ? { at } : {}) });
    }
  }
  const id = String(c.conversation_id ?? c.id ?? '');
  if (!id) return null;
  const startedAt = iso(c.create_time) ?? turns[0]?.at ?? new Date(0).toISOString();
  return {
    format: 'chatgpt', id, title: typeof c.title === 'string' ? c.title : undefined,
    startedAt, updatedAt: iso(c.update_time) ?? turns.at(-1)?.at ?? startedAt, turns,
  };
}

export function parseClaudeExport(raw: unknown): ExportedConversation | null {
  const c = raw as Record<string, any>;
  const messages = (Array.isArray(c?.chat_messages) ? c.chat_messages : Array.isArray(c?.messages) ? c.messages : []) as Record<string, any>[];
  const turns: Turn[] = [];
  for (const m of messages) {
    const who = String(m.sender ?? m.role ?? '').toLowerCase();
    const at = iso(m.created_at ?? m.updated_at);
    const blocks = Array.isArray(m.content)
      ? m.content.filter((b: any) => b?.type === 'text' && typeof b.text === 'string').map((b: any) => b.text as string) : [];
    const text = blocks.length ? blocks.join('\n') : typeof m.text === 'string' ? m.text : '';
    if (who === 'human' || who === 'user') {
      for (const t of cleanUserText(text)) push(turns, { ...t, ...(at ? { at } : {}) });
      for (const a of Array.isArray(m.attachments) ? m.attachments : []) {
        if (typeof a?.extracted_content === 'string') push(turns, { role: 'pasted', text: a.extracted_content, ...(at ? { at } : {}) });
      }
    } else if (who === 'assistant') {
      push(turns, { role: 'assistant', text, ...(at ? { at } : {}) });
    }
  }
  const id = String(c?.uuid ?? c?.id ?? '');
  if (!id) return null;
  const startedAt = iso(c.created_at) ?? turns[0]?.at ?? new Date(0).toISOString();
  return {
    format: 'claude', id, title: typeof c.name === 'string' && c.name ? c.name : undefined,
    startedAt, updatedAt: iso(c.updated_at) ?? turns.at(-1)?.at ?? startedAt, turns,
  };
}

// ---------------------------------------------------------------- Gemini (Takeout activity)

const GEMINI_GAP_MS = 30 * 60_000;
/** "Prompted …" in the account's language. Only the known ones are stripped; others stay in the text. */
const GEMINI_PROMPT_PREFIX = /^(Prompted|Asked|Said|Searched for|向\s*Gemini\s*(?:发送了提示|提问了?|询问了?)|已提示|已询问|提问了|已发送提示|已发送|询问了|提示了|プロンプト|질문)\s*[:：]?\s*/i;

/** Whether one Takeout activity entry is a Gemini prompt. */
function isGeminiActivity(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const a = raw as Record<string, unknown>;
  const products = Array.isArray(a.products) ? a.products.map(String) : [];
  return typeof a.title === 'string' && typeof a.time === 'string'
    && (products.some((p) => /gemini|bard/i.test(p)) || /gemini|bard/i.test(String(a.header ?? '')));
}

/** The text of an HTML answer: block ends become line breaks, tags go, entities are decoded. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<\/(p|div|h[1-6]|li|tr|pre|blockquote|ul|ol|table)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => String.fromCodePoint(Number.parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\n\n(?=- )/g, '\n')
    .trim();
}

export interface GeminiPrompt { at: string; prompt: string; answer: string }

/**
 * One activity entry as a prompt and its answer, or null for anything else
 * ("Gave feedback", "Used …"): a prompt is an entry with a known "Prompted"
 * prefix or one that carries an answer.
 */
function geminiPrompt(raw: unknown): GeminiPrompt | null {
  if (!isGeminiActivity(raw)) return null;
  const a = raw as Record<string, any>;
  const title = String(a.title);
  const prefixed = GEMINI_PROMPT_PREFIX.test(title);
  const prompt = title.replace(GEMINI_PROMPT_PREFIX, '').trim();
  const html = Array.isArray(a.safeHtmlItem) ? a.safeHtmlItem.map((h: any) => (typeof h?.html === 'string' ? h.html : '')).join('\n') : '';
  const answer = html ? htmlToText(html) : '';
  const at = iso(a.time);
  if (!at || !prompt || (!prefixed && !answer)) return null;
  return { at, prompt, answer };
}

/** Cut Gemini activity entries into conversations by time gaps. */
export function parseGeminiActivity(entries: unknown[]): ExportedConversation[] {
  return sessionizeGemini(entries.map(geminiPrompt).filter((x): x is GeminiPrompt => !!x));
}

function sessionizeGemini(prompts: GeminiPrompt[]): ExportedConversation[] {
  const items = [...prompts].sort((x, y) => x.at.localeCompare(y.at));
  const out: ExportedConversation[] = [];
  let cur: ExportedConversation | null = null;
  let lastAt = 0;
  for (const it of items) {
    const t = Date.parse(it.at);
    if (!cur || t - lastAt > GEMINI_GAP_MS) {
      cur = { format: 'gemini', id: `gemini-${it.at.replace(/[^0-9]/g, '').slice(0, 14)}`, title: it.prompt.slice(0, 60), startedAt: it.at, updatedAt: it.at, turns: [] };
      out.push(cur);
    }
    for (const turn of cleanUserText(it.prompt)) push(cur.turns, { ...turn, at: it.at });
    if (it.answer) push(cur.turns, { role: 'assistant', text: it.answer, at: it.at });
    cur.updatedAt = it.at;
    lastAt = t;
  }
  return out;
}

// ---------------------------------------------------------------- generic (Meta Muse, Meta AI, others)

/**
 * Chats in an export whose format is not documented — Meta Muse's "Download
 * your Muse data" and Meta AI's Download Your Information among them (no spec
 * or sample is public as of 2026-11). Recognised by shape, not by name: a
 * conversation is an object with a list of messages; a message has a speaker
 * (role / author / sender / from) and text (text / content / message / body).
 * Unverified against a real export: check `--dry-run` before importing.
 */
const MSG_LISTS = ['messages', 'chat_messages', 'turns', 'items', 'entries', 'conversation', 'thread'];
const USER_ROLES = /^(user|human|me|self|you_user|owner)$/i;
const AI_ROLES = /^(assistant|ai|bot|model|agent|muse|meta ?ai|meta_ai|system_assistant|gemini|chatgpt|claude)$/i;
/** Not a speaker at all: system notices, tool calls and their output. Never the user, never mapped to one. */
const NON_SPEAKERS = /^(system|tool|tools|function|developer|notice|notification|status|event|context)$/i;

function rawAuthor(m: Record<string, any>): string {
  const raw = m.role ?? m.author?.role ?? m.author?.name ?? m.author ?? m.sender?.role ?? m.sender?.name ?? m.sender ?? m.from ?? m.speaker ?? m.actor;
  return typeof raw === 'string' ? raw.trim() : '';
}

function speaker(m: Record<string, any>, me?: string): 'user' | 'assistant' | null {
  const r = rawAuthor(m);
  if (NON_SPEAKERS.test(r)) return null;
  if (me && r && r.toLowerCase() === me.toLowerCase()) return 'user';
  if (USER_ROLES.test(r)) return 'user';
  if (AI_ROLES.test(r)) return 'assistant';
  if (typeof m.is_user === 'boolean') return m.is_user ? 'user' : 'assistant';
  if (typeof m.from_user === 'boolean') return m.from_user ? 'user' : 'assistant';
  return null;
}

function messageText(m: Record<string, any>): string {
  const v = m.text ?? m.content ?? m.message ?? m.body ?? m.value;
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map((p) => (typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : '')).filter(Boolean).join('\n');
  if (v && typeof v === 'object' && typeof v.text === 'string') return v.text;
  if (v && typeof v === 'object' && Array.isArray(v.parts)) return v.parts.filter((p: unknown) => typeof p === 'string').join('\n');
  return '';
}

const messageTime = (m: Record<string, any>) => iso(m.timestamp ?? m.created_at ?? m.create_time ?? m.createdAt ?? m.time ?? m.date ?? m.timestamp_ms);

/** A message by shape: some author field and some text (the author may be a person's name). */
const looksLikeMessage = (x: unknown): boolean => !!x && typeof x === 'object' && !Array.isArray(x)
  && rawAuthor(x as Record<string, any>) !== '' && messageText(x as Record<string, any>).trim().length > 0;

function messageList(o: Record<string, any>): Record<string, any>[] | null {
  for (const k of MSG_LISTS) {
    const v = o[k];
    if (Array.isArray(v) && v.some(looksLikeMessage)) return v;
    if (v && typeof v === 'object' && !Array.isArray(v)) { const inner = messageList(v); if (inner) return inner; }
  }
  return null;
}

function toConversation(o: Record<string, any>, msgs: Record<string, any>[], fallbackId: string, me?: string): ExportedConversation | null {
  // Exports often name the user ("Qing") instead of a role. With the assistant known by role and exactly
  // one other name present, that name is the user; otherwise only an explicit --me tells them apart.
  if (!me) {
    const unknown = new Set(msgs.filter((m) => speaker(m) === null && rawAuthor(m) && !NON_SPEAKERS.test(rawAuthor(m))).map(rawAuthor));
    if (unknown.size === 1 && msgs.some((m) => speaker(m) === 'assistant')) me = [...unknown][0];
  }
  const turns: Turn[] = [];
  let skipped = 0;
  const sorted = msgs.every((m) => messageTime(m)) ? [...msgs].sort((a, b) => messageTime(a)!.localeCompare(messageTime(b)!)) : msgs;
  for (const m of sorted) {
    const who = speaker(m, me);
    const text = messageText(m).trim();
    if (!text) continue;
    if (!who) { if (!NON_SPEAKERS.test(rawAuthor(m))) skipped += 1; continue; }
    const at = messageTime(m);
    if (who === 'user') for (const t of cleanUserText(text)) push(turns, { ...t, ...(at ? { at } : {}) });
    else push(turns, { role: 'assistant', text, ...(at ? { at } : {}) });
  }
  if (!turns.length) return skipped ? { format: 'generic', id: String(o.id ?? fallbackId), startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), turns: [], skipped } : null;
  const id = String(o.id ?? o.conversation_id ?? o.uuid ?? o.thread_id ?? o.chat_id ?? fallbackId);
  // No time anywhere (it happens in undocumented exports): date it now rather than 1970, or every
  // record learned from it would look decades old and fade at once.
  const startedAt = iso(o.created_at ?? o.create_time ?? o.start_time) ?? turns[0]!.at ?? new Date().toISOString();
  return {
    format: 'generic', id, title: typeof o.title === 'string' ? o.title : typeof o.name === 'string' ? o.name : undefined,
    startedAt, updatedAt: iso(o.updated_at ?? o.update_time) ?? turns.at(-1)?.at ?? startedAt, turns,
    ...(skipped ? { skipped } : {}),
  };
}

/** Every conversation found in one parsed JSON document, by shape. */
export function parseGenericChats(raw: unknown, fileName = 'export', me?: string): ExportedConversation[] {
  const out: ExportedConversation[] = [];
  const seen = new Set<unknown>();
  const visit = (x: unknown, path: string, depth: number) => {
    if (!x || typeof x !== 'object' || seen.has(x) || depth > 4) return;
    seen.add(x);
    if (Array.isArray(x)) {
      // A flat list of messages: one conversation, or several by a shared conversation key.
      if (x.length && x.filter(looksLikeMessage).length >= x.length / 2) {
        const groups = new Map<string, Record<string, any>[]>();
        for (const m of x as Record<string, any>[]) {
          const key = String(m.conversation_id ?? m.thread_id ?? m.chat_id ?? m.conversationId ?? '');
          groups.set(key, [...(groups.get(key) ?? []), m]);
        }
        for (const [key, msgs] of groups) {
          const c = toConversation({}, msgs, key || `${fileName}${path}`, me);
          if (c) out.push(c);
        }
        return;
      }
      x.forEach((y, i) => visit(y, `${path}-${i}`, depth + 1));
      return;
    }
    const o = x as Record<string, any>;
    const msgs = messageList(o);
    if (msgs) { const c = toConversation(o, msgs, `${fileName}${path}`, me); if (c) out.push(c); return; }
    for (const [k, v] of Object.entries(o)) visit(v, `${path}-${k}`, depth + 1);
  };
  visit(raw, '', 0);
  return out;
}

/** Agent files that come with an export (Meta Muse keeps these; OpenClaw-style agents too). */
export interface AgentDoc { name: 'memory' | 'soul' | 'identity'; text: string; file: string }
const AGENT_DOC = /(^|\/)(memory|soul|identity)\.md$/i;

export async function readAgentDocs(path: string): Promise<AgentDoc[]> {
  const out: AgentDoc[] = [];
  const add = (file: string, text: string) => {
    const m = AGENT_DOC.exec(file);
    if (m && text.trim()) out.push({ name: m[2]!.toLowerCase() as AgentDoc['name'], text, file });
  };
  const st = statSync(path);
  if (st.isDirectory()) {
    const walk = (dir: string, depth: number) => {
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const p = join(dir, e.name);
        if (e.isDirectory() && depth < 4) walk(p, depth + 1);
        else if (AGENT_DOC.test(e.name)) add(p, readFileSync(p, 'utf8'));
      }
    };
    walk(path, 0);
  } else if (/\.zip$/i.test(path)) {
    for (const e of listZip(path).filter((x) => AGENT_DOC.test(x.name))) {
      const chunks: Buffer[] = [];
      for await (const c of openZipEntry(path, e)) chunks.push(c as Buffer); // eslint-disable-line no-await-in-loop
      add(e.name, Buffer.concat(chunks).toString('utf8'));
    }
  } else if (AGENT_DOC.test(path)) add(path, readFileSync(path, 'utf8'));
  return out;
}

// ---------------------------------------------------------------- files

export type ExportFileKind = 'conversations' | 'gemini' | 'deepseek' | 'grok' | 'markdown-chat' | 'twitter' | 'wechat' | 'generic';
type ExportFile = { open: () => AsyncIterable<Buffer | string>; name: string; kind: ExportFileKind };

const isConversationsFile = (n: string) => /(^|\/)conversations(-\d+)?\.json$/i.test(n);
const isDeepSeekFile = (n: string) => /(^|\/)(?:chat_history|deepseek[^/]*)\.json$/i.test(n);
const isGrokFile = (n: string) => /(^|\/)(?:prod-grok-backend[^/]*|grok[^/]*)\.json$/i.test(n);
const isTwitterFile = (n: string) => /(^|\/)(?:data\/)?tweets?(?:-part\d+)?\.js$/i.test(n);
/**
 * Takeout puts Gemini activity under …/My Activity/Gemini Apps/<name>.json; the
 * folder names are localized. Both levels are required, so a source archive
 * that merely has a `gemini-…` folder is not mistaken for one.
 */
const isGeminiFile = (n: string) => /(^|\/)[^/]*(activity|活动|活動|アクティビティ|활동)[^/]*\/[^/]*(gemini|bard)[^/]*\/[^/]+\.json$/i.test(n);
const knownKind = (n: string): ExportFileKind | null => (
  isConversationsFile(n) ? 'conversations'
    : isDeepSeekFile(n) ? 'deepseek'
      : isGrokFile(n) ? 'grok'
        : isTwitterFile(n) ? 'twitter'
          : isGeminiFile(n) ? 'gemini'
            : null
);

function walkFiles(dir: string, depth = 0, includeDocs = false): string[] {
  if (depth > 6) return [];
  const out: string[] = [];
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walkFiles(p, depth + 1, includeDocs));
    else if (/\.(json|js)$/i.test(e.name) || (includeDocs && /\.(md|csv|txt)$/i.test(e.name))) out.push(p);
  }
  return out;
}

/**
 * The conversation files inside an export (zip, folder or a single file).
 * `generic`: every other JSON file is read by shape too (Meta Muse, Meta AI…).
 */
export function exportFiles(path: string, opts: { generic?: boolean; from?: string } = {}): ExportFile[] {
  const st = statSync(path);
  const from = opts.from?.toLowerCase();
  const kindOf = (n: string): ExportFileKind | null => {
    if (from === 'wechat' && /\.(json|csv|txt)$/i.test(n)) return 'wechat';
    if (from === 'markdown-chat' && /\.md$/i.test(n)) return 'markdown-chat';
    if (from === 'twitter' && /\.(js|json)$/i.test(n)) return 'twitter';
    if (from === 'grok' && /\.json$/i.test(n)) return 'grok';
    if (from === 'deepseek' && /\.json$/i.test(n)) return 'deepseek';
    return knownKind(n) ?? (opts.generic && /\.json$/i.test(n) ? 'generic' : null);
  };
  if (st.isDirectory()) {
    const includeDocs = from === 'wechat' || from === 'markdown-chat';
    return walkFiles(path, 0, includeDocs).map((p) => ({ p, name: relative(path, p).split('\\').join('/') }))
      .flatMap(({ p, name }) => {
        // Judge Gemini by the full path too: the user may hand over the innermost "Gemini Apps" folder.
        const kind = kindOf(name) ?? (isGeminiFile(p.split('\\').join('/')) ? 'gemini' : null);
        return kind ? [{ name, kind, open: () => createReadStream(p) }] : [];
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  if (/\.zip$/i.test(path)) {
    return listZip(path).flatMap((e) => { const kind = kindOf(e.name); return kind ? [{ name: e.name, kind, open: () => openZipEntry(path, e) }] : []; })
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  const base = basename(path);
  const singleKind: ExportFileKind = from === 'wechat' ? 'wechat'
    : from === 'twitter' || isTwitterFile(base) ? 'twitter'
      : from === 'markdown-chat' || /\.md$/i.test(base) ? 'markdown-chat'
        : from === 'grok' || /grok/i.test(base) ? 'grok'
          : from === 'deepseek' || /deepseek|chat_history/i.test(base) ? 'deepseek'
            : /\.(csv|txt)$/i.test(base) ? 'wechat'
              : opts.generic ? 'generic'
                : /gemini|myactivity|activity/i.test(base) ? 'gemini'
                  : 'conversations';
  return [{ name: base, kind: singleKind, open: () => createReadStream(path) }];
}

async function readStreamText(stream: AsyncIterable<Buffer | string>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
  return Buffer.concat(chunks).toString('utf8');
}

/** Every conversation in an export, one at a time. */
export async function* readExport(path: string, opts: { generic?: boolean; me?: string; from?: string } = {}): AsyncGenerator<ExportedConversation> {
  const files = exportFiles(path, opts);
  if (!files.length) {
    throw new Error('这里面没有聊天记录：支持 ChatGPT / Claude / DeepSeek / Grok / Gemini Takeout / Markdown / Twitter / 微信导出文件');
  }
  for (const file of files) {
    if (file.kind === 'generic') {
      let doc: unknown;
      try { doc = JSON.parse(await readStreamText(file.open())); } catch { continue; }
      yield* parseGenericChats(doc, basename(file.name, '.json'), opts.me);
      continue;
    }
    if (file.kind === 'markdown-chat') {
      const conv = parseMarkdownChat(await readStreamText(file.open()), `md-${basename(file.name, '.md')}`);
      if (conv) yield conv;
      continue;
    }
    if (file.kind === 'twitter') {
      yield* parseTwitterArchive(await readStreamText(file.open()));
      continue;
    }
    if (file.kind === 'wechat') {
      yield* parseWeChatExport(await readStreamText(file.open()), basename(file.name).replace(/\.[^.]+$/, ''), opts.me);
      continue;
    }
    if (file.kind === 'gemini') {
      // Activity entries are not conversations: gather the prompts (slimmed as they stream, the
      // rest of each entry dropped at once), then cut them into sessions.
      const prompts: GeminiPrompt[] = [];
      for await (const raw of jsonArrayElements(file.open())) { const p = geminiPrompt(raw); if (p) prompts.push(p); }
      yield* sessionizeGemini(prompts);
      continue;
    }
    for await (const element of jsonArrayElements(file.open())) {
      const items = Array.isArray(element) ? element : [element];
      for (const raw of items) {
        const format = detectFormat(raw);
        const conv = format === 'chatgpt' ? parseChatGPT(raw)
          : format === 'claude' ? parseClaudeExport(raw)
            : format === 'deepseek' ? parseDeepSeekExport(raw)
              : format === 'grok' ? parseGrokExport(raw)
                : file.kind === 'grok' ? parseGrokExport(raw)
                  : file.kind === 'deepseek' ? parseDeepSeekExport(raw)
                    : null;
        if (conv) yield conv;
        else if (isGeminiActivity(raw)) throw new Error('这是 Gemini 的活动记录：请传入 Takeout 的 zip 或解压后的文件夹');
      }
    }
  }
}

export type ChatImportResult = Pick<IngestResult, 'created' | 'added' | 'grew' | 'replaced'> & { id: string };

export interface ChatImportOptions {
  /** Only conversations updated at or after this time (ms). */
  since?: number;
  /** Also read JSON files of unknown formats by shape (Meta Muse, Meta AI…). */
  generic?: boolean;
  /** Explicit format/source hint (`deepseek`, `grok`, `twitter`, `wechat`, `markdown-chat`, `muse`, `meta-ai`). */
  from?: string;
  /** Client name for conversations found that way. */
  client?: string;
  /** The user's display name in such exports (when messages carry names instead of roles). */
  me?: string;
}

export interface ChatImportPlan {
  formats: ExportFormat[];
  conversations: number;
  /** Conversations with nothing to keep (images only, empty). */
  empty: number;
  /** Outside the --since range. */
  skipped: number;
  turns: number;
  /** Messages left out: their speaker could not be told apart (pass the user's name with --me). */
  unknownSpeaker: number;
  chars: number;
  windows: number;
  redactions: number;
  tokens: { input: number; low: number; high: number };
  range: { from?: string; to?: string };
}

/** Read the whole export and say what importing it would mean. Stores nothing. */
export async function planChatImport(path: string, opts: ChatImportOptions = {}): Promise<ChatImportPlan> {
  const plan: ChatImportPlan = {
    formats: [], conversations: 0, empty: 0, skipped: 0, turns: 0, unknownSpeaker: 0, chars: 0, windows: 0, redactions: 0,
    tokens: { input: 0, low: 0, high: 0 }, range: {},
  };
  for await (const c of readExport(path, { generic: opts.generic, me: opts.me, from: opts.from })) {
    plan.unknownSpeaker += c.skipped ?? 0;
    if (opts.since && Date.parse(c.updatedAt) < opts.since) { plan.skipped += 1; continue; }
    if (!c.turns.length) { plan.empty += 1; continue; }
    if (!plan.formats.includes(c.format)) plan.formats.push(c.format);
    plan.conversations += 1;
    plan.turns += c.turns.length;
    for (const t of c.turns) {
      plan.chars += t.text.length;
      plan.redactions += redact(t.text).redactions.reduce((n, r) => n + r.count, 0);
    }
    for (const w of windowsOf({ turns: c.turns, ended: true, updatedAt: c.updatedAt }, WINDOW_CHARS)) {
      const e = estimateWindowTokens(renderForExtraction(c.turns.slice(w.start, w.end)).text);
      plan.windows += 1;
      plan.tokens.input += e.input; plan.tokens.low += e.low; plan.tokens.high += e.high;
    }
    if (!plan.range.from || c.startedAt < plan.range.from) plan.range.from = c.startedAt;
    if (!plan.range.to || c.updatedAt > plan.range.to) plan.range.to = c.updatedAt;
  }
  return plan;
}

/**
 * Store an export's conversations in the sources layer. Like backfill, they
 * are PARKED (not extracted) unless `extract` is set. Re-importing a newer
 * export of the same account only adds what changed.
 */
export async function runChatImport(
  vault: Vault, path: string, opts: ChatImportOptions & { extract?: boolean; localOnly?: boolean } = {},
): Promise<{ results: ChatImportResult[] }> {
  // Counts only: keeping every stored conversation's turns here would hold the whole export in memory.
  const results: ChatImportResult[] = [];
  for await (const c of readExport(path, { generic: opts.generic, me: opts.me, from: opts.from })) {
    if (opts.since && Date.parse(c.updatedAt) < opts.since) continue;
    if (!c.turns.length) continue;
    // WeChat exports carry multi-person chats by default, so protect them as localOnly unless opted out.
    const localOnly = opts.localOnly !== undefined ? opts.localOnly : c.format === 'wechat';
    const r = vault.sources.ingest({
      id: c.id,
      client: (c.format === 'generic' || c.format === 'wechat') && opts.client ? opts.client : EXPORT_CLIENT[c.format],
      channel: 'import',
      kind: 'chat',
      fidelity: 'verbatim',
      occurredAt: c.startedAt,
      updatedAt: c.updatedAt,
      space: 'personal',
      title: c.title,
      conversation: c.id,
      ended: true,
      extract: opts.extract === true,
      ...(localOnly ? { localOnly: true } : {}),
    }, c.turns);
    results.push({ id: r.source.id, created: r.created, added: r.added, grew: r.grew, replaced: r.replaced });
  }
  const created = results.filter((r) => r.created).length;
  vault.activity({ action: 'import-chats', detail: `${basename(path)}：${results.length} 段对话（新增 ${created}），${opts.extract ? '会抽取' : '只存不抽取'}` });
  return { results };
}

/**
 * Import an agent's own files from an export (`Memory.md` as stated memories,
 * `Soul.md` / `Identity.md` as parked sources), shared across CLI & desktop.
 */
export async function importAgentDocsInVault(
  vault: Vault,
  docs: AgentDoc[],
  opts: { client?: string; localOnly?: boolean } = {},
): Promise<{ imported: number; duplicates: number; held: number; parkedDocs: string[] }> {
  const client = opts.client ?? 'muse';
  const localOnly = Boolean(opts.localOnly);
  let imported = 0;
  let duplicates = 0;
  let held = 0;
  const parkedDocs: string[] = [];

  for (const d of docs) {
    if (d.name === 'memory') {
      // eslint-disable-next-line no-await-in-loop
      const parsed = await parseImport('muse', d.text, localOnly && !isLlmLocal() ? null : undefined);
      const envEmbed = embedderFromEnv();
      const embedder = localOnly ? (envEmbed?.local ? envEmbed : null) : envEmbed;
      // eslint-disable-next-line no-await-in-loop
      const r = await importDrafts(vault, parsed.drafts, { source: 'muse', space: 'personal', embedder });
      imported += r.created.length;
      duplicates += r.duplicates;
      held += r.held;
    } else {
      const now = new Date().toISOString();
      const r = vault.sources.ingest({
        id: d.name, client, channel: 'import', kind: 'doc', fidelity: 'reported', occurredAt: now, updatedAt: now,
        space: 'personal', title: `${d.name === 'soul' ? 'Soul' : 'Identity'}.md`, ended: true, extract: false,
        ...(localOnly ? { localOnly: true } : {}),
      }, [{ role: 'pasted', text: d.text, at: now }]);
      parkedDocs.push(`${client}:${r.source.id}`);
    }
  }
  return { imported, duplicates, held, parkedDocs };
}
