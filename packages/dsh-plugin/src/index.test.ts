/// <reference types="vitest" />
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPlugin, type DshContext } from './index.js';

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'zhiwo-dsh-')); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

/** Just enough of dsh: an event bus and the system-prompt service. */
function fakeDsh() {
  const listeners = new Map<string, ((...a: any[]) => unknown)[]>();
  const contexts: { name: string; text: (a: any) => string }[] = [];
  const ctx: DshContext = {
    on: (e, l) => { listeners.set(e, [...(listeners.get(e) ?? []), l]); },
    systemPrompt: { context: (spec) => { contexts.push(spec); } },
  };
  const emit = async (e: string, ...a: any[]) => { for (const l of listeners.get(e) ?? []) await l(...a); };
  return { ctx, emit, contexts };
}

describe('dsh plugin', () => {
  it('contributes the session context and captures only the human and the final reply, then queues each turn', async () => {
    const calls: { args: string[]; stdin: string }[] = [];
    const plugin = createPlugin({
      home, now: () => 1_764_300_000_000,
      run: async (args, stdin) => {
        calls.push({ args, stdin });
        return args[1] === 'session-start' ? JSON.stringify({ hookSpecificOutput: { additionalContext: '<zhiwo>回答先给结论</zhiwo>' } }) : '';
      },
    });
    const { ctx, emit, contexts } = fakeDsh();
    plugin(ctx);
    const session = { id: 'sess/1', header: { cwd: '/work/app' } };
    await emit('agent/created', { agent: { id: 'a1', session }, source: 'startup' });
    expect(calls[0]).toMatchObject({ args: ['hook', 'session-start', '--client', 'dsh'] });
    expect(JSON.parse(calls[0]!.stdin)).toEqual({ cwd: '/work/app' });
    expect(contexts[0]!.text({ session })).toBe('<zhiwo>回答先给结论</zhiwo>');

    await emit('session/event', session, { type: 'user/message', time: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '以后都用 Go 写后端' }] } });
    await emit('session/event', session, { type: 'user/message', time: 2, data: { source: { kind: 'hooks-claude-code' }, content: [{ type: 'text', text: '注入的上下文' }] } });
    await emit('session/event', session, { type: 'assistant/message', time: 3, data: { message: { content: [{ type: 'text', text: '我先看看' }] } } });
    await emit('session/event', session, { type: 'tool/call', time: 4, data: { name: 'shell' } });
    await emit('session/event', session, { type: 'assistant/message', time: 5, data: { message: { content: [{ type: 'text', text: '好的，用 Go。' }] } } });
    await emit('session/event', session, { type: 'turn/end', time: 6, data: { turn: 1, reason: 'done' } });

    const file = join(home, '.zhiwo', 'transcripts', 'dsh', 'sess-1.jsonl');
    const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.map((l) => [l.role, l.text])).toEqual([['user', '以后都用 Go 写后端'], ['assistant', '好的，用 Go。']]);
    const queued = calls.find((c) => c.args[1] === 'capture')!;
    expect(queued.args).toEqual(['hook', 'capture', '--client', 'dsh']);
    expect(JSON.parse(queued.stdin)).toMatchObject({ session_id: 'sess/1', transcript_path: file, hook_event_name: 'Stop', cwd: '/work/app' });

    await emit('session/disposed', session);
    expect(JSON.parse(calls.at(-1)!.stdin).hook_event_name).toBe('SessionEnd');
  });

  it('a session never gets another session’s context', async () => {
    const plugin = createPlugin({ home, now: () => 0, run: async (args) => (args[1] === 'session-start' ? JSON.stringify({ hookSpecificOutput: { additionalContext: 'acme 的约定' } }) : '') });
    const { ctx, emit, contexts } = fakeDsh();
    plugin(ctx);
    await emit('agent/created', { agent: { id: 'a', session: { id: 'acme' } } });
    expect(contexts[0]!.text({ session: { id: 'acme' } })).toBe('acme 的约定');
    expect(contexts[0]!.text({ session: { id: 'blog' } })).toBe('');
  });

  it('finds the context whether assembly passes the session or only the agent', async () => {
    const plugin = createPlugin({ home, now: () => 0, run: async (args) => (args[1] === 'session-start' ? JSON.stringify({ hookSpecificOutput: { additionalContext: 'ctx' } }) : '') });
    const { ctx, emit, contexts } = fakeDsh();
    plugin(ctx);
    await emit('agent/created', { agent: { id: 'agent-1' } }); // no session on the agent yet
    expect(contexts[0]!.text({ agent: { id: 'agent-1' } })).toBe('ctx');
    await emit('agent/created', { agent: { id: 'agent-2', session: { id: 'sess-2' } } });
    expect(contexts[0]!.text({ session: { id: 'sess-2' } })).toBe('ctx');
    expect(contexts[0]!.text({ agent: { id: 'agent-2' } })).toBe('ctx');
  });

  it('a failing zhiwo never breaks the harness', async () => {
    const plugin = createPlugin({ home: '/nonexistent/\0bad', now: () => 0, run: async () => 'not json' });
    const { ctx, emit, contexts } = fakeDsh();
    plugin(ctx);
    await emit('agent/created', { agent: { id: 'a', session: { id: 's' } } });
    expect(contexts[0]!.text({})).toBe('');
    await expect(emit('session/event', { id: 's' }, { type: 'user/message', data: { source: { kind: 'user' }, content: 'hi' } })).resolves.toBeUndefined();
  });

  it('uses runSync for Turn-1 context before agent/created resolves, redacts transcripts, cleans up subagents, and obeys capture off', async () => {
    const syncCalls: string[][] = [];
    const asyncCalls: string[][] = [];
    const plugin = createPlugin({
      home,
      now: () => 1_764_300_000_000,
      runSync: (args) => {
        syncCalls.push(args);
        return JSON.stringify({ hookSpecificOutput: { additionalContext: '同步 首轮 上下文' } });
      },
      run: async (args) => {
        asyncCalls.push(args);
        return JSON.stringify({ hookSpecificOutput: { additionalContext: '异步 上下文' } });
      },
    });
    const { ctx, emit, contexts } = fakeDsh();
    plugin(ctx);
    const session = { id: 'turn1-sess', header: { cwd: '/work/p' } };
    // Prompt assembled BEFORE agent/created fires: falls back synchronously.
    expect(contexts[0]!.text({ session, agent: { id: 'a-main', session } })).toBe('同步 首轮 上下文');
    expect(syncCalls).toHaveLength(1);
    // agent/created reuses cached session context and registers subagent without re-invoking session-start.
    await emit('agent/created', { agent: { id: 'a-sub', session } });
    expect(asyncCalls).toHaveLength(0);
    expect(contexts[0]!.text({ agent: { id: 'a-sub' } })).toBe('同步 首轮 上下文');

    // Secret in user prompt is redacted before hitting .jsonl on disk.
    await emit('session/event', session, { type: 'user/message', time: 1, data: { source: { kind: 'user' }, content: 'key=sk-ant-api03-FAKEfakeFAKEfakeFAKEfake' } });
    await emit('session/event', session, { type: 'turn/end', time: 2, data: {} });
    const raw = readFileSync(join(home, '.zhiwo', 'transcripts', 'dsh', 'turn1-sess.jsonl'), 'utf8');
    expect(raw).not.toContain('FAKEfake');
    expect(raw).toContain('[已隐去:anthropic-key]');

    // Disposed deletes session and subagent entries from maps.
    await emit('session/disposed', session);
    expect(contexts[0]!.text({ agent: { id: 'a-sub' } })).toBe('');

    // capture.enabled = false suppresses file write and hook queue call.
    mkdirSync(join(home, '.zhiwo'), { recursive: true });
    writeFileSync(join(home, '.zhiwo', 'config.json'), JSON.stringify({ capture: { enabled: false } }));
    const offBefore = asyncCalls.length;
    await emit('session/event', { id: 'off-sess' }, { type: 'user/message', time: 3, data: { source: { kind: 'user' }, content: 'should skip' } });
    await emit('session/event', { id: 'off-sess' }, { type: 'turn/end', time: 4, data: {} });
    expect(asyncCalls).toHaveLength(offBefore);

    // Corrupt config fails closed rather than capturing when exclusions might exist.
    writeFileSync(join(home, '.zhiwo', 'config.json'), '{ broken');
    await emit('session/event', { id: 'badcfg-sess' }, { type: 'user/message', time: 5, data: { source: { kind: 'user' }, content: 'should fail closed' } });
    await emit('session/event', { id: 'badcfg-sess' }, { type: 'turn/end', time: 6, data: {} });
    expect(asyncCalls).toHaveLength(offBefore);
  });
});
