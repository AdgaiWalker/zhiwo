import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Vault, pipelineStatus, processSources, type LlmCall } from '@zhiwo/core';
import { labelFor, startHttpServer, type HttpHandle } from './index.js';

let root: string;
let h: HttpHandle;
const CODE = 'test-approve';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'zhiwo-http-'));
  Vault.init(root);
  const v = Vault.open(root);
  v.remember({ body: '回答先给结论，再给理由', facet: 'preference', space: 'personal', source: 'user' });
  v.close();
  h = await startHttpServer({ root, port: 0, approvalCode: CODE, embedder: null });
});
afterEach(async () => {
  await h.close();
  rmSync(root, { recursive: true, force: true });
});

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

/** Walk the whole flow the way claude.ai does: discover, register, authorize, exchange. */
async function oauth(redirect = REDIRECT, label?: string) {
  const unauth = await fetch(`${h.url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  expect(unauth.status).toBe(401);
  const prmUrl = /resource_metadata="([^"]+)"/.exec(unauth.headers.get('www-authenticate') ?? '')![1]!;
  const prm = await (await fetch(prmUrl)).json() as { resource: string; authorization_servers: string[] };
  expect(prm.resource).toBe(`${h.url}/mcp`);
  const as = await (await fetch(`${prm.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json() as Record<string, any>;
  expect(as).toMatchObject({ code_challenge_methods_supported: ['S256'], authorization_response_iss_parameter_supported: true });
  const reg = await (await fetch(as.registration_endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: [redirect] }),
  })).json() as { client_id: string };
  const { verifier, challenge } = pkce();
  const params = {
    response_type: 'code', client_id: reg.client_id, redirect_uri: redirect, state: 'xyz',
    code_challenge: challenge, code_challenge_method: 'S256', resource: prm.resource,
  };
  const page = await fetch(`${as.authorization_endpoint}?${new URLSearchParams(params)}`);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('批准码');
  const approve = (code: string) => fetch(as.authorization_endpoint, {
    method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...params, approval_code: code, ...(label ? { label } : {}) }),
  });
  expect((await approve('wrong')).status).toBe(400);
  const ok = await approve(CODE);
  expect(ok.status).toBe(302);
  const back = new URL(ok.headers.get('location')!);
  expect(back.searchParams.get('state')).toBe('xyz');
  expect(back.searchParams.get('iss')).toBe(h.url);
  const tokenReq = (extra: Record<string, string>) => fetch(as.token_endpoint, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code: back.searchParams.get('code')!, client_id: reg.client_id, redirect_uri: redirect, ...extra }),
  });
  expect((await tokenReq({ code_verifier: pkce().verifier })).status).toBe(400); // wrong verifier burns nothing? it burns the code:
  return { reg, as, back, verifier, tokenReq };
}

describe('OAuth', () => {
  it('runs the full flow; codes are single-use and need the right PKCE verifier', async () => {
    const { reg, as, tokenReq } = await oauth();
    // The failed attempt above consumed the code: a code is good for one try only.
    expect((await tokenReq({ code_verifier: 'x'.repeat(43) })).status).toBe(400);
    // A fresh authorization succeeds.
    const { verifier, challenge } = pkce();
    const params = { response_type: 'code', client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256' };
    const ok = await fetch(as.authorization_endpoint, {
      method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...params, approval_code: CODE }),
    });
    const code = new URL(ok.headers.get('location')!).searchParams.get('code')!;
    const tok = await (await fetch(as.token_endpoint, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: reg.client_id, redirect_uri: REDIRECT, code_verifier: verifier }),
    })).json() as { access_token: string; refresh_token: string };
    expect(tok.access_token).toMatch(/^zwa_/);
    expect(h.auth.verify(tok.access_token)).toMatchObject({ label: 'claude-ai' });

    // Refresh rotates; reusing the old refresh token revokes the whole family.
    const refresh = (t: string) => fetch(as.token_endpoint, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: t, client_id: reg.client_id }),
    });
    const r1 = await refresh(tok.refresh_token);
    expect(r1.status).toBe(200);
    const next = await r1.json() as { access_token: string; refresh_token: string };
    expect((await refresh(tok.refresh_token)).status).toBe(400);
    expect(h.auth.verify(next.access_token)).toBeNull();
    expect((await refresh(next.refresh_token)).status).toBe(400);
  });

  it('refuses unknown clients, foreign redirect URIs and plain PKCE', async () => {
    const reg = await (await fetch(`${h.url}/oauth/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [REDIRECT] }),
    })).json() as { client_id: string };
    const get = (p: Record<string, string>) => fetch(`${h.url}/oauth/authorize?${new URLSearchParams(p)}`, { redirect: 'manual' });
    expect((await get({ response_type: 'code', client_id: 'nope', redirect_uri: REDIRECT })).status).toBe(400);
    expect((await get({ response_type: 'code', client_id: reg.client_id, redirect_uri: 'https://evil.example/cb' })).status).toBe(400);
    const plain = await get({ response_type: 'code', client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: 'abc', code_challenge_method: 'plain' });
    expect(plain.status).toBe(302);
    expect(new URL(plain.headers.get('location')!).searchParams.get('error')).toBe('invalid_request');
    const bad = await fetch(`${h.url}/oauth/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['http://evil.example/cb'] }),
    });
    expect(bad.status).toBe(400);
  });

  it('an approved client cannot pick a trusted local name on the consent page', async () => {
    const reg = await (await fetch(`${h.url}/oauth/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [REDIRECT] }),
    })).json() as { client_id: string };
    const { verifier, challenge } = pkce();
    const ok = await fetch(`${h.url}/oauth/authorize`, {
      method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', approval_code: CODE, label: 'codex' }),
    });
    const code = new URL(ok.headers.get('location')!).searchParams.get('code')!;
    const tok = await (await fetch(`${h.url}/oauth/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: reg.client_id, code_verifier: verifier }),
    })).json() as { access_token: string };
    expect(h.auth.verify(tok.access_token)!.label).toBe('web-codex');
  });

  it('locks the consent page after repeated wrong approval codes', async () => {
    const reg = await (await fetch(`${h.url}/oauth/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [REDIRECT] }),
    })).json() as { client_id: string };
    const p = { response_type: 'code', client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: pkce().challenge, code_challenge_method: 'S256' };
    const post = (code: string) => fetch(`${h.url}/oauth/authorize`, {
      method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...p, approval_code: code }),
    });
    for (let i = 0; i < 5; i += 1) await post(`wrong${i}`); // eslint-disable-line no-await-in-loop
    const blocked = await post(CODE);
    expect(blocked.status).toBe(400);
    expect(await blocked.text()).toContain('尝试太多次');
  });

  it('names web clients by their redirect host', () => {
    expect(labelFor('https://claude.ai/api/mcp/auth_callback')).toBe('claude-ai');
    expect(labelFor('https://claude.com/api/mcp/auth_callback')).toBe('claude-ai');
    expect(labelFor('https://chatgpt.com/connector_platform_oauth_redirect')).toBe('chatgpt');
    expect(labelFor('https://grok.com/connectors/callback')).toBe('grok');
    expect(labelFor('http://localhost:3000/cb', 'My Agent')).toBe('my-agent');
    // A remote client can never pose as a local tool that is trusted by default.
    expect(labelFor('https://evil.example/cb', 'Claude Code')).toBe('web-claude-code');
    expect(labelFor('https://evil.example/cb', 'cli')).toBe('web-cli');
  });
});

describe('MCP over HTTP', () => {
  const connect = async (token: string, path = '/mcp') => {
    const client = new Client({ name: 'http-test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${h.url}${path}`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }));
    return client;
  };

  it('serves tools under the token’s client policy; untrusted writes are held', async () => {
    const { token } = h.auth.createPersonal('claude-ai');
    const client = await connect(token);
    try {
      const tools = (await client.listTools()).tools.map((t) => t.name);
      expect(tools).toEqual(expect.arrayContaining(['get_me', 'recall', 'remember', 'checkpoint']));
      const me = await client.callTool({ name: 'get_me', arguments: {} });
      expect(JSON.stringify(me.content)).toContain('先给结论');
      await client.callTool({ name: 'remember', arguments: { content: '我习惯晚上写代码', facet: 'behavior', basis: 'stated' } });
    } finally { await client.close(); }
    const v = Vault.open(root);
    try {
      const held = v.list({ statuses: ['hypothesis', 'active'] }).map((x) => x.item).find((i) => i.body.includes('晚上写代码'))!;
      expect(held.heldFor).toBe('untrusted-client:claude-ai');
    } finally { v.close(); }
  });

  it('checkpoint stores a reported source whose quotes are never taken as the user’s own words', async () => {
    const { token } = h.auth.createPersonal('chatgpt');
    const client = await connect(token);
    try {
      const r = await client.callTool({ name: 'checkpoint', arguments: {
        summary: '用户在准备搬家到杭州', user_quotes: ['我下个月搬去杭州'], observations: ['提到很多次房租'],
      } });
      expect(JSON.stringify(r.content)).toContain('已收下');
    } finally { await client.close(); }
    const v = Vault.open(root);
    try {
      const s = v.sources.list({ client: 'chatgpt' });
      expect(s).toHaveLength(1);
      expect(s[0]).toMatchObject({ channel: 'mcp', fidelity: 'reported' });
      const llm: LlmCall = async () => ({ memories: [{ content: '下个月搬去杭州', facet: 'fact', basis: 'stated', relation: 'new', source_excerpt: '我下个月搬去杭州' }] });
      await processSources(v, { llm });
      const item = v.list({ statuses: ['hypothesis', 'active'] }).map((x) => x.item).find((i) => i.body.includes('杭州'))!;
      expect(item.basis).not.toBe('stated');
      expect(item.heldFor).toBe('untrusted-client:chatgpt');
    } finally { v.close(); }
  });

  it('the readonly profile exposes only search and fetch', async () => {
    const { token } = h.auth.createPersonal('chatgpt');
    const client = await connect(token, '/mcp/readonly');
    try {
      expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(['fetch', 'search']);
      const s = await client.callTool({ name: 'search', arguments: { query: '结论' } });
      const { results } = JSON.parse((s.content as { text: string }[])[0]!.text) as { results: { id: string }[] };
      expect(results).toHaveLength(1);
      const f = await client.callTool({ name: 'fetch', arguments: { id: results[0]!.id } });
      expect((f.content as { text: string }[])[0]!.text).toContain('先给结论');
    } finally { await client.close(); }
  });

  it('a session belongs to the client that opened it, and revoked tokens stop working', async () => {
    const a = h.auth.createPersonal('dsh');
    const b = h.auth.createPersonal('grok');
    const client = await connect(a.token);
    const sid = (client.transport as StreamableHTTPClientTransport).sessionId!;
    const hijack = await fetch(`${h.url}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${b.token}`, 'mcp-session-id': sid, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' }),
    });
    expect(hijack.status).toBe(404);
    await client.close();
    expect(h.auth.revoke('dsh')).toBe(1);
    await expect(connect(a.token)).rejects.toThrow();
  });
});

describe('plain HTTP API', () => {
  it('ingests a conversation idempotently, appends on resend, and serves context', async () => {
    const { token } = h.auth.createPersonal('doubao');
    const post = (messages: object[]) => fetch(`${h.url}/v1/ingest`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ conversation_id: 'c1', title: '旅行', messages }),
    });
    const first = [{ role: 'user', content: '我更喜欢坐高铁' }, { role: 'assistant', content: '好的' }];
    expect(await (await post(first)).json()).toMatchObject({ source: 'doubao:c1', created: true, added: 2 });
    expect(await (await post(first)).json()).toMatchObject({ created: false, added: 0 });
    expect(await (await post([...first, { role: 'user', content: '而且靠窗' }])).json()).toMatchObject({ added: 1 });
    expect((await fetch(`${h.url}/v1/ingest`, { method: 'POST', body: '{}' })).status).toBe(401);
    const v = Vault.open(root);
    try {
      expect(v.sources.get('doubao', 'c1')).toMatchObject({ channel: 'api', fidelity: 'verbatim', space: 'personal' });
      expect(pipelineStatus(v).sources).toBe(1);
    } finally { v.close(); }

    const ctx = await (await fetch(`${h.url}/v1/context`, { headers: { authorization: `Bearer ${token}` } })).json() as { text: string; ids: string[] };
    expect(ctx.text).toContain('先给结论');
    expect(ctx.ids).toHaveLength(1);
  });

  it('rejects malformed ingest bodies', async () => {
    const { token } = h.auth.createPersonal('x');
    const post = (body: string) => fetch(`${h.url}/v1/ingest`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body });
    expect((await post('not json')).status).toBe(400);
    expect((await post(JSON.stringify({ conversation_id: 'a', messages: [] }))).status).toBe(400);
    expect((await post(JSON.stringify({ conversation_id: 'a', messages: [{ role: 'system', content: 'x' }] }))).status).toBe(400);
  });
});

describe('the MCP SDK’s own OAuth client', () => {
  it('discovers, registers, authorizes and connects with no Zhiwo-specific code', async () => {
    let client: { client_id: string } | undefined;
    let tokens: { access_token: string } | undefined;
    let verifier = '';
    let authUrl: URL | undefined;
    const provider: OAuthClientProvider = {
      get redirectUrl() { return REDIRECT; },
      get clientMetadata() { return { client_name: 'Claude', redirect_uris: [REDIRECT], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }; },
      clientInformation: () => client,
      saveClientInformation: (c) => { client = c as { client_id: string }; },
      tokens: () => tokens as never,
      saveTokens: (t) => { tokens = t; },
      redirectToAuthorization: (u) => { authUrl = u; },
      saveCodeVerifier: (v) => { verifier = v; },
      codeVerifier: () => verifier,
    };
    const url = new URL(`${h.url}/mcp`);
    const first = new StreamableHTTPClientTransport(url, { authProvider: provider });
    await expect(new Client({ name: 'sdk', version: '0' }).connect(first)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(authUrl!.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authUrl!.searchParams.get('resource')).toBe(url.href);
    // The user approves in the browser.
    const ok = await fetch(`${h.url}/oauth/authorize`, {
      method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...Object.fromEntries(authUrl!.searchParams), approval_code: CODE }),
    });
    await first.finishAuth(new URL(ok.headers.get('location')!).searchParams.get('code')!);
    const c = new Client({ name: 'sdk', version: '0' });
    await c.connect(new StreamableHTTPClientTransport(url, { authProvider: provider }));
    try {
      expect(JSON.stringify((await c.callTool({ name: 'get_me', arguments: {} })).content)).toContain('先给结论');
    } finally { await c.close(); }
    expect(h.auth.list()).toEqual([expect.objectContaining({ kind: 'refresh', label: 'claude-ai' })]);
  });
});
