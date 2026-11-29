/// <reference types="vitest" />
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Vault } from '@zhiwo/core';
import { startProxy, streamedReply, type ProxyHandle } from './index.js';

let root: string;
let upstream: Server;
let upUrl: string;
let proxy: ProxyHandle;
const seen: { path?: string; auth?: string; acceptEncoding?: string; body?: any }[] = [];

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'zhiwo-proxy-'));
  Vault.init(root);
  const v = Vault.open(root);
  v.remember({ body: '回答先给结论', facet: 'preference', space: 'personal', source: 'user' });
  v.close();
  seen.length = 0;
  upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
      seen.push({ path: req.url, auth: req.headers.authorization as string, acceptEncoding: req.headers['accept-encoding'] as string, body });
      if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[]}'); return; }
      if (body?.stream && req.url?.endsWith('/responses')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"已流式"}\n\n');
        res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"响应"}\n\n');
        res.end('event: response.completed\ndata: {"type":"response.completed"}\n\n');
        return;
      }
      if (body?.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"好的，"}}]}\n\n');
        res.write('data: {"choices":[{"delta":{"content":"用 pnpm。"}}]}\n\n');
        res.end('data: [DONE]\n\n');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url?.endsWith('/responses')) {
        res.end(JSON.stringify({ id: 'resp_1', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Responses 收到' }] }] }));
        return;
      }
      res.end(JSON.stringify(req.url?.endsWith('/messages') ? { content: [{ type: 'text', text: '明白' }] } : { choices: [{ message: { role: 'assistant', content: '收到' } }] }));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
  upUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
});
afterEach(async () => {
  await proxy?.close();
  await new Promise<void>((r) => upstream.close(() => r()));
  rmSync(root, { recursive: true, force: true });
});

const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
  const p = join(dir, f);
  return statSync(p).isDirectory() ? files(p) : [p];
});

describe('logging proxy', () => {
  it('forwards untouched, keeps the conversation (not the system prompt, never the key), and extends it on the next call', async () => {
    proxy = await startProxy({ root, upstream: upUrl, client: 'mybot', port: 0 });
    const call = (messages: object[]) => fetch(`${proxy.url}/chat/completions`, {
      method: 'POST', headers: { authorization: 'Bearer sk-secret-123', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', messages }),
    });
    const first = [{ role: 'system', content: '你是客服机器人' }, { role: 'user', content: '我们项目用 npm' }];
    const r1 = await (await call(first)).json() as any;
    expect(r1.choices[0].message.content).toBe('收到');
    expect(seen[0]).toMatchObject({ path: '/v1/chat/completions', auth: 'Bearer sk-secret-123' });
    await call([...first, { role: 'assistant', content: '收到' }, { role: 'user', content: [{ type: 'text', text: '改成 pnpm 吧' }] }]);
    const v = Vault.open(root);
    try {
      const list = v.sources.list({ client: 'mybot' });
      expect(list).toHaveLength(1);
      const s = v.sources.get('mybot', list[0]!.id)!;
      expect(s).toMatchObject({ channel: 'proxy', fidelity: 'verbatim' });
      expect(s.turns.map((t) => [t.role, t.text])).toEqual([['user', '我们项目用 npm'], ['assistant', '收到'], ['user', '改成 pnpm 吧'], ['assistant', '收到']]);
    } finally { v.close(); }
    const everything = files(root).map((f) => readFileSync(f).toString('latin1')).join('\n');
    expect(everything).not.toContain('sk-secret-123');
    expect(everything).not.toContain('你是客服机器人');
    // Other paths pass straight through.
    expect((await fetch(`${proxy.url}/models`)).status).toBe(200);
  });

  it('two chats with the same opening line stay two conversations', async () => {
    proxy = await startProxy({ root, upstream: upUrl, client: 'bot', port: 0 });
    const call = (messages: object[]) => fetch(`${proxy.url}/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', messages }),
    });
    await call([{ role: 'user', content: '你好' }]); // chat A
    await call([{ role: 'user', content: '你好' }]); // chat B
    await call([{ role: 'user', content: '你好' }, { role: 'assistant', content: '收到' }, { role: 'user', content: 'A 的第二句' }]);
    const v = Vault.open(root);
    try {
      const all = v.sources.list({ client: 'bot' }).map((s) => v.sources.get('bot', s.id)!);
      expect(all).toHaveLength(2);
      expect(all.map((s) => s.generation)).toEqual([1, 1]); // never rewritten
      expect(all.map((s) => s.turns.length).sort()).toEqual([2, 4]);
    } finally { v.close(); }
  });

  it('a restart does not split a conversation', async () => {
    const first = [{ role: 'user', content: '帮我看个问题' }];
    proxy = await startProxy({ root, upstream: upUrl, client: 'bot2', port: 0 });
    const call = (messages: object[]) => fetch(`${proxy.url}/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', messages }),
    });
    await call(first);
    await proxy.close();
    proxy = await startProxy({ root, upstream: upUrl, client: 'bot2', port: 0 }); // restarted
    await call([...first, { role: 'assistant', content: '收到' }, { role: 'user', content: '第二句' }]);
    const v = Vault.open(root);
    try {
      const all = v.sources.list({ client: 'bot2' });
      expect(all).toHaveLength(1);
      expect(v.sources.get('bot2', all[0]!.id)!.turns).toHaveLength(4);
    } finally { v.close(); }
  });

  it('reads streamed replies and Anthropic messages; injects context only when asked', async () => {
    proxy = await startProxy({ root, upstream: upUrl, client: 'cli-app', port: 0, inject: true });
    const sse = await (await fetch(`${proxy.url}/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: '用什么包管理器' }] }),
    })).text();
    expect(streamedReply('openai', sse)).toBe('好的，用 pnpm。');
    expect(seen[0]!.body.messages[0].role).toBe('system');
    expect(seen[0]!.body.messages[0].content).toContain('回答先给结论');
    await fetch(`${proxy.url}/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-zhiwo-conversation': 'conv-7' },
      body: JSON.stringify({ model: 'c', system: '原来的系统提示', messages: [{ role: 'user', content: '你好' }] }),
    });
    expect(seen[1]!.body.system).toContain('原来的系统提示');
    expect(seen[1]!.body.system).toContain('回答先给结论');
    const v = Vault.open(root);
    try {
      const turns = v.sources.list({ client: 'cli-app' }).map((s) => v.sources.get('cli-app', s.id)!.turns.map((t) => t.text));
      expect(turns).toEqual(expect.arrayContaining([['用什么包管理器', '好的，用 pnpm。'], ['你好', '明白']]));
      expect(v.sources.get('cli-app', 'conv-7')).not.toBeNull();
    } finally { v.close(); }
  });

  it('handles upstream without /v1, OpenAI /responses (stream & non-stream), identity encoding, and redacted history restart continuity', async () => {
    const baseWithoutV1 = upUrl.replace(/\/v1$/, '');
    proxy = await startProxy({ root, upstream: baseWithoutV1, client: 'resp-bot', port: 0, inject: true });
    // Non-streamed /responses with string input + context injected into instructions
    await fetch(`${proxy.url}/responses`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'accept-encoding': 'br, gzip' },
      body: JSON.stringify({ model: 'gpt-5', instructions: '原有指示', input: '测一下 OPENAI_API_KEY=sk-proj-FAKEfakeFAKEfakeFAKE0000' }),
    });
    expect(seen[0]!.path).toBe('/v1/responses');
    expect(seen[0]!.acceptEncoding).toBe('identity');
    expect(seen[0]!.body.instructions).toContain('原有指示');
    expect(seen[0]!.body.instructions).toContain('回答先给结论');

    // Restart proxy and continue the redacted conversation via /responses array input: must preload and extend, not fork!
    await proxy.close();
    proxy = await startProxy({ root, upstream: baseWithoutV1, client: 'resp-bot', port: 0 });
    await fetch(`${proxy.url}/responses`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5',
        stream: true,
        input: [
          { role: 'user', content: '测一下 OPENAI_API_KEY=sk-proj-FAKEfakeFAKEfakeFAKE0000' },
          { role: 'assistant', content: [{ type: 'output_text', text: 'Responses 收到' }] },
          { role: 'user', content: '继续流式输出' },
        ],
      }),
    });
    const v = Vault.open(root);
    try {
      const list = v.sources.list({ client: 'resp-bot' });
      expect(list).toHaveLength(1);
      const turns = v.sources.get('resp-bot', list[0]!.id)!.turns;
      expect(turns.map((t) => [t.role, t.text])).toEqual([
        ['user', '测一下 OPENAI_API_KEY=[已隐去:openai-key]'],
        ['assistant', 'Responses 收到'],
        ['user', '继续流式输出'],
        ['assistant', '已流式响应'],
      ]);
    } finally { v.close(); }
  });
});
