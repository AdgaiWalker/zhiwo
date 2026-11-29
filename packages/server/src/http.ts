import { randomBytes, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isIP, type AddressInfo } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { BUILTIN_TRUSTED, DATA_NOTICE, Vault, isValidSpace, compileContext, compileMe, permissionsOf, type Embedder, type Turn } from '@zhiwo/core';
import { AuthStore, cleanLabel, pkceMatches, sameSecret, type OAuthClient, type TokenInfo } from './auth.js';
import { createServer } from './index.js';

/**
 * `zhiwo serve`: the same MCP server over Streamable HTTP, for clients that
 * cannot start a local process — web assistants (claude.ai, ChatGPT, Grok),
 * personal agents and anything that speaks plain HTTP.
 *
 *  /mcp            all tools (policy of the token's client applies)
 *  /mcp/readonly   only `search` + `fetch` (ChatGPT deep research)
 *  /v1/ingest      POST a conversation (verbatim) — for agents without MCP
 *  /v1/context     GET the compiled profile + current context as text
 *  OAuth 2.1       metadata (RFC 9728, RFC 8414), dynamic client registration
 *                  (RFC 7591), client ID metadata documents, PKCE S256 only,
 *                  `iss` in the authorization response, refresh rotation.
 *
 * Authorization needs the user: the consent page asks for an approval code
 * that `zhiwo serve` prints on start. A stranger who finds the URL can
 * register a client, but cannot get a token without that code.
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
}

export interface HttpHandle {
  server: Server;
  url: string;
  approvalCode: string;
  auth: AuthStore;
  close(): Promise<void>;
}

const MAX_BODY = 8 * 1024 * 1024;
/** Registrations are open to anyone who can reach the server: keep them bounded. */
const REGISTER_PER_HOUR = 60;
const MAX_CLIENTS = 500;
const UNUSED_CLIENT_MS = 24 * 3600_000;

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new HttpError(413, 'too_large', 'request body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readParams(req: IncomingMessage): Promise<Record<string, string>> {
  const raw = await readBody(req);
  const type = String(req.headers['content-type'] ?? '');
  if (type.includes('application/json')) {
    const o = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    return Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v === 'string')) as Record<string, string>;
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...corsHeaders(), ...headers });
  res.end(JSON.stringify(body));
};

function isPrivateIp(ip: string): boolean {
  const noZone = ip.replace(/^\[|\]$/g, '').split('%')[0]!.toLowerCase();
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(noZone);
  const clean = hexMapped
    ? (() => {
        const hi = parseInt(hexMapped[1]!, 16);
        const lo = parseInt(hexMapped[2]!, 16);
        return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
      })()
    : noZone.replace(/^::ffff:/, '');
  const ver = isIP(clean);
  if (ver === 4) {
    const [a, b, c] = clean.split('.').map(Number) as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
    if (a === 169 && b === 254) return true; // link-local & cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (ver === 6) {
    if (clean === '::' || clean === '::1' || /^(0*:)+0*1?$/.test(clean)) return true;
    if (/^(fe[89ab][0-9a-f]|fc|fd)/i.test(clean)) return true;
    return false;
  }
  return true;
}

export async function isSafePublicUrl(
  raw: string,
  resolveHost: (host: string) => Promise<{ address: string }[]> = (h) => lookup(h, { all: true }),
): Promise<boolean> {
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== 'https:' || u.username || u.password) return false;
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return false;
  if (isIP(host)) return !isPrivateIp(host);
  try {
    const addrs = await resolveHost(host);
    return addrs.length > 0 && addrs.every((a) => !isPrivateIp(a.address));
  } catch {
    return false;
  }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/**
 * A remote client may never take the name of a local tool that is trusted by
 * default (`cli`, `claude-code`, …): a client that registers as "claude-code"
 * would otherwise write straight into the vault.
 */
export function remoteLabel(label: string): string {
  const l = cleanLabel(label) || 'web';
  return BUILTIN_TRUSTED.has(l) ? `web-${l}` : l;
}

/** Which client a web connector is, from where it wants the code sent. */
export function labelFor(redirectUri: string, clientName?: string): string {
  let host = '';
  try { host = new URL(redirectUri).hostname; } catch { /* fall through */ }
  if (/(^|\.)claude\.(ai|com)$/.test(host) || /(^|\.)anthropic\.com$/.test(host)) return 'claude-ai';
  if (/(^|\.)(chatgpt|openai)\.com$/.test(host)) return 'chatgpt';
  if (/(^|\.)(grok\.com|x\.ai)$/.test(host)) return 'grok';
  if (/(^|\.)meta\.(ai|com)$/.test(host)) return 'meta-ai';
  if (/(^|\.)(doubao|volcengine|bytedance)\.com$/.test(host)) return 'doubao';
  if (/(^|\.)deepseek\.com$/.test(host)) return 'deepseek';
  return remoteLabel(cleanLabel(clientName ?? '') || cleanLabel(host) || 'web');
}

function allowedRedirect(uri: string): boolean {
  try {
    const u = new URL(uri);
    if (u.hash) return false;
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  } catch { return false; }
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
  const cimd = new Map<string, { client: OAuthClient; at: number }>();
  /** Wrong approval codes, per client id and per caller IP so one attacker IP cannot lock out others. */
  const failures = new Map<string, number[]>();
  const ipFailures = new Map<string, number[]>();
  const MAX_IP_FAILURES = 25;
  let registrations: number[] = [];
  const cleanUrl = (u: string) => u.replace(/\/+$/, '');
  const normalizeScope = (s?: string) => (s ?? '').trim().replace(/\s+/g, ' ');
  /** The two resources this server protects; anything else is not ours. */
  const ourResource = (r: string) => [cleanUrl(`${base}/mcp`), cleanUrl(`${base}/mcp/readonly`)].includes(cleanUrl(r));
  let base = cleanUrl(opts.publicUrl ?? '');
  const idleMs = opts.sessionIdleMs ?? 30 * 60_000;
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

  // ------------------------------------------------------------ OAuth helpers

  async function resolveClient(clientId: string): Promise<OAuthClient | null> {
    const registered = auth.getClient(clientId);
    if (registered) return registered;
    // Client ID metadata document: the client id IS a public https URL describing the client.
    if (!/^https:\/\/[^/]+\/./.test(clientId)) return null;
    if (!(await isSafePublicUrl(clientId, opts.lookup))) return null;
    const cached = cimd.get(clientId);
    if (cached && Date.now() - cached.at < 10 * 60_000) return cached.client;
    try {
      const r = await fetch(clientId, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(3000) });
      if (!r.ok) return null;
      const text = await r.text();
      if (text.length > 20_000) return null;
      const doc = JSON.parse(text) as { client_id?: string; client_name?: string; redirect_uris?: unknown };
      if (doc.client_id !== clientId || !Array.isArray(doc.redirect_uris)) return null;
      const uris = doc.redirect_uris.filter((u): u is string => typeof u === 'string' && allowedRedirect(u));
      if (!uris.length) return null;
      const client: OAuthClient = { clientId, name: doc.client_name, redirectUris: uris, created: new Date().toISOString() };
      cimd.set(clientId, { client, at: Date.now() });
      return client;
    } catch { return null; }
  }

  /** Validate an authorization request. Errors before the redirect URI is trusted are shown, not redirected. */
  async function checkAuthorize(p: Record<string, string>): Promise<{ client: OAuthClient; redirectUri: string }> {
    const client = p.client_id ? await resolveClient(p.client_id) : null;
    if (!client) throw new HttpError(400, 'invalid_client', '未知的客户端（client_id 无效或元数据文档无法读取）。');
    const redirectUri = p.redirect_uri ?? (client.redirectUris.length === 1 ? client.redirectUris[0]! : '');
    if (!client.redirectUris.includes(redirectUri)) throw new HttpError(400, 'invalid_request', 'redirect_uri 不在这个客户端登记的地址里。');
    return { client, redirectUri };
  }

  function redirectError(res: ServerResponse, redirectUri: string, state: string | undefined, error: string, description: string) {
    const u = new URL(redirectUri);
    u.searchParams.set('error', error);
    u.searchParams.set('error_description', description);
    if (state) u.searchParams.set('state', state);
    u.searchParams.set('iss', base);
    res.writeHead(302, { location: u.toString() });
    res.end();
  }

  function consentPage(res: ServerResponse, p: Record<string, string>, client: OAuthClient, redirectUri: string, error?: string) {
    const label = p.label ?? labelFor(redirectUri, client.name);
    const hidden = ['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'resource', 'scope', 'response_type']
      .filter((k) => p[k] !== undefined)
      .map((k) => `<input type="hidden" name="${k}" value="${esc(p[k]!)}">`).join('');
    const host = new URL(redirectUri).host;
    res.writeHead(error ? 400 : 200, {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
      'x-frame-options': 'DENY', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http:",
    });
    res.end(`<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>连接 Zhiwo</title><style>
body{font:16px/1.6 system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem;color:#222;background:#fafafa}
h1{font-size:1.3rem}.box{background:#fff;border:1px solid #ddd;border-radius:10px;padding:1.2rem}
label{display:block;margin-top:.8rem;font-weight:600}input[type=text]{width:100%;box-sizing:border-box;padding:.5rem;font-size:1rem;border:1px solid #bbb;border-radius:6px}
button{margin-top:1rem;padding:.6rem 1.2rem;font-size:1rem;border:0;border-radius:6px;background:#222;color:#fff}
.err{color:#b00020}.muted{color:#666;font-size:.9rem}
@media (prefers-color-scheme:dark){body{background:#151515;color:#eee}.box{background:#1e1e1e;border-color:#333}input[type=text]{background:#111;color:#eee;border-color:#444}button{background:#eee;color:#111}.muted{color:#aaa}}
</style></head><body><h1>允许连接到你的 Zhiwo？</h1><div class="box">
<p><b>${esc(client.name ?? '一个客户端')}</b>（${esc(host)}）想读取你的资料，并把对话交给 Zhiwo。</p>
<p class="muted">它按客户端 <b>${esc(label)}</b> 的权限访问。除非你在配置里信任它，它写入的内容都要你确认后才生效。</p>
${error ? `<p class="err">${esc(error)}</p>` : ''}
<form method="post" action="${esc(`${base}/oauth/authorize`)}">${hidden}
<label for="code">批准码（运行 zhiwo serve 的终端里显示的那串）</label><input type="text" id="code" name="approval_code" autocomplete="off" autofocus required>
<label for="label">客户端名</label><input type="text" id="label" name="label" value="${esc(label)}">
<button type="submit">允许</button></form></div></body></html>`);
  }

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
    const id = String(b.conversation_id ?? b.id ?? '').replace(/[^A-Za-z0-9._:-]/g, '-').slice(0, 120);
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
    // Normalised the way it always was ("My Project" → my-project); refused only if nothing valid is left.
    const slug = typeof b.project === 'string' ? b.project.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-.]+|-+$/g, '') : '';
    if (typeof b.project === 'string' && b.project.trim() && !slug) throw new HttpError(400, 'invalid_request', 'project must contain letters or digits');
    const space = slug ? `projects/${slug}` : 'personal';
    if (!isValidSpace(space)) throw new HttpError(400, 'invalid_request', 'project must be a slug: lowercase letters, digits, . _ - (not starting with . or -)');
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
      const spaceAllowed = policy.spaces.includes('*') || policy.spaces.some((x) => (x.endsWith('/*') ? space.startsWith(x.slice(0, -1)) : space === x));
      if (!spaceAllowed) {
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
      const context = url.searchParams.get('context') ?? undefined;
      const project = url.searchParams.get('project');
      const p = project ? { space: `projects/${project}`, slug: project, root: '', remote: null, repoKey: null } : null;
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

  // ------------------------------------------------------------ router

  async function route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', base);
    const rawPath = url.pathname.replace(/\/+$/, '') || '/';
    const prefix = baseParts().path;
    const stripPrefix = (p: string) => (prefix && (p === prefix || p.startsWith(`${prefix}/`)) ? (p.slice(prefix.length) || '/') : p);
    const path = stripPrefix(rawPath);

    if (req.method === 'OPTIONS') { res.writeHead(204, corsHeaders()); res.end(); return; }

    if (path === '/' || path === '/health') { json(res, 200, { name: 'zhiwo', mcp: `${base}/mcp` }); return; }

    // RFC 9728 — per resource path, plus the bare form some clients try first.
    const prmPrefix = '/.well-known/oauth-protected-resource';
    const matchedPrm = rawPath.startsWith(prmPrefix) ? rawPath : path.startsWith(prmPrefix) ? path : '';
    if (matchedPrm) {
      const rest = stripPrefix(matchedPrm.slice(prmPrefix.length));
      json(res, 200, {
        resource: `${base}${rest === '/mcp/readonly' ? '/mcp/readonly' : '/mcp'}`,
        authorization_servers: [base],
        bearer_methods_supported: ['header'],
        scopes_supported: ['zhiwo'],
        resource_name: 'Zhiwo',
      });
      return;
    }
    if (
      rawPath.startsWith('/.well-known/oauth-authorization-server')
      || rawPath.startsWith('/.well-known/openid-configuration')
      || path.startsWith('/.well-known/oauth-authorization-server')
      || path.startsWith('/.well-known/openid-configuration')
    ) {
      json(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/oauth/token`,
        registration_endpoint: `${base}/oauth/register`,
        revocation_endpoint: `${base}/oauth/revoke`,
        response_types_supported: ['code'],
        response_modes_supported: ['query'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        // Claude and ChatGPT ask for offline_access to get a refresh token when it is listed.
        scopes_supported: ['zhiwo', 'offline_access'],
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
      }, corsHeaders());
      return;
    }

    if (path === '/oauth/register' && req.method === 'POST') {
      const raw = await readBody(req);
      let b: Record<string, unknown>;
      try { b = JSON.parse(raw); } catch { json(res, 400, { error: 'invalid_client_metadata', error_description: 'body must be JSON' }); return; }
      const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.filter((u): u is string => typeof u === 'string') : [];
      if (!uris.length || !uris.every(allowedRedirect)) {
        json(res, 400, { error: 'invalid_redirect_uri', error_description: 'redirect_uris must be https (or http://localhost)' });
        return;
      }
      const now = Date.now();
      registrations = registrations.filter((t) => now - t < 3600_000);
      if (registrations.length >= REGISTER_PER_HOUR || auth.pruneClients(UNUSED_CLIENT_MS, now) >= MAX_CLIENTS) {
        json(res, 429, { error: 'temporarily_unavailable', error_description: 'too many client registrations; try again later' }, { 'retry-after': '3600' });
        return;
      }
      registrations.push(now);
      const name = typeof b.client_name === 'string' ? b.client_name.slice(0, 100) : undefined;
      const c = auth.registerClient(uris, name);
      json(res, 201, {
        client_id: c.clientId, client_name: name, redirect_uris: uris, client_id_issued_at: Math.floor(Date.parse(c.created) / 1000),
        token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
      }, corsHeaders());
      return;
    }

    if (path === '/oauth/authorize') {
      const p = req.method === 'POST' ? await readParams(req) : Object.fromEntries(url.searchParams);
      let checked: { client: OAuthClient; redirectUri: string };
      try { checked = await checkAuthorize(p); } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        res.writeHead(e.status, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(e.message);
        return;
      }
      const { client, redirectUri } = checked;
      if (p.response_type !== 'code') { redirectError(res, redirectUri, p.state, 'unsupported_response_type', 'only code is supported'); return; }
      if (!p.code_challenge || p.code_challenge_method !== 'S256') {
        redirectError(res, redirectUri, p.state, 'invalid_request', 'PKCE with S256 is required');
        return;
      }
      if (p.resource && !ourResource(p.resource)) { redirectError(res, redirectUri, p.state, 'invalid_target', 'unknown resource'); return; }
      if (req.method !== 'POST') { consentPage(res, p, client, redirectUri); return; }

      const now = Date.now();
      const ip = req.socket.remoteAddress ?? 'unknown';
      const recent = (failures.get(client.clientId) ?? []).filter((t) => now - t < 10 * 60_000);
      const recentIp = (ipFailures.get(ip) ?? []).filter((t) => now - t < 10 * 60_000);
      if (recent.length >= 5 || recentIp.length >= MAX_IP_FAILURES) { consentPage(res, p, client, redirectUri, '尝试太多次，请 10 分钟后再试。'); return; }
      if (!sameSecret((p.approval_code ?? '').trim(), approvalCode)) {
        recent.push(now);
        failures.set(client.clientId, recent);
        recentIp.push(now);
        ipFailures.set(ip, recentIp);
        if (recent.length === 5 || recentIp.length === MAX_IP_FAILURES) {
          const v = Vault.open(opts.root);
          try { v.activity({ action: 'denied', detail: `授权页批准码连续输错，已暂停 10 分钟（${client.name ?? client.clientId}）` }); } finally { v.close(); }
        }
        consentPage(res, p, client, redirectUri, '批准码不对。');
        return;
      }
      const label = remoteLabel(cleanLabel(p.label ?? '') || labelFor(redirectUri, client.name));
      const scope = normalizeScope(p.scope) || undefined;
      const resource = p.resource ? cleanUrl(p.resource) : undefined;
      const code = auth.createCode({ clientId: client.clientId, label, redirectUri, challenge: p.code_challenge, resource, scope });
      const vault = Vault.open(opts.root);
      try { vault.activity({ action: 'authorize', detail: `${label}（${client.name ?? client.clientId}，${new URL(redirectUri).host}）` }); } finally { vault.close(); }
      const u = new URL(redirectUri);
      u.searchParams.set('code', code);
      if (p.state) u.searchParams.set('state', p.state);
      u.searchParams.set('iss', base);
      res.writeHead(302, { location: u.toString() });
      res.end();
      return;
    }

    if (path === '/oauth/token' && req.method === 'POST') {
      const p = await readParams(req);
      const err = (error: string, d: string) => json(res, 400, { error, error_description: d });
      if (p.grant_type === 'authorization_code') {
        const code = p.code ? auth.takeCode(p.code) : null;
        if (!code) { err('invalid_grant', 'code is invalid, used or expired'); return; }
        if (!p.client_id) { err('invalid_request', 'client_id is required'); return; }
        if (p.client_id !== code.clientId) { err('invalid_grant', 'code was issued to another client'); return; }
        if (p.redirect_uri && p.redirect_uri !== code.redirectUri) { err('invalid_grant', 'redirect_uri mismatch'); return; }
        if (p.resource && (!ourResource(p.resource) || (code.resource && cleanUrl(p.resource) !== cleanUrl(code.resource)))) {
          err('invalid_target', 'resource is not this server, or differs from the authorization request');
          return;
        }
        if (!p.code_verifier || !pkceMatches(p.code_verifier, code.challenge)) { err('invalid_grant', 'PKCE verification failed'); return; }
        const resource = p.resource ? cleanUrl(p.resource) : code.resource;
        const scope = normalizeScope(code.scope) || 'zhiwo';
        json(res, 200, { ...auth.issuePair(code.label, code.clientId, undefined, resource, scope), scope });
        return;
      }
      if (p.grant_type === 'refresh_token') {
        const r = p.refresh_token && p.client_id ? auth.refresh(p.refresh_token, p.client_id) : null;
        if (!r) { err('invalid_grant', 'refresh token is invalid, revoked or expired'); return; }
        json(res, 200, { ...r, scope: r.scope ?? 'zhiwo' });
        return;
      }
      err('unsupported_grant_type', 'use authorization_code or refresh_token');
      return;
    }

    if (path === '/oauth/revoke' && req.method === 'POST') {
      // RFC 7009: always 200; revoke only a token presented in full.
      const p = await readParams(req);
      if (p.token) auth.revokeToken(p.token);
      json(res, 200, {});
      return;
    }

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
    // Failure counts expire after 10 minutes: drop the empty ones, or bogus client ids pile up.
    for (const [id, times] of failures) {
      const live = times.filter((t) => now - t < 10 * 60_000);
      if (live.length) failures.set(id, live); else failures.delete(id);
    }
    for (const [ip, times] of ipFailures) {
      const live = times.filter((t) => now - t < 10 * 60_000);
      if (live.length) ipFailures.set(ip, live); else ipFailures.delete(ip);
    }
    for (const [id, s] of sessions) if (now - s.lastSeen > idleMs) { sessions.delete(id); void s.transport.close(); }
  }, Math.min(idleMs, 60_000));
  sweep.unref();

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 8787, opts.host ?? '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  if (!base) base = `http://${addr.family === 'IPv6' ? `[${addr.address}]` : addr.address}:${addr.port}`;

  return {
    server, url: base, approvalCode, auth,
    async close() {
      clearInterval(sweep);
      for (const s of sessions.values()) await s.transport.close().catch(() => {});
      sessions.clear();
      await new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); });
      auth.close();
    },
  };
}

/** Metadata and token endpoints are read by browser-based MCP clients and inspectors. */
function corsHeaders(): Record<string, string> {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type, mcp-session-id, mcp-protocol-version',
    'access-control-expose-headers': 'mcp-session-id, www-authenticate',
  };
}
