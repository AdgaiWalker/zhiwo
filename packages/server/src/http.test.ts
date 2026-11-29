import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SkillStore, Vault, pipelineStatus, processSources, type LlmCall } from '@zhiwo/core';
import { isSafePublicUrl, labelFor, startHttpServer, type HttpHandle } from './index.js';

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

  it('a token for /mcp/readonly reaches nothing else, and revoking its refresh token ends the grant', async () => {
    const reg = await (await fetch(`${h.url}/oauth/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [REDIRECT] }),
    })).json() as { client_id: string };
    const { verifier, challenge } = pkce();
    const resource = `${h.url}/mcp/readonly`;
    const ok = await fetch(`${h.url}/oauth/authorize`, {
      method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', resource, approval_code: CODE }),
    });
    const code = new URL(ok.headers.get('location')!).searchParams.get('code')!;
    const form = (b: Record<string, string>) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(b) });
    expect((await fetch(`${h.url}/oauth/token`, form({ grant_type: 'authorization_code', code, code_verifier: verifier }))).status).toBe(400); // client_id required
    const ok2 = await fetch(`${h.url}/oauth/authorize`, {
      method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', resource, approval_code: CODE }),
    });
    const code2 = new URL(ok2.headers.get('location')!).searchParams.get('code')!;
    const tok = await (await fetch(`${h.url}/oauth/token`, form({ grant_type: 'authorization_code', code: code2, client_id: reg.client_id, code_verifier: verifier }))).json() as { access_token: string; refresh_token: string };
    const auth = { authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    const init = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    expect((await fetch(`${h.url}/mcp`, { method: 'POST', headers: auth, body: init })).status).toBe(403);
    expect((await fetch(`${h.url}/v1/ingest`, { method: 'POST', headers: auth, body: '{}' })).status).toBe(403);
    expect((await fetch(`${h.url}/mcp/readonly`, { method: 'POST', headers: auth, body: init })).status).toBe(200);
    // RFC 7009 with the REFRESH token: the whole grant ends.
    expect((await fetch(`${h.url}/oauth/revoke`, form({ token: tok.refresh_token }))).status).toBe(200);
    expect(h.auth.verify(tok.access_token)).toBeNull();
    expect((await fetch(`${h.url}/oauth/token`, form({ grant_type: 'refresh_token', refresh_token: tok.refresh_token, client_id: reg.client_id }))).status).toBe(400);
  });

  it('wrong codes for one client do not lock out another', async () => {
    const register = async () => (await (await fetch(`${h.url}/oauth/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [REDIRECT] }),
    })).json() as { client_id: string }).client_id;
    const attacker = await register();
    const owner = await register();
    const post = (client_id: string, code: string) => fetch(`${h.url}/oauth/authorize`, {
      method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ response_type: 'code', client_id, redirect_uri: REDIRECT, code_challenge: pkce().challenge, code_challenge_method: 'S256', approval_code: code }),
    });
    for (let i = 0; i < 6; i += 1) await post(attacker, 'wrong'); // eslint-disable-line no-await-in-loop
    expect((await post(owner, CODE)).status).toBe(302);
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

  it('bounds open registration, and accepts only this server as the resource', async () => {
    const reg = (n: number) => fetch(`${h.url}/oauth/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: `c${n}`, redirect_uris: [REDIRECT] }),
    });
    const statuses: number[] = [];
    for (let i = 0; i < 61; i += 1) statuses.push((await reg(i)).status); // eslint-disable-line no-await-in-loop
    expect(statuses.slice(0, 60).every((x) => x === 201)).toBe(true);
    expect(statuses[60]).toBe(429);
    const known = h.auth.pruneClients(24 * 3600_000);
    expect(known).toBe(60);
    // The unused ones are forgotten after a day.
    expect(h.auth.pruneClients(24 * 3600_000, Date.now() + 25 * 3600_000)).toBe(0);
  });

  it('refuses a look-alike resource', async () => {
    const reg = await (await fetch(`${h.url}/oauth/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [REDIRECT] }),
    })).json() as { client_id: string };
    const res = await fetch(`${h.url}/oauth/authorize?${new URLSearchParams({
      response_type: 'code', client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: pkce().challenge, code_challenge_method: 'S256',
      resource: `${h.url}.evil.example/mcp`,
    })}`, { redirect: 'manual' });
    expect(new URL(res.headers.get('location')!).searchParams.get('error')).toBe('invalid_target');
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

  it('labels every tool read-only or not, and destructive or not (Claude groups, OpenAI requires it)', async () => {
    const { token } = h.auth.createPersonal('claude-ai');
    const client = await connect(token);
    try {
      const tools = (await client.listTools()).tools;
      for (const t of tools) {
        expect(typeof t.annotations?.readOnlyHint, t.name).toBe('boolean');
        expect(typeof t.annotations?.destructiveHint, t.name).toBe('boolean');
      }
      const by = Object.fromEntries(tools.map((t) => [t.name, t.annotations!]));
      expect(by.recall).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      expect(by.checkpoint).toMatchObject({ readOnlyHint: false, destructiveHint: false });
      expect(by.forget).toMatchObject({ readOnlyHint: false, destructiveHint: true });
      expect(JSON.stringify((await client.callTool({ name: 'get_me', arguments: {} })).content)).toContain('调用 checkpoint');
    } finally { await client.close(); }
    const meta = await (await fetch(`${h.url}/.well-known/oauth-authorization-server`)).json() as { scopes_supported: string[] };
    expect(meta.scopes_supported).toContain('offline_access');
  });

  it('checkpoint with a conversation_id keeps an always-on agent’s days apart', async () => {
    const { token } = h.auth.createPersonal('grok-bot');
    const client = await connect(token);
    try {
      for (const day of ['2026-11-27', '2026-11-28', '2026-11-28']) {
        await client.callTool({ name: 'checkpoint', arguments: { summary: `${day} 的要点`, conversation_id: day } }); // eslint-disable-line no-await-in-loop
      }
    } finally { await client.close(); }
    const v = Vault.open(root);
    try {
      expect(v.sources.list({ client: 'grok-bot' }).map((x) => x.id).sort()).toEqual(['2026-11-27', '2026-11-28']);
      expect(v.sources.get('grok-bot', '2026-11-28')!.turns).toHaveLength(1); // the retry added nothing
    } finally { v.close(); }
  });

  it('explain_usage never shows a record the user has since forgotten', async () => {
    const { token } = h.auth.createPersonal('claude-ai');
    const client = await connect(token);
    try {
      await client.callTool({ name: 'get_me', arguments: {} });
      const v = Vault.open(root);
      const id = v.list({ statuses: ['active'] })[0]!.item.id;
      v.forget(id);
      v.close();
      const usage = JSON.stringify((await client.callTool({ name: 'explain_usage', arguments: {} })).content);
      expect(usage).not.toContain('先给结论');
      expect(usage).toContain(`${id}（现在已不可见）`);
    } finally { await client.close(); }
  });

  it('a checkpoint retry carrying redactable text adds nothing', async () => {
    const { token } = h.auth.createPersonal('grok-bot');
    const client = await connect(token);
    try {
      for (let i = 0; i < 2; i += 1) {
        await client.callTool({ name: 'checkpoint', arguments: { summary: '用户邮箱是 someone@example.com，偏好短回答', user_quotes: ['发到 someone@example.com'], conversation_id: 'd1' } }); // eslint-disable-line no-await-in-loop
      }
    } finally { await client.close(); }
    const v = Vault.open(root);
    try { expect(v.sources.get('grok-bot', 'd1')!.turns).toHaveLength(2); } finally { v.close(); }
  });

  it('recall as_of keeps the caller’s spaces filter', async () => {
    const v = Vault.open(root);
    v.remember({ body: '工作项目用 pnpm 部署', facet: 'decision', space: 'projects/acme', source: 'user' });
    v.remember({ body: '个人博客用 npm 部署', facet: 'decision', space: 'personal', source: 'user' });
    v.close();
    const { token } = h.auth.createPersonal('claude-ai');
    const client = await connect(token);
    try {
      const r = JSON.stringify((await client.callTool({ name: 'recall', arguments: { query: '部署', spaces: ['projects/acme'], as_of: '2099-01-01' } })).content);
      expect(r).toContain('pnpm');
      expect(r).not.toContain('个人博客');
    } finally { await client.close(); }
  });

  it('skills: a client finds and loads approved ones; what it saves waits for the user', async () => {
    const v = Vault.open(root);
    new SkillStore(v).save('---\nname: weekly-report\ndescription: 写周报时使用\n---\n\n先列本周完成的事', 'user');
    v.close();
    const { token } = h.auth.createPersonal('claude-ai');
    const client = await connect(token);
    try {
      expect(JSON.stringify((await client.callTool({ name: 'find_skills', arguments: { query: '写周报' } })).content)).toContain('weekly-report');
      expect(JSON.stringify((await client.callTool({ name: 'load_skill', arguments: { name: 'weekly-report' } })).content)).toContain('先列本周完成的事');
      await client.callTool({ name: 'save_skill', arguments: { skill_md: '---\nname: deploy\ndescription: 部署时使用\n---\n\n先跑测试' } });
      const loaded = await client.callTool({ name: 'load_skill', arguments: { name: 'deploy' } });
      expect(loaded.isError).toBe(true);
    } finally { await client.close(); }
    const v2 = Vault.open(root);
    try { expect(new SkillStore(v2).list('proposed').map((k) => k.slug)).toEqual(['deploy']); } finally { v2.close(); }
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

  it('refuses invalid project slugs and spaces the client may not see', async () => {
    const cfgFile = join(root, '.zhiwo', 'config.json');
    const cfg = JSON.parse(readFileSync(cfgFile, 'utf8'));
    cfg.clients = { ...cfg.clients, doubao: { spaces: ['personal'] } };
    writeFileSync(cfgFile, JSON.stringify(cfg));
    const { token } = h.auth.createPersonal('doubao');
    const post = (project: string) => fetch(`${h.url}/v1/ingest`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ conversation_id: 'p1', project, messages: [{ role: 'user', content: '你好' }] }),
    });
    expect((await post('..')).status).toBe(400);
    expect((await post('---')).status).toBe(400);
    expect((await post('acme-api')).status).toBe(403);
    expect((await post('My Project')).status).toBe(403); // normalised to my-project, then refused by policy
    expect((await post('_my_proj_')).status).toBe(403); // normalised to my_proj via slugify, then refused by policy
    expect((await post('')).status).toBe(200); // personal
  });

  it('rejects malformed ingest bodies and trims/validates conversation_id', async () => {
    const { token } = h.auth.createPersonal('x');
    const post = (body: string) => fetch(`${h.url}/v1/ingest`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body });
    expect((await post('not json')).status).toBe(400);
    expect((await post(JSON.stringify({ conversation_id: '   ', messages: [{ role: 'user', content: 'hi' }] }))).status).toBe(400);
    const trimmed = await post(JSON.stringify({ conversation_id: '  conv-1  ', project: '_my_proj_', messages: [{ role: 'user', content: 'hi' }] }));
    expect(trimmed.status).toBe(200);
    expect(await trimmed.json()).toMatchObject({ source: 'x:conv-1', created: true });
    const v = Vault.open(root);
    try {
      expect(v.sources.get('x', 'conv-1')?.space).toBe('projects/my_proj');
    } finally { v.close(); }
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

  it('adds CORS headers consistently, persists normalized OAuth scope across refresh, and supports subpath routing', async () => {
    const health = await fetch(`${h.url}/health`);
    expect(health.headers.get('access-control-allow-origin')).toBe('*');
    const unauth = await fetch(`${h.url}/mcp`, { method: 'POST', body: '{}' });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('access-control-allow-origin')).toBe('*');

    const { token } = h.auth.createPersonal('cli-cors');
    const ctxText = await fetch(`${h.url}/v1/context?format=text`, { headers: { authorization: `Bearer ${token}` } });
    expect(ctxText.status).toBe(200);
    expect(ctxText.headers.get('access-control-allow-origin')).toBe('*');

    const mcpInit = await fetch(`${h.url}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } }),
    });
    expect(mcpInit.status).toBe(200);
    expect(mcpInit.headers.get('access-control-allow-origin')).toBe('*');

    // Normalized scope persisted through code exchange -> refresh rotation.
    const reg = await (await fetch(`${h.url}/oauth/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [REDIRECT] }),
    })).json() as { client_id: string };
    const { verifier, challenge } = pkce();
    const ok = await fetch(`${h.url}/oauth/authorize`, {
      method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        response_type: 'code', client_id: reg.client_id, redirect_uri: REDIRECT,
        code_challenge: challenge, code_challenge_method: 'S256', scope: '  zhiwo   offline_access ', approval_code: CODE,
      }),
    });
    const code = new URL(ok.headers.get('location')!).searchParams.get('code')!;
    const tok = await (await fetch(`${h.url}/oauth/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: reg.client_id, code_verifier: verifier }),
    })).json() as { refresh_token: string; scope: string };
    expect(tok.scope).toBe('zhiwo offline_access');
    const refreshed = await (await fetch(`${h.url}/oauth/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tok.refresh_token, client_id: reg.client_id }),
    })).json() as { access_token: string; scope: string };
    expect(refreshed.scope).toBe('zhiwo offline_access');
    expect(h.auth.verify(refreshed.access_token)?.scope).toBe('zhiwo offline_access');

    // Subpath publicUrl strips base prefix and reports RFC 9728 metadata with prefix.
    const sub = await startHttpServer({ root, port: 0, publicUrl: 'https://gw.example/sub', approvalCode: CODE, embedder: null });
    try {
      const subPort = (sub.server.address() as AddressInfo).port;
      const prm = await (await fetch(`http://127.0.0.1:${subPort}/.well-known/oauth-protected-resource/sub/mcp/readonly`)).json() as { resource: string };
      expect(prm.resource).toBe('https://gw.example/sub/mcp/readonly');
      const { token: subTok } = sub.auth.createPersonal('sub-cli');
      expect((await fetch(`http://127.0.0.1:${subPort}/sub/v1/context`, { headers: { authorization: `Bearer ${subTok}` } })).status).toBe(200);
    } finally { await sub.close(); }
  });

  it('blocks private/loopback/metadata SSRF client_id URLs and checks checkpoint spaces + conversation_id', async () => {
    await expect(isSafePublicUrl('https://127.0.0.1/client.json')).resolves.toBe(false);
    await expect(isSafePublicUrl('https://169.254.169.254/latest/meta-data')).resolves.toBe(false);
    await expect(isSafePublicUrl('https://[::ffff:127.0.0.1]/client.json')).resolves.toBe(false);
    await expect(isSafePublicUrl('https://localhost/client.json')).resolves.toBe(false);
    await expect(isSafePublicUrl('https://internal.example/c.json', async () => [{ address: '10.0.0.1' }])).resolves.toBe(false);
    await expect(isSafePublicUrl('https://public.example/c.json', async () => [{ address: '93.184.216.34' }])).resolves.toBe(true);
    expect((await fetch(`${h.url}/oauth/authorize?response_type=code&client_id=${encodeURIComponent('https://127.0.0.1/c.json')}`)).status).toBe(400);

    // Restrict client 'scoped-cp' to only projects/allowed-proj (so checkpoint outside that space is denied).
    const cfgFile = join(root, '.zhiwo', 'config.json');
    const cfg = JSON.parse(readFileSync(cfgFile, 'utf8'));
    cfg.clients = { ...cfg.clients, 'scoped-cp': { spaces: ['projects/allowed-proj'], trust: 'trusted' } };
    writeFileSync(cfgFile, JSON.stringify(cfg));
    const { token } = h.auth.createPersonal('scoped-cp');
    const client = new Client({ name: 'policy-test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${h.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    try {
      const denied = await client.callTool({ name: 'checkpoint', arguments: { summary: '不应写入 personal' } });
      expect(denied.isError).toBe(true);
    } finally { await client.close(); }

    // conversation_id isolates evidence across calls in one session.
    const { token: tok2 } = h.auth.createPersonal('conv-cli');
    const c2 = new Client({ name: 'conv-test', version: '0.0.0' });
    await c2.connect(new StreamableHTTPClientTransport(new URL(`${h.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${tok2}` } } }));
    try {
      const r1 = await c2.callTool({ name: 'remember', arguments: { content: '习惯早睡早起', facet: 'behavior', basis: 'observed', conversation_id: 'day-1' } });
      const id = /(\d{8}-[0-9a-f]{8})/.exec(JSON.stringify(r1.content))![1]!;
      await c2.callTool({ name: 'reinforce', arguments: { id, quote: '十点睡', conversation_id: 'day-2' } });
      const v = Vault.open(root);
      try {
        expect(v.get(id)!.item.evidence.map((e) => e.ref)).toEqual(['session:conv-cli:day-1', 'session:conv-cli:day-2']);
      } finally { v.close(); }
    } finally { await c2.close(); }
  });
});
