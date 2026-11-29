import { createReadStream, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Turn } from './sources.js';
import { ANTIGRAVITY_DIRS, LOCAL_TOOLS, toolHome } from './tools.js';

/**
 * Parsers for the session files AI coding tools leave on disk. Both read line
 * by line, so memory stays flat however large the file (Codex sessions reach
 * hundreds of MB, mostly tool output).
 *
 * Kept: what the user typed, what the assistant said, and pasted content as a
 * separate `pasted` turn (it is not the user's own words). Dropped: tool calls
 * and their output, thinking, sidechains (sub-agents), meta messages, and the
 * context blocks tools inject into user messages.
 */

export interface ParsedSession {
  /**
   * The session FILE's name. Not the id recorded inside it: a resumed or forked
   * Claude Code session carries the original id, and Codex can write two rollout
   * files for one id — measured on real history, both collide.
   */
  sessionId: string;
  /** The id the tool recorded inside the file, when there is one. */
  innerId?: string;
  /** Git remote of the working directory, when the tool recorded one (Codex does). */
  remote?: string;
  cwd?: string;
  startedAt: string;
  updatedAt: string;
  turns: Turn[];
}

/** Tags tools inject into the user's message; their content is not the user's. */
const INJECTED_TAGS = [
  'system-reminder', 'task-notification', 'ci-monitor-event', 'command-name', 'command-message', 'command-args',
  'local-command-stdout', 'local-command-stderr', 'local-command-caveat', 'create-pr-command', 'user-prompt-submit-hook',
  'environment_context', 'user_instructions', 'INSTRUCTIONS', 'turn_aborted', 'app-context', 'side-sessions-event',
  'session-start-hook', 'bash-input', 'bash-stdout', 'bash-stderr', 'local-command-output',
  'ADDITIONAL_METADATA', 'USER_SETTINGS_CHANGE', 'SYSTEM_MESSAGE', 'CONTEXT_SUMMARY',
  'attached_files', 'agent_skills', 'cursor_rules', 'open_and_recently_viewed_files', 'git_status',
  'terminal_files_information', 'manually_attached_skills',
];
const TAG_BLOCK = new RegExp(`<(${INJECTED_TAGS.join('|')})\\b[^>]*>[\\s\\S]*?(?:</\\1>|$)`, 'g');
const PASTED = /<pasted_content\b[^>]*>([\s\S]*?)(?:<\/pasted_content>|$)/g;
const QUERY_WRAPPER = /<(?:user_query|USER_REQUEST)\b[^>]*>([\s\S]*?)<\/(?:user_query|USER_REQUEST)>/g;

/** Split a user message into the user's own text and pasted blocks. */
export function cleanUserText(raw: string): Turn[] {
  const pasted: string[] = [];
  let own = String(raw ?? '').replace(PASTED, (_m, inner: string) => { pasted.push(inner.trim()); return ' '; });
  own = own.replace(TAG_BLOCK, ' ').replace(QUERY_WRAPPER, (_m, inner: string) => `\n${inner}\n`).replace(/\n{3,}/g, '\n\n').trim();
  // Instruction files some tools paste in as a user message.
  // Instruction files some tools paste in, and whole-message blocks in a machine tag (snake_case
  // names, which HTML and JSX never use). A user's own `<div>…</div>` is kept.
  if (/^#\s*AGENTS\.md instructions/i.test(own) || /^<([a-z]+_[a-z_]+)\b[^>]*>[\s\S]*<\/\1>$/i.test(own)) own = '';
  const out: Turn[] = [];
  if (own) out.push({ role: 'user', text: own });
  for (const p of pasted) if (p) out.push({ role: 'pasted', text: p });
  return out;
}

/**
 * JSON records of a JSONL file, skipping lines `wanted` rejects before parsing:
 * most of a session file is tool output, and not building objects for it
 * keeps memory flat.
 */
async function* lines(path: string, wanted: (line: string) => boolean): AsyncGenerator<unknown> {
  const rl = createInterface({ input: createReadStream(path, { encoding: 'utf8', highWaterMark: 256 * 1024 }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line || line[0] !== '{' || !wanted(line)) continue;
    try { yield JSON.parse(line); } catch { /* a torn last line while the tool is writing */ }
  }
}

const head = (line: string, n = 600) => line.slice(0, n);
/**
 * Claude Code: user/assistant records that carry text. The `type` field can
 * come after the message body, so the whole line is searched (a native scan,
 * cheap next to parsing); tool results without any text are skipped.
 */
const claudeWanted = (line: string): boolean => {
  if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) return false;
  if (line.length > 4096 && line.includes('"type":"tool_result"') && !line.includes('"type":"text"')) return false;
  return true;
};
/** Codex: session metadata and message items only. */
const codexWanted = (line: string): boolean => {
  const h = head(line, 300);
  return h.includes('"session_meta"') || (h.includes('"response_item"') && h.includes('"type":"message"'));
};

/** Append, merging consecutive turns of the same role (assistants speak in several messages). */
function push(turns: Turn[], t: Turn): void {
  const last = turns[turns.length - 1];
  if (last && last.role === t.role && t.role !== 'pasted') {
    last.text = `${last.text}\n\n${t.text}`;
  } else {
    turns.push({ ...t });
  }
}

const textBlocks = (content: unknown, types: string[]): string[] => {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content
    .filter((b): b is { type: string; text: string } => !!b && typeof b === 'object' && types.includes((b as { type?: string }).type ?? '')
      && typeof (b as { text?: unknown }).text === 'string')
    .map((b) => b.text);
};

/** Claude Code: `~/.claude/projects/<dir>/<session>.jsonl`. */
export async function parseClaudeCode(path: string): Promise<ParsedSession> {
  const turns: Turn[] = [];
  const sessionId = basename(path, '.jsonl');
  let innerId: string | undefined;
  let cwd: string | undefined;
  let startedAt = '';
  let updatedAt = '';
  for await (const raw of lines(path, claudeWanted)) {
    const d = raw as Record<string, any>;
    if (d.type !== 'user' && d.type !== 'assistant') continue;
    if (d.isSidechain || d.isMeta) continue;
    if (typeof d.sessionId === 'string' && !innerId) innerId = d.sessionId;
    if (typeof d.cwd === 'string' && !cwd) cwd = d.cwd;
    const at = typeof d.timestamp === 'string' ? d.timestamp : undefined;
    const content = d.message?.content;
    let hadText = false;
    if (d.type === 'user') {
      for (const text of textBlocks(content, ['text'])) {
        for (const t of cleanUserText(text)) { push(turns, { ...t, ...(at ? { at } : {}) }); hadText = true; }
      }
    } else {
      for (const text of textBlocks(content, ['text'])) {
        if (text.trim()) { push(turns, { role: 'assistant', text: text.trim(), ...(at ? { at } : {}) }); hadText = true; }
      }
    }
    if (hadText && at) { if (!startedAt) startedAt = at; updatedAt = at; }
  }
  const mtime = new Date(statSync(path).mtimeMs).toISOString();
  return { sessionId, innerId, cwd, startedAt: startedAt || mtime, updatedAt: updatedAt || mtime, turns };
}

/** Codex: `~/.codex/sessions/<yyyy>/<mm>/<dd>/rollout-…-<uuid>.jsonl`. */
export async function parseCodex(path: string): Promise<ParsedSession> {
  const turns: Turn[] = [];
  let innerId = '';
  let remote: string | undefined;
  let cwd: string | undefined;
  let startedAt = '';
  let updatedAt = '';
  for await (const raw of lines(path, codexWanted)) {
    const d = raw as Record<string, any>;
    const p = d.payload ?? {};
    const at = typeof d.timestamp === 'string' ? d.timestamp : undefined;
    if (d.type === 'session_meta') {
      innerId = p.session_id ?? p.id ?? innerId;
      cwd = p.cwd ?? cwd;
      const url = p.git?.repository_url ?? p.git?.remote_url ?? p.git?.origin_url;
      if (typeof url === 'string' && url) remote = url;
      if (typeof p.timestamp === 'string' && !startedAt) startedAt = p.timestamp;
      continue;
    }
    if (d.type !== 'response_item' || p.type !== 'message') continue;
    if (at) { if (!startedAt) startedAt = at; updatedAt = at; }
    if (p.role === 'user') {
      for (const text of textBlocks(p.content, ['input_text'])) {
        for (const t of cleanUserText(text)) push(turns, { ...t, ...(at ? { at } : {}) });
      }
    } else if (p.role === 'assistant') {
      for (const text of textBlocks(p.content, ['output_text'])) {
        if (text.trim()) push(turns, { role: 'assistant', text: text.trim(), ...(at ? { at } : {}) });
      }
    }
  }
  const sessionId = basename(path, '.jsonl');
  const mtime = new Date(statSync(path).mtimeMs).toISOString();
  return { sessionId, innerId: innerId || undefined, remote, cwd, startedAt: startedAt || mtime, updatedAt: updatedAt || mtime, turns };
}

/**
 * Gemini CLI: `~/.gemini/tmp/<project hash>/chats/<session>.json`. The docs say
 * only "session transcript JSON": no schema. Read tolerantly — one JSON
 * document with `messages`, or JSON lines — keeping `user` and `gemini`
 * messages whose content is a string or a list of text parts.
 */
export function parseGemini(path: string): ParsedSession {
  const raw = readFileSync(path, 'utf8');
  let doc: Record<string, any> = {};
  let messages: Record<string, any>[] = [];
  try {
    doc = JSON.parse(raw) as Record<string, any>;
    messages = Array.isArray(doc.messages) ? doc.messages : Array.isArray(doc) ? doc as Record<string, any>[] : [];
  } catch {
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let o: Record<string, any>;
      try { o = JSON.parse(line) as Record<string, any>; } catch { continue; }
      if (Array.isArray(o.messages)) { doc = { ...doc, ...o }; messages.push(...o.messages); } else if (o.type || o.role) messages.push(o);
      else doc = { ...doc, ...o };
    }
  }
  const textOf = (c: unknown): string => {
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.map(textOf).filter(Boolean).join('\n');
    if (c && typeof c === 'object') {
      const o = c as Record<string, unknown>;
      if (o.thought === true) return '';
      if (typeof o.text === 'string') return o.text;
      if (Array.isArray(o.parts)) return textOf(o.parts);
    }
    return '';
  };
  const turns: Turn[] = [];
  let startedAt = typeof doc.startTime === 'string' ? doc.startTime : typeof doc.createdAt === 'string' ? doc.createdAt : '';
  let updatedAt = typeof doc.lastUpdated === 'string' ? doc.lastUpdated : typeof doc.updatedAt === 'string' ? doc.updatedAt : '';
  let cwd = typeof doc.cwd === 'string' ? doc.cwd
    : typeof doc.projectRoot === 'string' ? doc.projectRoot
      : typeof doc.metadata?.cwd === 'string' ? doc.metadata.cwd
        : typeof doc.metadata?.projectRoot === 'string' ? doc.metadata.projectRoot
          : undefined;
  if (!cwd && basename(dirname(path)) === 'chats') {
    try {
      const p = readFileSync(join(dirname(dirname(path)), '.project_root'), 'utf8').trim();
      if (p) cwd = p;
    } catch { /* no .project_root */ }
  }
  for (const m of messages) {
    const kind = String(m.type ?? m.role ?? '').toLowerCase();
    const at = typeof m.timestamp === 'string' ? m.timestamp : undefined;
    const text = textOf(m.content ?? m.parts ?? m.text).trim();
    if (!text) continue;
    if (at) { if (!startedAt) startedAt = at; if (at > updatedAt) updatedAt = at; }
    if (kind === 'user') for (const t of cleanUserText(text)) push(turns, { ...t, ...(at ? { at } : {}) });
    else if (kind === 'gemini' || kind === 'model' || kind === 'assistant') push(turns, { role: 'assistant', text, ...(at ? { at } : {}) });
  }
  const mtime = new Date(statSync(path).mtimeMs).toISOString();
  return {
    sessionId: basename(path).replace(/\.jsonl?$/, ''), innerId: typeof doc.sessionId === 'string' ? doc.sessionId : undefined,
    cwd, startedAt: startedAt || mtime, updatedAt: updatedAt || mtime, turns,
  };
}

const cursorWanted = (line: string): boolean => {
  if (!line.includes('"user"') && !line.includes('"assistant"')) return false;
  if (line.length > 4096 && line.includes('"tool_result"') && !line.includes('"text"')) return false;
  return true;
};

/** Cursor: `~/.cursor/projects/<project>/agent-transcripts/<id>.jsonl` (or `<id>/<id>.jsonl`). */
export async function parseCursor(path: string): Promise<ParsedSession> {
  const turns: Turn[] = [];
  const sessionId = basename(path, '.jsonl');
  let innerId: string | undefined;
  let cwd: string | undefined;
  let startedAt = '';
  let updatedAt = '';
  for await (const raw of lines(path, cursorWanted)) {
    const d = raw as Record<string, any>;
    if (d.isSidechain || d.isMeta) continue;
    const role = String(d.role ?? d.message?.role ?? d.type ?? '').toLowerCase();
    if (role !== 'user' && role !== 'assistant') continue;
    if (typeof d.sessionId === 'string' && !innerId) innerId = d.sessionId;
    if (typeof d.cwd === 'string' && !cwd) cwd = d.cwd;
    const at = typeof d.timestamp === 'string' ? d.timestamp : undefined;
    const content = d.message?.content ?? d.content ?? d.text;
    const texts = typeof content === 'string'
      ? [content]
      : Array.isArray(content)
        ? content
          .filter((b): b is { text: string; type?: string; thought?: boolean } => !!b && typeof b === 'object'
            && !b.thought
            && (b.type === undefined || b.type === 'text' || b.type === 'input_text' || b.type === 'output_text')
            && typeof b.text === 'string')
          .map((b) => b.text)
        : [];
    let hadText = false;
    if (role === 'user') {
      for (const text of texts) {
        for (const t of cleanUserText(text)) { push(turns, { ...t, ...(at ? { at } : {}) }); hadText = true; }
      }
    } else {
      for (const text of texts) {
        if (text.trim()) { push(turns, { role: 'assistant', text: text.trim(), ...(at ? { at } : {}) }); hadText = true; }
      }
    }
    if (hadText && at) { if (!startedAt) startedAt = at; updatedAt = at; }
  }
  const mtime = new Date(statSync(path).mtimeMs).toISOString();
  return { sessionId, innerId, cwd, startedAt: startedAt || mtime, updatedAt: updatedAt || mtime, turns };
}

const antigravityWanted = (line: string): boolean => line.includes('USER_INPUT')
  || line.includes('PLANNER_RESPONSE')
  || line.includes('"user"')
  || line.includes('"assistant"')
  || line.includes('"model"')
  || line.includes('Active Workspaces:')
  || line.includes('"cwd"');

/** Antigravity: `~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript[_full].jsonl`. */
export async function parseAntigravity(path: string): Promise<ParsedSession> {
  const siblingFull = join(dirname(path), 'transcript_full.jsonl');
  const actualPath = basename(path) === 'transcript.jsonl' && existsSync(siblingFull) ? siblingFull : path;
  const convId = /[/\\]brain[/\\]([^/\\]+)[/\\]/.exec(actualPath)?.[1];
  const sessionId = convId ?? basename(actualPath).replace(/(_full)?\.jsonl$/, '');
  const innerId = convId;
  const turns: Turn[] = [];
  let cwd: string | undefined;
  let startedAt = '';
  let updatedAt = '';
  const textOf = (c: unknown): string => {
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.map(textOf).filter(Boolean).join('\n');
    if (c && typeof c === 'object') {
      const o = c as Record<string, unknown>;
      if (o.thought === true || o.type === 'thinking') return '';
      if (typeof o.text === 'string') return o.text;
      if (typeof o.content === 'string') return o.content;
    }
    return '';
  };
  for await (const raw of lines(actualPath, antigravityWanted)) {
    const step = raw as Record<string, any>;
    if (!cwd) {
      if (typeof step.cwd === 'string' && step.cwd.trim()) cwd = step.cwd.trim();
      else if (typeof step.content === 'string' && step.content.includes('Active Workspaces:')) {
        const m = /Active Workspaces:\s*\r?\n-\s*([^\r\n]+)/.exec(step.content);
        if (m?.[1]?.trim()) cwd = m[1].trim();
      }
    }
    if (step.source === 'SYSTEM') continue;
    const type = String(step.type ?? '').toUpperCase();
    const role = String(step.role ?? '').toLowerCase();
    const at = typeof step.created_at === 'string' ? step.created_at
      : typeof step.timestamp === 'string' ? step.timestamp : undefined;
    const rawText = textOf(step.content ?? step.message?.content ?? step.text).trim();
    if (!rawText) continue;
    let hadText = false;
    if (type === 'USER_INPUT' || (!type && role === 'user')) {
      for (const t of cleanUserText(rawText)) { push(turns, { ...t, ...(at ? { at } : {}) }); hadText = true; }
    } else if (type === 'PLANNER_RESPONSE' || (!type && (role === 'assistant' || role === 'model'))) {
      push(turns, { role: 'assistant', text: rawText, ...(at ? { at } : {}) });
      hadText = true;
    }
    if (hadText && at) { if (!startedAt) startedAt = at; updatedAt = at; }
  }
  const mtime = new Date(statSync(actualPath).mtimeMs).toISOString();
  return { sessionId, innerId, cwd, startedAt: startedAt || mtime, updatedAt: updatedAt || mtime, turns };
}

/** DeepSeek Harness, via @zhiwo/dsh-plugin: JSON lines of `{ role, text, at }` the plugin writes itself. */
function parseDsh(path: string): ParsedSession {
  const turns: Turn[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let o: { role?: string; text?: string; at?: string };
    try { o = JSON.parse(line); } catch { continue; }
    if (typeof o.text !== 'string' || !o.text.trim()) continue;
    if (o.role === 'user') for (const t of cleanUserText(o.text)) push(turns, { ...t, ...(o.at ? { at: o.at } : {}) });
    else if (o.role === 'assistant') push(turns, { role: 'assistant', text: o.text.trim(), ...(o.at ? { at: o.at } : {}) });
  }
  const mtime = new Date(statSync(path).mtimeMs).toISOString();
  return {
    sessionId: basename(path).replace(/\.jsonl$/, ''),
    startedAt: turns[0]?.at ?? mtime, updatedAt: turns.at(-1)?.at ?? mtime, turns,
  };
}

/** Tools whose sessions can be read. Today that is every local tool: each has a parser below. */
export const TRANSCRIPT_CLIENTS = LOCAL_TOOLS;
export type TranscriptClient = (typeof TRANSCRIPT_CLIENTS)[number];

/** One parser per tool. A tool added to LOCAL_TOOLS does not compile until it has one. */
const PARSERS: Record<TranscriptClient, (path: string) => ParsedSession | Promise<ParsedSession>> = {
  'claude-code': parseClaudeCode,
  codex: parseCodex,
  cursor: parseCursor,
  'gemini-cli': parseGemini,
  antigravity: parseAntigravity,
  dsh: parseDsh,
};

export function parseTranscript(client: TranscriptClient, path: string): Promise<ParsedSession> {
  // A request can name a tool this version does not know (a queue file from a newer one): say so plainly.
  if (!Object.hasOwn(PARSERS, client)) return Promise.reject(new Error(`unknown client ${String(client)}`));
  return Promise.resolve(PARSERS[client](path));
}

export interface TranscriptFile { client: TranscriptClient; path: string; mtime: number; bytes: number }

/** Session files on this machine, newest first. Only top-level session files, not sub-agent logs. */
export function findTranscripts(client: TranscriptClient, opts: { since?: number; home?: string } = {}): TranscriptFile[] {
  const home = opts.home ?? homedir();
  const out: TranscriptFile[] = [];
  const add = (p: string) => {
    try {
      const st = statSync(p);
      if (opts.since && st.mtimeMs < opts.since) return;
      out.push({ client, path: p, mtime: st.mtimeMs, bytes: st.size });
    } catch { /* vanished */ }
  };
  if (client === 'claude-code') {
    const base = join(toolHome.claude(home), 'projects');
    let dirs: string[] = [];
    try { dirs = readdirSync(base); } catch { return []; }
    for (const d of dirs) {
      let files: string[] = [];
      try { files = readdirSync(join(base, d)); } catch { continue; }
      for (const f of files) if (f.endsWith('.jsonl')) add(join(base, d, f));
    }
  } else if (client === 'dsh') {
    return out; // its transcripts live in the vault and are queued by the plugin itself
  } else if (client === 'cursor') {
    const base = join(toolHome.cursor(home), 'projects');
    let dirs: string[] = [];
    try { dirs = readdirSync(base); } catch { return []; }
    for (const d of dirs) {
      const root = join(base, d, 'agent-transcripts');
      let entries;
      try { entries = readdirSync(root, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (e.isFile() && e.name.endsWith('.jsonl')) add(join(root, e.name));
        else if (e.isDirectory() && e.name !== 'subagents') {
          const nested = join(root, e.name, `${e.name}.jsonl`);
          if (existsSync(nested)) add(nested);
        }
      }
    }
  } else if (client === 'gemini-cli') {
    const base = join(toolHome.gemini(home), 'tmp');
    let dirs: string[] = [];
    try { dirs = readdirSync(base); } catch { return []; }
    for (const d of dirs) {
      let files: string[] = [];
      try { files = readdirSync(join(base, d, 'chats')); } catch { continue; }
      for (const f of files) if (/\.jsonl?$/.test(f)) add(join(base, d, 'chats', f));
    }
  } else if (client === 'antigravity') {
    for (const variant of ANTIGRAVITY_DIRS) {
      const base = join(toolHome.gemini(home), variant, 'brain');
      let dirs: string[] = [];
      try { dirs = readdirSync(base); } catch { continue; }
      for (const d of dirs) {
        const logs = join(base, d, '.system_generated', 'logs');
        const full = join(logs, 'transcript_full.jsonl');
        const compact = join(logs, 'transcript.jsonl');
        if (existsSync(full)) add(full);
        else if (existsSync(compact)) add(compact);
      }
    }
  } else if (client === 'codex') {
    const walk = (dir: string, depth: number) => {
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const p = join(dir, e.name);
        if (e.isDirectory() && depth < 4) walk(p, depth + 1);
        else if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) add(p);
      }
    };
    walk(join(toolHome.codex(opts.home), 'sessions'), 0);
  } else {
    // A tool added to LOCAL_TOOLS does not compile until it says here where its sessions are.
    const unhandled: never = client;
    throw new Error(`no session finder for ${String(unhandled)}`);
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

/** A Codex hook may not say where the session file is: find it by session id. */
export function findCodexSession(sessionId: string, home?: string): string | null {
  const id = sessionId.trim();
  if (id.length < 6) return null;
  // Newest first: when several rollout files share the id, the active one is the latest.
  const hit = findTranscripts('codex', { home, since: Date.now() - 7 * 86_400_000 })
    .find((f) => {
      const base = basename(f.path, '.jsonl');
      return base === id || base.endsWith(`-${id}`);
    });
  return hit && existsSync(hit.path) ? hit.path : null;
}
