import { createReadStream, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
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

export type ExportFormat = 'chatgpt' | 'claude' | 'gemini' | 'generic';

/** Source client names for imported web chats. */
const EXPORT_CLIENT: Record<ExportFormat, string> = { chatgpt: 'chatgpt', claude: 'claude-ai', gemini: 'gemini', generic: 'imported' };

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
  if (c.mapping && typeof c.mapping === 'object') return 'chatgpt';
  if (Array.isArray(c.chat_messages) || (Array.isArray(c.messages) && (c.uuid || c.name !== undefined))) return 'claude';
  return null;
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

type ExportFile = { open: () => AsyncIterable<Buffer | string>; name: string; kind: 'conversations' | 'gemini' | 'generic' };

const isConversationsFile = (n: string) => /(^|\/)conversations(-\d+)?\.json$/i.test(n);
/**
 * Takeout puts Gemini activity under …/My Activity/Gemini Apps/<name>.json; the
 * folder names are localized. Both levels are required, so a source archive
 * that merely has a `gemini-…` folder is not mistaken for one.
 */
const isGeminiFile = (n: string) => /(^|\/)[^/]*(activity|活动|活動|アクティビティ|활동)[^/]*\/[^/]*(gemini|bard)[^/]*\/[^/]+\.json$/i.test(n);
const knownKind = (n: string): ExportFile['kind'] | null => (isConversationsFile(n) ? 'conversations' : isGeminiFile(n) ? 'gemini' : null);

function walkFiles(dir: string, depth = 0): string[] {
  if (depth > 6) return [];
  const out: string[] = [];
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walkFiles(p, depth + 1));
    else if (e.name.endsWith('.json')) out.push(p);
  }
  return out;
}

/**
 * The conversation files inside an export (zip, folder or a single JSON file).
 * `generic`: every other JSON file is read by shape too (Meta Muse, Meta AI…).
 */
export function exportFiles(path: string, opts: { generic?: boolean } = {}): ExportFile[] {
  const st = statSync(path);
  const kindOf = (n: string): ExportFile['kind'] | null => knownKind(n) ?? (opts.generic && /\.json$/i.test(n) ? 'generic' : null);
  if (st.isDirectory()) {
    return walkFiles(path).map((p) => ({ p, name: relative(path, p).split('\\').join('/') }))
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
  return [{ name: basename(path), kind: opts.generic ? 'generic' : /gemini|myactivity|activity/i.test(basename(path)) ? 'gemini' : 'conversations', open: () => createReadStream(path) }];
}

/** Every conversation in an export, one at a time. */
export async function* readExport(path: string, opts: { generic?: boolean; me?: string } = {}): AsyncGenerator<ExportedConversation> {
  const files = exportFiles(path, opts);
  if (!files.length) {
    throw new Error('这里面没有聊天记录：需要 ChatGPT / Claude 导出包里的 conversations.json，或 Google Takeout「我的活动 → Gemini Apps」的 JSON（导出时把格式选为 JSON）');
  }
  for (const file of files) {
    if (file.kind === 'generic') {
      const chunks: Buffer[] = [];
      for await (const c of file.open()) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
      let doc: unknown;
      try { doc = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { continue; }
      yield* parseGenericChats(doc, basename(file.name, '.json'), opts.me);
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
    for await (const raw of jsonArrayElements(file.open())) {
      const format = detectFormat(raw);
      const conv = format === 'chatgpt' ? parseChatGPT(raw) : format === 'claude' ? parseClaudeExport(raw) : null;
      if (conv) yield conv;
      else if (isGeminiActivity(raw)) throw new Error('这是 Gemini 的活动记录：请传入 Takeout 的 zip 或解压后的文件夹');
    }
  }
}

export type ChatImportResult = Pick<IngestResult, 'created' | 'added' | 'grew' | 'replaced'> & { id: string };

export interface ChatImportOptions {
  /** Only conversations updated at or after this time (ms). */
  since?: number;
  /** Also read JSON files of unknown formats by shape (Meta Muse, Meta AI…). */
  generic?: boolean;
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
  for await (const c of readExport(path, { generic: opts.generic, me: opts.me })) {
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
  for await (const c of readExport(path, { generic: opts.generic, me: opts.me })) {
    if (opts.since && Date.parse(c.updatedAt) < opts.since) continue;
    if (!c.turns.length) continue;
    const r = vault.sources.ingest({
      id: c.id,
      client: c.format === 'generic' && opts.client ? opts.client : EXPORT_CLIENT[c.format],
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
      ...(opts.localOnly ? { localOnly: true } : {}),
    }, c.turns);
    results.push({ id: r.source.id, created: r.created, added: r.added, grew: r.grew, replaced: r.replaced });
  }
  const created = results.filter((r) => r.created).length;
  vault.activity({ action: 'import-chats', detail: `${basename(path)}：${results.length} 段对话（新增 ${created}），${opts.extract ? '会抽取' : '只存不抽取'}` });
  return { results };
}
