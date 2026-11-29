import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CAPTURE, redact, spaceForCwd, type CaptureConfig } from '@zhiwo/core';

/**
 * Zhiwo for DeepSeek Harness (roadmap E9) — a native Cordis plugin.
 *
 * dsh's Claude Code hook bridge cannot capture conversations (it supports no
 * SessionEnd/PreCompact and always passes an empty transcript path), so this
 * plugin does what the hooks do for Claude Code and Codex, from inside dsh:
 *
 *  - CONTEXT: when an agent starts (`agent/created`), it asks
 *    `zhiwo hook session-start --client dsh` for the user's compiled context
 *    and contributes it through `ctx.systemPrompt.context(...)`.
 *  - CAPTURE: it listens to `session/event`, keeps the human's prompts
 *    (`user/message` with `source.kind === 'user'`) and the assistant's final
 *    reply of each turn, appends them to a transcript under the vault, and at
 *    every `turn/end` hands that file to `zhiwo hook capture --client dsh` —
 *    the same queue-and-worker path as every other capture. Tool calls,
 *    injected context and system messages are never written.
 *
 * Settings (no Config schema, so the plugin needs no dsh packages at runtime):
 * `$DSH_HOME/zhiwo.json` `{ home, bin, node }`, written by `zhiwo connect
 * dsh`; the environment (ZHIWO_HOME, ZHIWO_BIN, ZHIWO_NODE) overrides it.
 *
 * Written against the deepseek-harness docs (docs/subsystems/session.md,
 * system-prompt.md, core.md); event and service names are dsh's.
 */

export const name = 'zhiwo';
export const inject = ['systemPrompt'];

// ---------------------------------------------------------------- the bits of dsh this uses

interface ContentBlock { type?: string; text?: string }
interface SessionEvent { type: string; time?: number; data?: any }
interface Session { id: string; header?: { cwd?: string } }
interface Agent { id: string; session?: Session }
interface SystemPrompt {
  context(spec: { name: string; order?: number; text: (assemble: { agent?: Agent; session?: Session }) => string; interpolate?: boolean }): unknown;
}
export interface DshContext {
  on(event: string, listener: (...args: any[]) => unknown): unknown;
  systemPrompt?: SystemPrompt;
}

export interface Deps {
  /** Run `zhiwo <args>` with `stdin`; resolve with stdout. */
  run(args: string[], stdin: string): Promise<string>;
  /** Synchronous fallback when prompt context is assembled before `agent/created` completes. */
  runSync?(args: string[], stdin: string): string;
  /** The vault directory (transcripts are written under it). */
  home: string;
  now(): number;
}

function defaultDeps(): Deps {
  let file: { home?: string; bin?: string; node?: string } = {};
  try { file = JSON.parse(readFileSync(join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'zhiwo.json'), 'utf8')); } catch { /* none */ }
  const home = process.env.ZHIWO_HOME || file.home || join(homedir(), 'zhiwo');
  const bin = process.env.ZHIWO_BIN || file.bin || 'zhiwo';
  const node = process.env.ZHIWO_NODE || file.node;
  const cmdFor = (args: string[]): [string, string[]] => (
    node ? [node, [bin, ...args, '--home', home]] : [bin, [...args, '--home', home]]
  );
  return {
    home,
    now: () => Date.now(),
    run: (args, stdin) => new Promise((resolve) => {
      const [cmd, argv] = cmdFor(args);
      let out = '';
      try {
        const child = spawn(cmd, argv, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
        child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
        child.on('error', () => resolve(''));
        child.on('close', () => resolve(out));
        child.stdin.end(stdin);
      } catch { resolve(''); }
    }),
    runSync: (args, stdin) => {
      const [cmd, argv] = cmdFor(args);
      try {
        return execFileSync(cmd, argv, {
          input: stdin, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 2500, windowsHide: true,
        });
      } catch {
        return '';
      }
    },
  };
}

const textOf = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as ContentBlock[]).filter((b) => (b?.type ?? 'text') === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
};

/** The plugin, with its outside world injectable (tests). */
export function createPlugin(deps: Deps) {
  const contextBySession = new Map<string, string>();
  const agentsBySession = new Map<string, Set<string>>();
  const disposed = new Set<string>();
  const markDisposed = (id: string) => {
    disposed.add(id);
    if (disposed.size > 1000) disposed.delete(disposed.values().next().value!);
  };
  /** The assistant's latest reply in the turn being played, per session. */
  const pendingReply = new Map<string, { text: string; at: number }>();
  const dir = join(deps.home, '.zhiwo', 'transcripts', 'dsh');
  const fileOf = (sessionId: string) => join(dir, `${sessionId.replace(/[^A-Za-z0-9._-]/g, '-')}.jsonl`);
  const captureAllowed = (cwd?: string): boolean => {
    if (process.env.ZHIWO_CAPTURE_OFF === '1') return false;
    try {
      const cfg = JSON.parse(readFileSync(join(deps.home, '.zhiwo', 'config.json'), 'utf8')) as { capture?: Partial<CaptureConfig> };
      const c = cfg.capture ?? {};
      if (c.enabled === false) return false;
      const exclude = Array.isArray(c.excludeProjects) ? c.excludeProjects.map(String) : DEFAULT_CAPTURE.excludeProjects;
      const space = cwd ? spaceForCwd(cwd) : '';
      const slug = space.startsWith('projects/') ? space.slice('projects/'.length) : '';
      if (slug && exclude.includes(slug)) return false;
    } catch { /* default enabled */ }
    return true;
  };
  const append = (sessionId: string, role: 'user' | 'assistant', text: string, at: number, cwd?: string) => {
    // A plugin must never break the harness: any failure here is swallowed.
    try {
      if (!captureAllowed(cwd)) return;
      const cleaned = redact(text).text.trim();
      if (!cleaned) return;
      mkdirSync(dir, { recursive: true });
      appendFileSync(fileOf(sessionId), `${JSON.stringify({ role, text: cleaned, at: new Date(at).toISOString() })}\n`);
    } catch { /* ignore */ }
  };
  const capture = (session: Session, event: 'Stop' | 'SessionEnd') => {
    if (!captureAllowed(session.header?.cwd)) return;
    void deps.run(['hook', 'capture', '--client', 'dsh'], JSON.stringify({
      session_id: session.id, transcript_path: fileOf(session.id), cwd: session.header?.cwd, hook_event_name: event,
    }));
  };
  const parseContextOut = (out: string): string => {
    try {
      const parsed = JSON.parse(out) as { hookSpecificOutput?: { additionalContext?: string } };
      return parsed.hookSpecificOutput?.additionalContext ?? '';
    } catch {
      return '';
    }
  };
  const cacheAgentContext = (agent: Agent | undefined, text: string) => {
    const sid = agent?.session?.id;
    const aid = agent?.id;
    if (sid) contextBySession.set(sid, text);
    if (aid) {
      contextBySession.set(aid, text);
      if (sid) {
        const set = agentsBySession.get(sid) ?? new Set<string>();
        set.add(aid);
        agentsBySession.set(sid, set);
      }
    }
  };

  return function apply(ctx: DshContext): void {
    ctx.systemPrompt?.context({
      name: 'zhiwo:context',
      order: 900,
      interpolate: false,
      // Must be synchronous: the text is fetched when the agent starts and cached.
      // Only this session's own context: another session's may belong to another project.
      text: ({ agent, session }) => {
        for (const id of [session?.id, agent?.session?.id, agent?.id]) {
          if (id && contextBySession.has(id)) return contextBySession.get(id)!;
        }
        const sid = session?.id ?? agent?.session?.id;
        const ids = [session?.id, agent?.session?.id, agent?.id].filter((id): id is string => Boolean(id));
        if (deps.runSync && ids.length && !ids.some((id) => disposed.has(id))) {
          const cwd = session?.header?.cwd ?? agent?.session?.header?.cwd ?? process.cwd();
          const text = parseContextOut(deps.runSync(['hook', 'session-start', '--client', 'dsh'], JSON.stringify({ cwd })));
          if (sid) contextBySession.set(sid, text);
          if (agent?.id) cacheAgentContext(agent, text);
          return text;
        }
        return '';
      },
    });

    ctx.on('agent/created', async ({ agent }: { agent: Agent }) => {
      const sid = agent?.session?.id;
      if (sid) disposed.delete(sid);
      if (agent?.id) disposed.delete(agent.id);
      if (sid && contextBySession.has(sid)) {
        // Session context already loaded (e.g. via sync fallback or an earlier agent): reuse and track subagent.
        cacheAgentContext(agent, contextBySession.get(sid)!);
        return;
      }
      const cwd = agent?.session?.header?.cwd ?? process.cwd();
      const text = parseContextOut(await deps.run(['hook', 'session-start', '--client', 'dsh'], JSON.stringify({ cwd })));
      if (text) cacheAgentContext(agent, text);
    });

    ctx.on('session/event', (session: Session, event: SessionEvent) => {
      if (!session?.id || !event) return;
      const at = event.time ?? deps.now();
      const cwd = session.header?.cwd;
      if (event.type === 'user/message') {
        // Only what the human typed: injected context, goals and hook messages carry other source kinds.
        if (event.data?.source?.kind !== 'user') return;
        const text = textOf(event.data?.content).trim();
        if (text) append(session.id, 'user', text, at, cwd);
      } else if (event.type === 'assistant/message') {
        const text = textOf(event.data?.message?.content).trim();
        if (text) pendingReply.set(session.id, { text, at }); // one per step: the last one is the reply
      } else if (event.type === 'turn/end') {
        const reply = pendingReply.get(session.id);
        pendingReply.delete(session.id);
        if (reply) append(session.id, 'assistant', reply.text, reply.at, cwd);
        capture(session, 'Stop');
      }
    });

    ctx.on('session/disposed', (session: Session) => {
      if (!session?.id) return;
      contextBySession.delete(session.id);
      markDisposed(session.id);
      const agents = agentsBySession.get(session.id);
      if (agents) {
        for (const aid of agents) {
          contextBySession.delete(aid);
          markDisposed(aid);
        }
        agentsBySession.delete(session.id);
      }
      pendingReply.delete(session.id);
      capture(session, 'SessionEnd');
    });
  };
}

/** Cordis entry point. */
export function apply(ctx: DshContext): void {
  createPlugin(defaultDeps())(ctx);
}
