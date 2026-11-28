import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LlmNotConfiguredError, completeJSON, isLlmConfigured, parseJson } from './llmClient.js';

const KEYS = ['ZHIWO_LLM_PROVIDER', 'ZHIWO_LLM_MODEL', 'ZHIWO_LLM_API_KEY', 'ZHIWO_LLM_BASE_URL',
  'ZHIWO_LLM_NO_JSON_MODE', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY'];
let saved: Record<string, string | undefined>;
beforeEach(() => { saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]])); for (const k of KEYS) delete process.env[k]; });
afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

const fake = (reply: unknown, seen: { url?: string; init?: RequestInit } = {}) => (async (url: any, init: any) => {
  seen.url = String(url); seen.init = init;
  return new Response(JSON.stringify(reply), { status: 200 });
}) as typeof fetch;

describe('llmClient', () => {
  it('throws a typed error when nothing is configured', async () => {
    expect(isLlmConfigured()).toBe(false);
    await expect(completeJSON('x')).rejects.toBeInstanceOf(LlmNotConfiguredError);
  });

  it('tolerates fenced JSON', () => {
    expect(parseJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
  });

  it('calls Anthropic', async () => {
    process.env.ANTHROPIC_API_KEY = 'k';
    const seen: any = {};
    const out = await completeJSON('p', { fetchImpl: fake({ content: [{ type: 'text', text: '{"ok":true}' }] }, seen) });
    expect(out).toEqual({ ok: true });
    expect(seen.url).toBe('https://api.anthropic.com/v1/messages');
    expect(seen.init.headers['x-api-key']).toBe('k');
  });

  it('calls an OpenAI-compatible local endpoint without a key', async () => {
    process.env.ZHIWO_LLM_BASE_URL = 'http://localhost:11434/v1/';
    process.env.ZHIWO_LLM_MODEL = 'qwen3';
    const seen: any = {};
    const out = await completeJSON('p', { fetchImpl: fake({ choices: [{ message: { content: '{"n":2}' } }] }, seen) });
    expect(out).toEqual({ n: 2 });
    expect(seen.url).toBe('http://localhost:11434/v1/chat/completions');
    expect(seen.init.headers.authorization).toBeUndefined();
    expect(JSON.parse(seen.init.body).model).toBe('qwen3');
  });

  it('calls Gemini', async () => {
    process.env.GEMINI_API_KEY = 'g';
    const out = await completeJSON('p', { fetchImpl: fake({ candidates: [{ content: { parts: [{ text: '[1]' }] } }] }) });
    expect(out).toEqual([1]);
  });

  it('surfaces HTTP errors without the full body', async () => {
    process.env.OPENAI_API_KEY = 'k';
    const f = (async () => new Response('x'.repeat(1000), { status: 401, statusText: 'Unauthorized' })) as typeof fetch;
    await expect(completeJSON('p', { fetchImpl: f })).rejects.toThrow(/401/);
  });
});
