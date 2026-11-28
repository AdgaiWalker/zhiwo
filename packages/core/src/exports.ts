import { createReadStream, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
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
 * Large files are streamed one conversation at a time.
 */

export type ExportFormat = 'chatgpt' | 'claude';

/** Source client names for imported web chats. */
export const EXPORT_CLIENT: Record<ExportFormat, string> = { chatgpt: 'chatgpt', claude: 'claude-ai' };

export interface ExportedConversation {
  format: ExportFormat;
  id: string;
  title?: string;
  startedAt: string;
  updatedAt: string;
  turns: Turn[];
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

export function detectFormat(conversation: unknown): ExportFormat | null {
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

/** The conversation files inside an export (zip, folder or a single JSON file). */
function conversationFiles(path: string): { open: () => AsyncIterable<Buffer | string>; name: string }[] {
  const st = statSync(path);
  const isConv = (n: string) => /(^|\/)conversations(-\d+)?\.json$/i.test(n);
  if (st.isDirectory()) {
    return readdirSync(path).filter(isConv).sort().map((n) => ({ name: n, open: () => createReadStream(join(path, n)) }));
  }
  if (/\.zip$/i.test(path)) {
    const entries = listZip(path).filter((e) => isConv(e.name)).sort((a, b) => a.name.localeCompare(b.name));
    if (!entries.length) throw new Error('no conversations.json in this zip: is it a ChatGPT or Claude data export?');
    return entries.map((e) => ({ name: e.name, open: () => openZipEntry(path, e) }));
  }
  return [{ name: basename(path), open: () => createReadStream(path) }];
}

/** Every conversation in an export, one at a time. */
export async function* readExport(path: string): AsyncGenerator<ExportedConversation> {
  for (const file of conversationFiles(path)) {
    for await (const raw of jsonArrayElements(file.open())) {
      const format = detectFormat(raw);
      const conv = format === 'chatgpt' ? parseChatGPT(raw) : format === 'claude' ? parseClaudeExport(raw) : null;
      if (conv) yield conv;
    }
  }
}

export type ChatImportResult = Pick<IngestResult, 'created' | 'added' | 'grew' | 'replaced'> & { id: string };

export interface ChatImportOptions {
  /** Only conversations updated at or after this time (ms). */
  since?: number;
}

export interface ChatImportPlan {
  formats: ExportFormat[];
  conversations: number;
  /** Conversations with nothing to keep (images only, empty). */
  empty: number;
  /** Outside the --since range. */
  skipped: number;
  turns: number;
  chars: number;
  windows: number;
  redactions: number;
  tokens: { input: number; low: number; high: number };
  range: { from?: string; to?: string };
}

/** Read the whole export and say what importing it would mean. Stores nothing. */
export async function planChatImport(path: string, opts: ChatImportOptions = {}): Promise<ChatImportPlan> {
  const plan: ChatImportPlan = {
    formats: [], conversations: 0, empty: 0, skipped: 0, turns: 0, chars: 0, windows: 0, redactions: 0,
    tokens: { input: 0, low: 0, high: 0 }, range: {},
  };
  for await (const c of readExport(path)) {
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
  vault: Vault, path: string, opts: ChatImportOptions & { extract?: boolean } = {},
): Promise<{ results: ChatImportResult[] }> {
  // Counts only: keeping every stored conversation's turns here would hold the whole export in memory.
  const results: ChatImportResult[] = [];
  for await (const c of readExport(path)) {
    if (opts.since && Date.parse(c.updatedAt) < opts.since) continue;
    if (!c.turns.length) continue;
    const r = vault.sources.ingest({
      id: c.id,
      client: EXPORT_CLIENT[c.format],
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
    }, c.turns);
    results.push({ id: r.source.id, created: r.created, added: r.added, grew: r.grew, replaced: r.replaced });
  }
  const created = results.filter((r) => r.created).length;
  vault.activity({ action: 'import-chats', detail: `${basename(path)}：${results.length} 段对话（新增 ${created}），${opts.extract ? '会抽取' : '只存不抽取'}` });
  return { results };
}
