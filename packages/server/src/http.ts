import { randomBytes, randomUUID } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  DATA_NOTICE, Vault, applySyncBundle, collectSyncBundle, isValidSpace, compileContext, compileMe,
  permissionsOf, policyCoversSpace, projectFromSlug, slugify, type Embedder, type SyncBundle, type Turn,
} from '@zhiwo/core';
import { AuthStore, type TokenInfo } from './auth.js';
import { HttpError, cleanUrl, corsHeaders, json, readBody, requestPath } from './httpUtil.js';
import { cleanConversationId } from './conversation.js';
import { createServer } from './mcp.js';
import { createOAuth, type PendingAuthRequest } from './oauth.js';

/**
 * `zhiwo serve`: the same MCP server over Streamable HTTP, for clients that
 * cannot start a local process — web assistants (claude.ai, ChatGPT, Grok),
 * personal agents and anything that speaks plain HTTP.
 *
 *  /mcp            all tools (policy of the token's client applies)
 *  /mcp/readonly   only `search` + `fetch` (ChatGPT deep research)
 *  /v1/ingest      POST a conversation (verbatim) — for agents without MCP
 *  /v1/context     GET the compiled profile + current context as text
 *  OAuth 2.1       everything under /oauth and /.well-known — see oauth.ts
 *
 * Every token maps to a client LABEL (claude-ai, chatgpt, grok, dsh, …). That
 * label is the client name in config, so trust and permissions are the same
 * as for a local client of that name — and web clients are untrusted by
 * default: what they write waits for the user.
 */

export interface HttpOptions {
  root: string;
  port?: number;
  host?: string;
  /** The URL clients reach this server at (a tunnel, a reverse proxy). Default: the listening address. */
  publicUrl?: string;
  /** Code the consent page asks for. Default: random, printed by the CLI. */
  approvalCode?: string;
  embedder?: Embedder | null;
  /** A source was stored (checkpoint or ingest): start extraction. */
  onIngest?: (sourceRef: string) => void;
  /** Sessions idle longer than this are closed. */
  sessionIdleMs?: number;
  /** DNS lookup override for validating dynamic client metadata URLs (tests). */
  lookup?: (host: string) => Promise<{ address: string }[]>;
  /** Triggered when a browser hits GET /oauth/authorize so desktop UI can offer one-click approval. */
  onAuthorizeRequest?: (req: PendingAuthRequest) => void;
}

export interface HttpHandle {
  server: Server;
  url: string;
  approvalCode: string;
  auth: AuthStore;
  /** Hot-update the public external URL (e.g. when a local tunnel turns on/off) without restarting the server. */
  setPublicUrl(publicUrl?: string): string;
  getPublicUrl(): string;
  pendingAuthRequests(): PendingAuthRequest[];
  resolveAuthRequest(id: string, decision: 'approve' | 'deny', label?: string): boolean;
  close(): Promise<void>;
}

interface Session {
  transport: StreamableHTTPServerTransport;
  vault: Vault;
  label: string;
  profile: 'full' | 'readonly';
  lastSeen: number;
}

export async function startHttpServer(opts: HttpOptions): Promise<HttpHandle> {
  const auth = new AuthStore(opts.root);
  const approvalCode = opts.approvalCode ?? randomBytes(5).toString('hex').slice(0, 8);
  const sessions = new Map<string, Session>();
  let base = cleanUrl(opts.publicUrl ?? '');
  const idleMs = opts.sessionIdleMs ?? 30 * 60_000;
  const oauth = createOAuth({
    auth, root: opts.root, approvalCode, base: () => base, lookup: opts.lookup, onAuthorizeRequest: opts.onAuthorizeRequest,
  });

  const baseParts = () => {
    const u = new URL(base);
    return { origin: u.origin, path: u.pathname.replace(/\/+$/, '') };
  };

  const resourceMeta = (path: string) => {
    const { origin, path: prefix } = baseParts();
    return `${origin}/.well-known/oauth-protected-resource${prefix}${path}`;
  };
  const unauthorized = (res: ServerResponse, path: string, why = 'missing or invalid token') => {
    json(res, 401, { error: 'invalid_token', error_description: why }, {
      'www-authenticate': `Bearer realm="zhiwo", resource_metadata="${resourceMeta(path)}", error="invalid_token"`,
    });
  };
  /** A token issued for the read-only resource reaches nothing else. */
  const readonlyOnly = (t: TokenInfo) => Boolean(t.resource && cleanUrl(t.resource).endsWith('/mcp/readonly'));
  const forbidden = (res: ServerResponse, why: string) => json(res, 403, { error: 'insufficient_scope', error_description: why });
  const bearer = (req: IncomingMessage): TokenInfo | null => {
    const h = String(req.headers.authorization ?? '');
    const m = /^Bearer\s+(\S+)$/i.exec(h);
    return m ? auth.verify(m[1]!) : null;
  };

  // ------------------------------------------------------------ MCP sessions

  async function handleMcp(req: IncomingMessage, res: ServerResponse, path: string, token: TokenInfo) {
    for (const [k, v] of Object.entries(corsHeaders())) res.setHeader(k, v);
    const profile = path === '/mcp/readonly' ? 'readonly' : 'full';
    const sid = req.headers['mcp-session-id'];
    let body: unknown;
    if (req.method === 'POST') {
      const raw = await readBody(req);
      try { body = raw ? JSON.parse(raw) : undefined; } catch {
        json(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null });
        return;
      }
    }
    if (typeof sid === 'string') {
      const s = sessions.get(sid);
      // A session belongs to the client that opened it.
      if (!s || s.label !== token.label || s.profile !== profile) {
        json(res, 404, { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null });
        return;
      }
      s.lastSeen = Date.now();
      await s.transport.handleRequest(req, res, body);
      return;
    }
    // A new session: one vault handle per session, so actor/via of concurrent clients never mix.
    const vault = Vault.open(opts.root);
    const conversation = randomUUID();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => conversation,
      onsessioninitialized: (id) => { sessions.set(id, { transport, vault, label: token.label, profile, lastSeen: Date.now() }); },
    });
    transport.onclose = () => {
      sessions.delete(conversation);
      vault.close();
    };
    const server = createServer({
      vault, client: token.label, embedder: opts.embedder, profile,
      conversation: `http-${conversation}`, onIngest: opts.onIngest,
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
    if (!sessions.has(conversation)) await transport.close(); // not an initialize request
  }

  // ------------------------------------------------------------ plain HTTP API

  async function handleIngest(req: IncomingMessage, res: ServerResponse, token: TokenInfo) {
    const raw = await readBody(req);
    let b: Record<string, any>;
    try { b = JSON.parse(raw); } catch { throw new HttpError(400, 'invalid_json', 'body must be JSON'); }
    const id = cleanConversationId(String(b.conversation_id ?? b.id ?? ''));
    if (!id) throw new HttpError(400, 'invalid_request', 'conversation_id is required');
    if (!Array.isArray(b.messages) || !b.messages.length) throw new HttpError(400, 'invalid_request', 'messages must be a non-empty array');
    const turns: Turn[] = [];
    for (const m of b.messages as Record<string, unknown>[]) {
      const role = m.role === 'user' || m.role === 'human' ? 'user' : m.role === 'assistant' || m.role === 'ai' || m.role === 'bot' ? 'assistant' : null;
      const text = typeof m.content === 'string' ? m.content : typeof m.text === 'string' ? m.text : '';
      if (!role || !text) continue;
      const at = typeof m.at === 'string' ? m.at : typeof m.created_at === 'string' ? m.created_at : undefined;
      turns.push({ role, text, ...(at ? { at } : {}) });
    }
    if (!turns.length) throw new HttpError(400, 'invalid_request', 'no user or assistant messages with text');
    const slug = typeof b.project === 'string' ? slugify(b.project) : '';
    if (typeof b.project === 'string' && b.project.trim() && !slug) throw new HttpError(400, 'invalid_request', 'project must contain letters or digits');
    const space = slug ? `projects/${slug}` : 'personal';
    if (!isValidSpace(space)) throw new HttpError(400, 'invalid_request', 'project must be a slug: lowercase letters, digits, . _ - (not starting with ., _ or -)');
    const vault = Vault.open(opts.root);
    try {
      vault.via = 'api';
      vault.actor = `agent:${token.label}`;
      const policy = vault.policy(token.label);
      if (!permissionsOf(policy).propose) {
        vault.activity({ action: 'denied', detail: `ingest：客户端 ${token.label} 没有写入权限` });
        throw new HttpError(403, 'forbidden', `client ${token.label} may not write`);
      }
      // A client may only file conversations into spaces it is allowed to see.
      if (!policyCoversSpace(policy, space)) {
        vault.activity({ action: 'denied', detail: `ingest：客户端 ${token.label} 不能写入空间 ${space}` });
        throw new HttpError(403, 'forbidden', `client ${token.label} may not write to ${space}`);
      }
      const now = new Date().toISOString();
      const existing = vault.sources.get(token.label, id);
      const r = vault.sources.ingest({
        id, client: token.label, channel: 'api', kind: 'chat', fidelity: 'verbatim',
        occurredAt: existing?.occurredAt ?? turns[0]!.at ?? now, updatedAt: turns.at(-1)!.at ?? now,
        space, title: typeof b.title === 'string' ? b.title.slice(0, 200) : undefined,
        conversation: id, ended: b.ended !== false,
      }, turns);
      vault.activity({ action: 'ingest', detail: `${token.label}:${id} +${r.added} 轮${r.replaced ? '（重写）' : ''}` });
      opts.onIngest?.(`${token.label}:${id}`);
      json(res, 200, { source: `${token.label}:${id}`, created: r.created, added: r.added, replaced: r.replaced });
    } finally { vault.close(); }
  }

  function handleContext(url: URL, res: ServerResponse, token: TokenInfo) {
    const vault = Vault.open(opts.root);
    try {
      vault.via = 'api';
      const policy = vault.policy(token.label);
      if (!permissionsOf(policy).read) {
        vault.activity({ action: 'denied', detail: `context：客户端 ${token.label} 没有读取权限`, actor: `agent:${token.label}`, via: 'api' });
        throw new HttpError(403, 'forbidden', `client ${token.label} may not read context`);
      }
      const context = url.searchParams.get('context') ?? undefined;
      const project = url.searchParams.get('project');
      const p = project ? projectFromSlug(project) : null;
      const me = compileMe(vault, policy, { context });
      const now = compileContext(vault, policy, { project: p, context, exclude: me.ids });
      const text = [me.text, now.text].filter(Boolean).join('\n\n');
      if (url.searchParams.get('format') === 'text') {
        res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store', ...corsHeaders() });
        res.end(text ? `${DATA_NOTICE}\n\n${text}` : '');
        return;
      }
      json(res, 200, { notice: DATA_NOTICE, text, ids: [...me.ids, ...now.ids] });
    } finally { vault.close(); }
  }

  function requireSyncPolicy(vault: Vault, token: TokenInfo) {
    const policy = vault.policy(token.label);
    const can = permissionsOf(policy);
    if (policy.trust !== 'trusted' || !can.read || !can.write || !policy.spaces.includes('*') || !policy.facets.includes('*')) {
      vault.activity({ action: 'denied', detail: `sync：客户端 ${token.label} 需要 trusted 全库权限`, actor: `agent:${token.label}`, via: 'api' });
      throw new HttpError(403, 'forbidden', 'sync requires a trusted full-access client token');
    }
  }

  function handleSyncPull(url: URL, res: ServerResponse, token: TokenInfo) {
    const vault = Vault.open(opts.root);
    try {
      vault.via = 'api';
      vault.actor = `agent:${token.label}`;
      requireSyncPolicy(vault, token);
      const since = url.searchParams.get('since') ?? undefined;
      const includeSources = url.searchParams.get('include_sources') === '1';
      json(res, 200, collectSyncBundle(vault, { since, includeSources }));
    } finally { vault.close(); }
  }

  async function handleSyncPush(req: IncomingMessage, res: ServerResponse, token: TokenInfo) {
    const raw = await readBody(req);
    let bundle: SyncBundle;
    try { bundle = JSON.parse(raw) as SyncBundle; } catch { throw new HttpError(400, 'invalid_json', 'body must be JSON'); }
    if (!bundle || !Array.isArray(bundle.records)) throw new HttpError(400, 'invalid_request', 'records array is required');
    const vault = Vault.open(opts.root);
    try {
      vault.via = 'api';
      vault.actor = `agent:${token.label}`;
      requireSyncPolicy(vault, token);
      const apply = applySyncBundle(vault, bundle);
      json(res, 200, { ok: true, serverTime: new Date().toISOString(), apply });
    } finally { vault.close(); }
  }

  // ------------------------------------------------------------ router

  async function route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', base);
    const at = requestPath(url, base);
    const { path } = at;

    if (req.method === 'OPTIONS') { res.writeHead(204, corsHeaders()); res.end(); return; }

    if (path === '/' || path === '/health') { json(res, 200, { name: 'zhiwo', mcp: `${base}/mcp` }); return; }

    if (await oauth.handle(req, res, url, at)) return;

    if (path === '/mcp' || path === '/mcp/readonly') {
      const token = bearer(req);
      if (!token) { unauthorized(res, path); return; }
      if (readonlyOnly(token) && path !== '/mcp/readonly') { forbidden(res, 'this token was issued for /mcp/readonly'); return; }
      await handleMcp(req, res, path, token);
      return;
    }

    if (path === '/v1/ingest' && req.method === 'POST') {
      const token = bearer(req);
      if (!token) { unauthorized(res, '/mcp'); return; }
      if (readonlyOnly(token)) { forbidden(res, 'this token was issued for /mcp/readonly'); return; }
      await handleIngest(req, res, token);
      return;
    }
    if (path === '/v1/context' && req.method === 'GET') {
      const token = bearer(req);
      if (!token) { unauthorized(res, '/mcp'); return; }
      handleContext(url, res, token);
      return;
    }
    if (path === '/v1/sync/pull' && req.method === 'GET') {
      const token = bearer(req);
      if (!token) { unauthorized(res, '/mcp'); return; }
      if (readonlyOnly(token)) { forbidden(res, 'this token was issued for /mcp/readonly'); return; }
      handleSyncPull(url, res, token);
      return;
    }
    if (path === '/v1/sync/push' && req.method === 'POST') {
      const token = bearer(req);
      if (!token) { unauthorized(res, '/mcp'); return; }
      if (readonlyOnly(token)) { forbidden(res, 'this token was issued for /mcp/readonly'); return; }
      await handleSyncPush(req, res, token);
      return;
    }

    json(res, 404, { error: 'not_found' });
  }

  const server = createHttpServer((req, res) => {
    route(req, res).catch((e: unknown) => {
      if (res.headersSent) { res.end(); return; }
      if (e instanceof HttpError) { json(res, e.status, { error: e.code, error_description: e.message }); return; }
      // Details stay on this machine: messages can carry vault paths.
      console.error('zhiwo serve:', e);
      json(res, 500, { error: 'server_error', error_description: 'internal error (see the zhiwo serve output)' });
    });
  });

  const sweep = setInterval(() => {
    const now = Date.now();
    oauth.sweep(now);
    for (const [id, s] of sessions) if (now - s.lastSeen > idleMs) { sessions.delete(id); void s.transport.close(); }
  }, Math.min(idleMs, 60_000));
  sweep.unref();

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 8787, opts.host ?? '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const listenUrl = `http://${addr.family === 'IPv6' ? `[${addr.address}]` : addr.address}:${addr.port}`;
  if (!base) base = listenUrl;

  return {
    server,
    get url() { return base; },
    approvalCode,
    auth,
    setPublicUrl(nextUrl?: string) {
      base = nextUrl?.trim() ? cleanUrl(nextUrl.trim()) : listenUrl;
      return base;
    },
    getPublicUrl() { return base; },
    pendingAuthRequests: () => oauth.listPending(),
    resolveAuthRequest: (id, decision, label) => oauth.resolvePending(id, decision, label),
    async close() {
      clearInterval(sweep);
      for (const s of sessions.values()) await s.transport.close().catch(() => {});
      sessions.clear();
      await new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); });
      auth.close();
    },
  };
}

