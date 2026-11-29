import { randomBytes } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { BUILTIN_TRUSTED, Vault } from '@zhiwo/core';
import { cleanLabel, pkceMatches, sameSecret, type AuthStore, type OAuthClient } from './auth.js';
import { HttpError, cleanUrl, corsHeaders, esc, json, readBody, readParams, type RequestPath } from './httpUtil.js';

/**
 * The OAuth 2.1 authorization server in front of `zhiwo serve`: metadata
 * (RFC 9728, RFC 8414), dynamic client registration (RFC 7591), client ID
 * metadata documents, the consent page, PKCE S256 only, `iss` in the
 * authorization response, refresh rotation, revocation (RFC 7009).
 *
 * Authorization needs the user: the consent page asks for an approval code
 * that `zhiwo serve` prints on start. A stranger who finds the URL can
 * register a client, but cannot get a token without that code.
 */

/** Registrations are open to anyone who can reach the server: keep them bounded. */
const REGISTER_PER_HOUR = 60;
const MAX_CLIENTS = 500;
const UNUSED_CLIENT_MS = 24 * 3600_000;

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
  resolveHost: (host: string) => Promise<{ address: string }[]> = (h) => dnsLookup(h, { all: true }),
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

export interface PendingAuthRequest {
  id: string;
  clientId: string;
  clientName?: string;
  host: string;
  label: string;
  redirectUri: string;
  scope?: string;
  resource?: string;
  createdAt: string;
}

export interface OAuthDeps {
  auth: AuthStore;
  /** Vault root, for the activity log. */
  root: string;
  approvalCode: string;
  /** The public base URL. A function: it is only known once the server listens. */
  base: () => string;
  /** DNS lookup override for validating client metadata URLs (tests). */
  lookup?: (host: string) => Promise<{ address: string }[]>;
  /** Called on GET /oauth/authorize so a local desktop UI can offer one-click approve/deny. */
  onAuthorizeRequest?: (req: PendingAuthRequest) => void;
}

export interface OAuthEndpoints {
  /** Answers the request and returns true if it is for a metadata or OAuth endpoint. */
  handle(req: IncomingMessage, res: ServerResponse, url: URL, at: RequestPath): Promise<boolean>;
  /** Forget expired failure counts. Call periodically. */
  sweep(now: number): void;
  /** Live pending browser authorization requests awaiting user decision. */
  listPending(): PendingAuthRequest[];
  /** Resolve a pending browser authorization request from a trusted local UI. */
  resolvePending(id: string, decision: 'approve' | 'deny', customLabel?: string): boolean;
}

export function createOAuth({ auth, root, approvalCode, base, lookup, onAuthorizeRequest }: OAuthDeps): OAuthEndpoints {
  const cimd = new Map<string, { client: OAuthClient; at: number }>();
  /** Wrong approval codes, per client id and per caller IP so one attacker IP cannot lock out others. */
  const failures = new Map<string, number[]>();
  const ipFailures = new Map<string, number[]>();
  const pending = new Map<string, {
    req: PendingAuthRequest;
    pollToken: string;
    challenge: string;
    state?: string;
    expiresAt: number;
    redirectTo?: string;
  }>();
  const MAX_IP_FAILURES = 25;
  let registrations: number[] = [];
  const normalizeScope = (s?: string) => (s ?? '').trim().replace(/\s+/g, ' ');
  /** The two resources this server protects; anything else is not ours. */
  const ourResource = (r: string) => [cleanUrl(`${base()}/mcp`), cleanUrl(`${base()}/mcp/readonly`)].includes(cleanUrl(r));

  function buildAuthRedirect(
    client: OAuthClient,
    redirectUri: string,
    challenge: string,
    state: string | undefined,
    rawLabel: string | undefined,
    rawScope: string | undefined,
    rawResource: string | undefined,
  ): string {
    const label = remoteLabel(cleanLabel(rawLabel ?? '') || labelFor(redirectUri, client.name));
    const scope = normalizeScope(rawScope) || undefined;
    const resource = rawResource ? cleanUrl(rawResource) : undefined;
    const code = auth.createCode({ clientId: client.clientId, label, redirectUri, challenge, resource, scope });
    const vault = Vault.open(root);
    try { vault.activity({ action: 'authorize', detail: `${label}（${client.name ?? client.clientId}，${new URL(redirectUri).host}）` }); } finally { vault.close(); }
    const u = new URL(redirectUri);
    u.searchParams.set('code', code);
    if (state) u.searchParams.set('state', state);
    u.searchParams.set('iss', base());
    return u.toString();
  }

  async function resolveClient(clientId: string): Promise<OAuthClient | null> {
    const registered = auth.getClient(clientId);
    if (registered) return registered;
    // Client ID metadata document: the client id IS a public https URL describing the client.
    if (!/^https:\/\/[^/]+\/./.test(clientId)) return null;
    if (!(await isSafePublicUrl(clientId, lookup))) return null;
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
    u.searchParams.set('iss', base());
    res.writeHead(302, { location: u.toString() });
    res.end();
  }

  function consentPage(
    res: ServerResponse,
    p: Record<string, string>,
    client: OAuthClient,
    redirectUri: string,
    error?: string,
    localPrompt?: { rid: string; pollToken: string },
  ) {
    const label = p.label ?? labelFor(redirectUri, client.name);
    const hidden = ['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'resource', 'scope', 'response_type', 'rid']
      .filter((k) => p[k] !== undefined || (k === 'rid' && localPrompt?.rid))
      .map((k) => `<input type="hidden" name="${k}" value="${esc(k === 'rid' && localPrompt?.rid ? localPrompt.rid : p[k]!)}">`).join('');
    const host = new URL(redirectUri).host;
    const nonce = localPrompt ? randomBytes(12).toString('base64url') : '';
    const prefix = new URL(base()).pathname.replace(/\/+$/, '');
    const pollPath = localPrompt ? `${prefix}/oauth/authorize/poll?rid=${encodeURIComponent(localPrompt.rid)}&pt=${encodeURIComponent(localPrompt.pollToken)}` : '';
    const csp = localPrompt
      ? `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self' https: http:`
      : "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http:";
    res.writeHead(error ? 400 : 200, {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
      'x-frame-options': 'DENY', 'content-security-policy': csp,
    });
    res.end(`<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>连接 Zhiwo</title><style>
body{font:16px/1.6 system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem;color:#222;background:#fafafa}
h1{font-size:1.3rem}.box{background:#fff;border:1px solid #ddd;border-radius:10px;padding:1.2rem}
label{display:block;margin-top:.8rem;font-weight:600}input[type=text]{width:100%;box-sizing:border-box;padding:.5rem;font-size:1rem;border:1px solid #bbb;border-radius:6px}
button{margin-top:1rem;padding:.6rem 1.2rem;font-size:1rem;border:0;border-radius:6px;background:#222;color:#fff}
.err{color:#b00020}.muted{color:#666;font-size:.9rem}.hint{background:#eff6ff;color:#1e40af;border-radius:8px;padding:.6rem .8rem;font-size:.9rem;margin:.6rem 0}
@media (prefers-color-scheme:dark){body{background:#151515;color:#eee}.box{background:#1e1e1e;border-color:#333}input[type=text]{background:#111;color:#eee;border-color:#444}button{background:#eee;color:#111}.muted{color:#aaa}.hint{background:#1e293b;color:#93c5fd}}
</style></head><body><h1>允许连接到你的 Zhiwo？</h1><div class="box">
<p><b>${esc(client.name ?? '一个客户端')}</b>（${esc(host)}）想读取你的资料，并把对话交给 Zhiwo。</p>
<p class="muted">它按客户端 <b>${esc(label)}</b> 的权限访问。除非你在配置里信任它，它写入的内容都要你确认后才生效。</p>
${localPrompt ? '<p class="hint">本机桌面客户端已弹出确认条：在客户端点「允许」即可自动完成连接，无需手抄批准码。</p>' : ''}
${error ? `<p class="err">${esc(error)}</p>` : ''}
<form method="post" action="${esc(`${base()}/oauth/authorize`)}">${hidden}
<label for="code">批准码（终端或桌面客户端连接页里显示的那串）</label><input type="text" id="code" name="approval_code" autocomplete="off" autofocus required>
<label for="label">客户端名</label><input type="text" id="label" name="label" value="${esc(label)}">
<button type="submit">允许</button></form></div>${localPrompt ? `<script nonce="${nonce}">setInterval(async()=>{try{const r=await fetch(${JSON.stringify(pollPath)});if(!r.ok)return;const d=await r.json();if(d.redirectTo)window.location.href=d.redirectTo;}catch{}},1200);</script>` : ''}</body></html>`);
  }

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL, at: RequestPath): Promise<boolean> {
    const { raw: rawPath, path, strip: stripPrefix } = at;
    // RFC 9728 — per resource path, plus the bare form some clients try first.
    const prmPrefix = '/.well-known/oauth-protected-resource';
    const matchedPrm = rawPath.startsWith(prmPrefix) ? rawPath : path.startsWith(prmPrefix) ? path : '';
    if (matchedPrm) {
      const rest = stripPrefix(matchedPrm.slice(prmPrefix.length));
      json(res, 200, {
        resource: `${base()}${rest === '/mcp/readonly' ? '/mcp/readonly' : '/mcp'}`,
        authorization_servers: [base()],
        bearer_methods_supported: ['header'],
        scopes_supported: ['zhiwo'],
        resource_name: 'Zhiwo',
      });
      return true;
    }
    if (
      rawPath.startsWith('/.well-known/oauth-authorization-server')
      || rawPath.startsWith('/.well-known/openid-configuration')
      || path.startsWith('/.well-known/oauth-authorization-server')
      || path.startsWith('/.well-known/openid-configuration')
    ) {
      json(res, 200, {
        issuer: base(),
        authorization_endpoint: `${base()}/oauth/authorize`,
        token_endpoint: `${base()}/oauth/token`,
        registration_endpoint: `${base()}/oauth/register`,
        revocation_endpoint: `${base()}/oauth/revoke`,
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
      return true;
    }

    if (path === '/oauth/register' && req.method === 'POST') {
      const raw = await readBody(req);
      let b: Record<string, unknown>;
      try { b = JSON.parse(raw); } catch { json(res, 400, { error: 'invalid_client_metadata', error_description: 'body must be JSON' }); return true; }
      const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.filter((u): u is string => typeof u === 'string') : [];
      if (!uris.length || !uris.every(allowedRedirect)) {
        json(res, 400, { error: 'invalid_redirect_uri', error_description: 'redirect_uris must be https (or http://localhost)' });
        return true;
      }
      const now = Date.now();
      registrations = registrations.filter((t) => now - t < 3600_000);
      if (registrations.length >= REGISTER_PER_HOUR || auth.pruneClients(UNUSED_CLIENT_MS, now) >= MAX_CLIENTS) {
        json(res, 429, { error: 'temporarily_unavailable', error_description: 'too many client registrations; try again later' }, { 'retry-after': '3600' });
        return true;
      }
      registrations.push(now);
      const name = typeof b.client_name === 'string' ? b.client_name.slice(0, 100) : undefined;
      const c = auth.registerClient(uris, name);
      json(res, 201, {
        client_id: c.clientId, client_name: name, redirect_uris: uris, client_id_issued_at: Math.floor(Date.parse(c.created) / 1000),
        token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
      }, corsHeaders());
      return true;
    }

    if (path === '/oauth/authorize/poll' && req.method === 'GET') {
      const rid = url.searchParams.get('rid') ?? '';
      const pt = url.searchParams.get('pt') ?? '';
      const entry = pending.get(rid);
      if (!entry || entry.expiresAt < Date.now() || !sameSecret(pt, entry.pollToken)) {
        json(res, 404, { status: 'gone' });
        return true;
      }
      if (entry.redirectTo) {
        pending.delete(rid);
        json(res, 200, { status: 'resolved', redirectTo: entry.redirectTo });
        return true;
      }
      json(res, 200, { status: 'pending' });
      return true;
    }

    if (path === '/oauth/authorize') {
      const p = req.method === 'POST' ? await readParams(req) : Object.fromEntries(url.searchParams);
      let checked: { client: OAuthClient; redirectUri: string };
      try { checked = await checkAuthorize(p); } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        res.writeHead(e.status, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(e.message);
        return true;
      }
      const { client, redirectUri } = checked;
      if (p.response_type !== 'code') { redirectError(res, redirectUri, p.state, 'unsupported_response_type', 'only code is supported'); return true; }
      if (!p.code_challenge || p.code_challenge_method !== 'S256') {
        redirectError(res, redirectUri, p.state, 'invalid_request', 'PKCE with S256 is required');
        return true;
      }
      if (p.resource && !ourResource(p.resource)) { redirectError(res, redirectUri, p.state, 'invalid_target', 'unknown resource'); return true; }
      if (req.method !== 'POST') {
        let localPrompt: { rid: string; pollToken: string } | undefined;
        if (onAuthorizeRequest) {
          const rid = randomBytes(12).toString('base64url');
          const pollToken = randomBytes(16).toString('base64url');
          const authReq: PendingAuthRequest = {
            id: rid,
            clientId: client.clientId,
            clientName: client.name,
            host: new URL(redirectUri).host,
            label: remoteLabel(cleanLabel(p.label ?? '') || labelFor(redirectUri, client.name)),
            redirectUri,
            scope: normalizeScope(p.scope) || undefined,
            resource: p.resource ? cleanUrl(p.resource) : undefined,
            createdAt: new Date().toISOString(),
          };
          pending.set(rid, {
            req: authReq,
            pollToken,
            challenge: p.code_challenge,
            state: p.state,
            expiresAt: Date.now() + 5 * 60_000,
          });
          localPrompt = { rid, pollToken };
          onAuthorizeRequest(authReq);
        }
        consentPage(res, p, client, redirectUri, undefined, localPrompt);
        return true;
      }

      const now = Date.now();
      const ip = req.socket.remoteAddress ?? 'unknown';
      const recent = (failures.get(client.clientId) ?? []).filter((t) => now - t < 10 * 60_000);
      const recentIp = (ipFailures.get(ip) ?? []).filter((t) => now - t < 10 * 60_000);
      if (recent.length >= 5 || recentIp.length >= MAX_IP_FAILURES) { consentPage(res, p, client, redirectUri, '尝试太多次，请 10 分钟后再试。'); return true; }
      if (!sameSecret((p.approval_code ?? '').trim(), approvalCode)) {
        recent.push(now);
        failures.set(client.clientId, recent);
        recentIp.push(now);
        ipFailures.set(ip, recentIp);
        if (recent.length === 5 || recentIp.length === MAX_IP_FAILURES) {
          const v = Vault.open(root);
          try { v.activity({ action: 'denied', detail: `授权页批准码连续输错，已暂停 10 分钟（${client.name ?? client.clientId}）` }); } finally { v.close(); }
        }
        consentPage(res, p, client, redirectUri, '批准码不对。');
        return true;
      }
      if (p.rid) pending.delete(p.rid);
      const location = buildAuthRedirect(client, redirectUri, p.code_challenge, p.state, p.label, p.scope, p.resource);
      res.writeHead(302, { location });
      res.end();
      return true;
    }

    if (path === '/oauth/token' && req.method === 'POST') {
      const p = await readParams(req);
      const err = (error: string, d: string) => json(res, 400, { error, error_description: d });
      if (p.grant_type === 'authorization_code') {
        const code = p.code ? auth.takeCode(p.code) : null;
        if (!code) { err('invalid_grant', 'code is invalid, used or expired'); return true; }
        if (!p.client_id) { err('invalid_request', 'client_id is required'); return true; }
        if (p.client_id !== code.clientId) { err('invalid_grant', 'code was issued to another client'); return true; }
        if (p.redirect_uri && p.redirect_uri !== code.redirectUri) { err('invalid_grant', 'redirect_uri mismatch'); return true; }
        if (p.resource && (!ourResource(p.resource) || (code.resource && cleanUrl(p.resource) !== cleanUrl(code.resource)))) {
          err('invalid_target', 'resource is not this server, or differs from the authorization request');
          return true;
        }
        if (!p.code_verifier || !pkceMatches(p.code_verifier, code.challenge)) { err('invalid_grant', 'PKCE verification failed'); return true; }
        const resource = p.resource ? cleanUrl(p.resource) : code.resource;
        const scope = normalizeScope(code.scope) || 'zhiwo';
        json(res, 200, { ...auth.issuePair(code.label, code.clientId, undefined, resource, scope), scope });
        return true;
      }
      if (p.grant_type === 'refresh_token') {
        const r = p.refresh_token && p.client_id ? auth.refresh(p.refresh_token, p.client_id) : null;
        if (!r) { err('invalid_grant', 'refresh token is invalid, revoked or expired'); return true; }
        json(res, 200, { ...r, scope: r.scope ?? 'zhiwo' });
        return true;
      }
      err('unsupported_grant_type', 'use authorization_code or refresh_token');
      return true;
    }

    if (path === '/oauth/revoke' && req.method === 'POST') {
      // RFC 7009: always 200; revoke only a token presented in full.
      const p = await readParams(req);
      if (p.token) auth.revokeToken(p.token);
      json(res, 200, {});
      return true;
    }

    return false;
  }

  function sweep(now: number): void {
    // Failure counts expire after 10 minutes: drop the empty ones, or bogus client ids pile up.
    for (const [id, times] of failures) {
      const live = times.filter((t) => now - t < 10 * 60_000);
      if (live.length) failures.set(id, live); else failures.delete(id);
    }
    for (const [ip, times] of ipFailures) {
      const live = times.filter((t) => now - t < 10 * 60_000);
      if (live.length) ipFailures.set(ip, live); else ipFailures.delete(ip);
    }
    for (const [rid, entry] of pending) {
      if (entry.expiresAt < now) pending.delete(rid);
    }
  }

  function listPending(): PendingAuthRequest[] {
    const now = Date.now();
    return [...pending.values()].filter((e) => !e.redirectTo && e.expiresAt >= now).map((e) => e.req);
  }

  function resolvePending(id: string, decision: 'approve' | 'deny', customLabel?: string): boolean {
    const entry = pending.get(id);
    if (!entry || entry.redirectTo || entry.expiresAt < Date.now()) return false;
    if (decision === 'deny') {
      const u = new URL(entry.req.redirectUri);
      u.searchParams.set('error', 'access_denied');
      u.searchParams.set('error_description', 'user denied authorization');
      if (entry.state) u.searchParams.set('state', entry.state);
      u.searchParams.set('iss', base());
      entry.redirectTo = u.toString();
    } else {
      const client: OAuthClient = {
        clientId: entry.req.clientId,
        name: entry.req.clientName,
        redirectUris: [entry.req.redirectUri],
        created: entry.req.createdAt,
      };
      entry.redirectTo = buildAuthRedirect(
        client, entry.req.redirectUri, entry.challenge, entry.state, customLabel ?? entry.req.label, entry.req.scope, entry.req.resource,
      );
    }
    entry.expiresAt = Math.min(entry.expiresAt, Date.now() + 30_000);
    return true;
  }

  return { handle, sweep, listPending, resolvePending };
}
