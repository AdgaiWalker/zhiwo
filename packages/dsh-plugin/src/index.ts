import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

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
  return {
    home,
    now: () => Date.now(),
    run: (args, stdin) => new Promise((resolve) => {
      const [cmd, argv] = node ? [node, [bin, ...args, '--home', home]] : [bin, [...args, '--home', home]];
      let out = '';
      try {
        const child = spawn(cmd, argv, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
        child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
        child.on('error', () => resolve(''));
        child.on('close', () => resolve(out));
        child.stdin.end(stdin);
      } catch { resolve(''); }
    }),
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
  /** The assistant's latest reply in the turn being played, per session. */
  const pendingReply = new Map<string, { text: string; at: number }>();
  const dir = join(deps.home, '.zhiwo', 'transcripts', 'dsh');
  const fileOf = (sessionId: string) => join(dir, `${sessionId.replace(/[^A-Za-z0-9._-]/g, '-')}.jsonl`);
  const append = (sessionId: string, role: 'user' | 'assistant', text: string, at: number) => {
    // A plugin must never break the harness: any failure here is swallowed.
    try {
      mkdirSync(dir, { recursive: true });
      appendFileSync(fileOf(sessionId), `${JSON.stringify({ role, text, at: new Date(at).toISOString() })}\n`);
    } catch { /* ignore */ }
  };
  const capture = (session: Session, event: 'Stop' | 'SessionEnd') => {
    void deps.run(['hook', 'capture', '--client', 'dsh'], JSON.stringify({
      session_id: session.id, transcript_path: fileOf(session.id), cwd: session.header?.cwd, hook_event_name: event,
    }));
  };

  return function apply(ctx: DshContext): void {
    ctx.systemPrompt?.context({
      name: 'zhiwo:context',
      order: 900,
      interpolate: false,
      // Must be synchronous: the text is fetched when the agent starts and cached.
      // Only this session's own context: another session's may belong to another project.
      text: ({ agent, session }) => [session?.id, agent?.session?.id, agent?.id]
        .map((id) => (id ? contextBySession.get(id) : undefined)).find((t) => t !== undefined) ?? '',
    });

    ctx.on('agent/created', async ({ agent }: { agent: Agent }) => {
      const cwd = agent?.session?.header?.cwd ?? process.cwd();
      const out = await deps.run(['hook', 'session-start', '--client', 'dsh'], JSON.stringify({ cwd }));
      try {
        const parsed = JSON.parse(out) as { hookSpecificOutput?: { additionalContext?: string } };
        const text = parsed.hookSpecificOutput?.additionalContext ?? '';
        if (text) {
          // Under every id this agent may later be looked up by: its session's and its own.
          for (const id of [agent?.session?.id, agent?.id]) if (id) contextBySession.set(id, text);
        }
      } catch { /* no context: the session simply runs without it */ }
    });

    ctx.on('session/event', (session: Session, event: SessionEvent) => {
      if (!session?.id || !event) return;
      const at = event.time ?? deps.now();
      if (event.type === 'user/message') {
        // Only what the human typed: injected context, goals and hook messages carry other source kinds.
        if (event.data?.source?.kind !== 'user') return;
        const text = textOf(event.data?.content).trim();
        if (text) append(session.id, 'user', text, at);
      } else if (event.type === 'assistant/message') {
        const text = textOf(event.data?.message?.content).trim();
        if (text) pendingReply.set(session.id, { text, at }); // one per step: the last one is the reply
      } else if (event.type === 'turn/end') {
        const reply = pendingReply.get(session.id);
        pendingReply.delete(session.id);
        if (reply) append(session.id, 'assistant', reply.text, reply.at);
        capture(session, 'Stop');
      }
    });

    ctx.on('session/disposed', (session: Session) => {
      if (!session?.id) return;
      contextBySession.delete(session.id);
      capture(session, 'SessionEnd');
    });
  };
}

/** Cordis entry point. */
export function apply(ctx: DshContext): void {
  createPlugin(defaultDeps())(ctx);
}
