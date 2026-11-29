import { createHash } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DATA_NOTICE, Vault, compileSession, redact, type Turn } from '@zhiwo/core';
import { cleanConversationId } from './conversation.js';

/**
 * The logging proxy (roadmap W5): an OpenAI- / Anthropic-compatible endpoint
 * that forwards every request to the real API and keeps the conversation —
 * for clients and self-built bots that let you change the API base URL but
 * have no hooks, no MCP and no export.
 *
 *  - `POST …/chat/completions` (OpenAI and compatibles) and `POST …/messages`
 *    (Anthropic) are read: the request's user and assistant messages plus the
 *    model's reply (streamed or not) become one verbatim source. Every other
 *    path is passed through untouched.
 *  - The client's API key goes straight upstream; it is never stored or logged.
 *  - System prompts are the APP's, not the user's: they are not stored.
 *  - `inject` (opt-in) adds the user's compiled context as a system message.
 *  - A conversation is recognised by its HISTORY: every call carries the
 *    whole conversation so far, so a request whose history (everything before
 *    its last user message) is a conversation this proxy already saw continues
 *    it; anything else starts a new one. Two chats that both open with "你好"
 *    stay two. An `x-zhiwo-conversation` header overrides this. (The map lives
 *    in the proxy process: after a restart, a continuing chat starts a new source.)
 *  - The proxy's client name is untrusted by default: what is extracted from it
 *    waits in `zhiwo inbox`. Only point YOUR OWN client at it — a bot that
 *    talks to other people would put their words in your mouth.
 */

export interface ProxyOptions {
  root: string;
  /** Base URL of the real API, e.g. https://api.openai.com/v1 or https://api.anthropic.com/v1. */
  upstream: string;
  /** Client name the conversations are filed under (policy, trust). */
  client: string;
  port?: number;
  host?: string;
  /** Add the user's context as a system message. */
  inject?: boolean;
  onIngest?: (sourceRef: string) => void;
}

export interface ProxyHandle { server: Server; url: string; close(): Promise<void> }

type Kind = 'openai' | 'openai-responses' | 'anthropic';

const HOP_HEADERS = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'accept-encoding', 'keep-alive', 'upgrade']);

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => { size += c.length; if (size > 32 * 1024 * 1024) { req.destroy(); reject(new Error('body too large')); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** Text of a message's content: a string, or the text parts of a content array. */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p) => (typeof p === 'string' ? p : p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string'
      && ['text', 'input_text', 'output_text', undefined].includes((p as { type?: string }).type) ? (p as { text: string }).text : '')).filter(Boolean).join('\n');
  }
  return '';
}

/** The user and assistant turns of a request (system and tool messages are left out). */
function requestTurns(body: Record<string, any>): Turn[] {
  const turns: Turn[] = [];
  if (Array.isArray(body.messages)) {
    for (const m of body.messages) {
      if (m?.role !== 'user' && m?.role !== 'assistant') continue;
      const text = contentText(m.content).trim();
      if (text) turns.push({ role: m.role, text });
    }
    return turns;
  }
  if (typeof body.input === 'string') {
    const text = body.input.trim();
    if (text) turns.push({ role: 'user', text });
    return turns;
  }
  if (Array.isArray(body.input)) {
    for (const m of body.input) {
      if (typeof m === 'string') {
        if (m.trim()) turns.push({ role: 'user', text: m.trim() });
        continue;
      }
      if (!m || typeof m !== 'object' || (m.role !== 'user' && m.role !== 'assistant')) continue;
      const text = contentText(m.content ?? m.text).trim();
      if (text) turns.push({ role: m.role, text });
    }
  }
  return turns;
}

/** The assistant's reply from a complete (non-streamed) response body. */
function replyText(kind: Kind, json: Record<string, any>): string {
  if (kind === 'openai') return contentText(json?.choices?.[0]?.message?.content).trim();
  if (kind === 'openai-responses') {
    if (typeof json?.output_text === 'string' && json.output_text.trim()) return json.output_text.trim();
    const parts: string[] = [];
    for (const o of Array.isArray(json?.output) ? json.output : []) {
      if (o && (o.type === 'message' || o.role === 'assistant')) {
        const t = contentText(o.content ?? o.text).trim();
        if (t) parts.push(t);
      }
    }
    return parts.join('\n').trim();
  }
  return contentText(json?.content).trim();
}

/** The assistant's reply accumulated from a server-sent-events stream. */
export function streamedReply(kind: Kind, sse: string): string {
  let out = '';
  let completed = '';
  for (const line of sse.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    let ev: Record<string, any>;
    try { ev = JSON.parse(data); } catch { continue; }
    if (kind === 'openai') {
      const d = ev?.choices?.[0]?.delta?.content;
      if (typeof d === 'string') out += d;
    } else if (kind === 'openai-responses') {
      if (ev?.type === 'response.output_text.delta' && typeof ev?.delta === 'string') out += ev.delta;
      else if (ev?.type === 'response.completed' && ev?.response) completed = replyText('openai-responses', ev.response);
    } else if (ev?.type === 'content_block_delta' && typeof ev?.delta?.text === 'string') {
      out += ev.delta.text;
    }
  }
  return (out || completed).trim();
}

function injectContext(kind: Kind, body: Record<string, any>, text: string): void {
  const block = `${DATA_NOTICE}\n\n${text}`;
  if (kind === 'openai') {
    body.messages = [{ role: 'system', content: block }, ...(Array.isArray(body.messages) ? body.messages : [])];
  } else if (kind === 'openai-responses') {
    body.instructions = typeof body.instructions === 'string' && body.instructions.trim()
      ? `${body.instructions}\n\n${block}`
      : block;
  } else if (typeof body.system === 'string') body.system = `${body.system}\n\n${block}`;
  else if (Array.isArray(body.system)) body.system = [...body.system, { type: 'text', text: block }];
  else body.system = block;
}

export async function startProxy(opts: ProxyOptions): Promise<ProxyHandle> {
  const upstream = opts.upstream.replace(/\/+$/, '');
  const upstreamHasV1 = /\/v1$/i.test(new URL(upstream).pathname.replace(/\/+$/, ''));
  /** hash of a conversation's redacted turns so far → its id; bounded, oldest dropped first. */
  const known = new Map<string, string>();
  const keyOf = (turns: Turn[]) => createHash('sha256').update(JSON.stringify(turns.map((t) => [t.role, redact(t.text).text.trim()]))).digest('hex');
  const remember = (turns: Turn[], id: string) => {
    known.set(keyOf(turns), id);
    if (known.size > 10_000) known.delete(known.keys().next().value!);
  };
  if (Vault.exists(opts.root)) {
    const preload = Vault.open(opts.root);
    try {
      const cutoff = Date.now() - 7 * 86_400_000;
      for (const env of preload.sources.list({ client: opts.client })) {
        if (Date.parse(env.updatedAt) < cutoff) continue;
        const s = preload.sources.get(env.client, env.id);
        if (s?.turns.length) remember(s.turns, s.id);
      }
    } finally { preload.close(); }
  }
  /**
   * A stored conversation this request continues: one whose turns are exactly
   * the request's history (updated in the last week). A first message cannot be
   * matched this way: a client retrying it and a new chat that opens with the
   * same words look identical, and merging two chats would corrupt both.
   */
  const findStored = (redacted: Turn[], historyLength: number): string | undefined => {
    const vault = Vault.open(opts.root);
    try {
      const now = Date.now();
      const same = (a: Turn[], b: Turn[]) => a.length === b.length && a.every((t, i) => t.role === b[i]!.role && t.text === b[i]!.text.trim());
      for (const env of vault.sources.list({ client: opts.client })) {
        const age = now - Date.parse(env.updatedAt);
        if (historyLength > 0 && env.turnCount === historyLength && age < 7 * 86_400_000) {
          const s = vault.sources.get(env.client, env.id);
          if (s && same(redacted.slice(0, historyLength), s.turns)) return s.id;
        }
      }
      return undefined;
    } finally { vault.close(); }
  };

  /** `turns` is the request's history including its new user message (not yet the reply). */
  const conversationOf = (req: IncomingMessage, turns: Turn[]): string => {
    const given = req.headers['x-zhiwo-conversation'];
    if (typeof given === 'string' && given.trim()) return cleanConversationId(given.trim());
    let lastUser = turns.length - 1;
    while (lastUser >= 0 && turns[lastUser]!.role !== 'user') lastUser -= 1;
    const before = turns.slice(0, Math.max(0, lastUser));
    const seen = before.length ? known.get(keyOf(before)) : undefined;
    if (seen) return seen;
    // Not in this process's memory (the proxy restarted): look at what is stored. Stored turns are
    // redacted, so compare the redacted request.
    const stored = before.length ? findStored(turns.map((t) => ({ ...t, text: redact(t.text).text.trim() })), before.length) : undefined;
    if (stored) return stored;
    const first = turns.find((t) => t.role === 'user')?.text ?? '';
    return `p-${createHash('sha256').update(`${first}\n${Date.now()}\n${Math.random()}`).digest('hex').slice(0, 16)}`;
  };

  const store = (id: string, turns: Turn[]) => {
    const vault = Vault.open(opts.root);
    try {
      vault.via = 'proxy';
      vault.actor = `agent:${opts.client}`;
      const now = new Date().toISOString();
      const existing = vault.sources.get(opts.client, id);
      const r = vault.sources.ingest({
        id, client: opts.client, channel: 'proxy', kind: 'chat', fidelity: 'verbatim',
        occurredAt: existing?.occurredAt ?? now, updatedAt: now, space: 'personal', conversation: id, ended: true,
      }, turns.map((t) => ({ ...t, at: t.at ?? now })));
      if (r.created || r.added || r.replaced) {
        vault.activity({ action: 'proxy', detail: `${opts.client}:${id} ${r.created ? '新对话' : `+${r.added} 轮`}` });
        opts.onIngest?.(`${opts.client}:${id}`);
      }
    } finally { vault.close(); }
  };

  const contextText = (): string => {
    const vault = Vault.open(opts.root);
    try { return compileSession(vault, vault.policy(opts.client), {}).text; } finally { vault.close(); }
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawReqPath = req.url ?? '/';
    const path = upstreamHasV1 ? rawReqPath.replace(/^\/v1(?=\/|$|\?)/, '') : rawReqPath;
    const urlPath = path.split('?')[0]!;
    const kind: Kind | null = req.method === 'POST' && /\/chat\/completions$/.test(urlPath) ? 'openai'
      : req.method === 'POST' && /\/responses$/.test(urlPath) ? 'openai-responses'
        : req.method === 'POST' && /\/messages$/.test(urlPath) ? 'anthropic' : null;
    const raw = req.method === 'GET' || req.method === 'HEAD' ? Buffer.alloc(0) : await readBody(req);
    let body: Record<string, any> | null = null;
    let forward = raw;
    if (kind) {
      try { body = JSON.parse(raw.toString('utf8')); } catch { body = null; }
      if (body && opts.inject) {
        const text = contextText();
        if (text) { injectContext(kind, body, text); forward = Buffer.from(JSON.stringify(body)); }
      }
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (HOP_HEADERS.has(k) || k === 'x-zhiwo-conversation' || v === undefined) continue;
      headers[k] = Array.isArray(v) ? v.join(', ') : v;
    }
    headers['accept-encoding'] = 'identity';
    const ac = new AbortController();
    const onClose = () => { if (!res.writableEnded) ac.abort(); };
    res.on('close', onClose);
    const chunks: Buffer[] = [];
    let up: globalThis.Response;
    try {
      up = await fetch(`${upstream}${path}`, {
        method: req.method, headers, body: forward.length ? new Uint8Array(forward) : undefined, redirect: 'manual', signal: ac.signal,
      });
      const outHeaders: Record<string, string> = {};
      up.headers.forEach((v, k) => { if (!HOP_HEADERS.has(k) && k.toLowerCase() !== 'content-encoding') outHeaders[k] = v; });
      res.writeHead(up.status, outHeaders);
      if (up.body) {
        for await (const chunk of up.body as unknown as AsyncIterable<Uint8Array>) {
          if (ac.signal.aborted) break;
          const b = Buffer.from(chunk);
          res.write(b);
          if (kind) chunks.push(b);
        }
      }
      if (!res.writableEnded) res.end();
    } catch (err) {
      if (ac.signal.aborted) return;
      throw err;
    } finally {
      res.off('close', onClose);
    }
    if (!kind || !body || up.status >= 400) return;
    // Keep the conversation (after the client has its answer: logging never delays the reply).
    try {
      const text = Buffer.concat(chunks).toString('utf8');
      const streamed = (up.headers.get('content-type') ?? '').includes('text/event-stream');
      const reply = streamed ? streamedReply(kind, text) : replyText(kind, JSON.parse(text));
      const turns = requestTurns(body);
      if (!turns.some((t) => t.role === 'user')) return;
      const id = conversationOf(req, turns);
      if (reply) turns.push({ role: 'assistant', text: reply });
      // The next call of this conversation will carry exactly these turns as its history.
      remember(turns, id);
      store(id, turns);
    } catch { /* a reply we cannot read is passed through, just not kept */ }
  }

  const server = createHttpServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      console.error('zhiwo proxy:', e);
      if (!res.headersSent) { res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'zhiwo proxy could not reach the upstream API' } })); } else res.end();
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(opts.port ?? 8788, opts.host ?? '127.0.0.1', () => resolve()); });
  const a = server.address() as AddressInfo;
  return {
    server, url: `http://${a.family === 'IPv6' ? `[${a.address}]` : a.address}:${a.port}/v1`,
    close: () => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }),
  };
}
