import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * Wire Zhiwo into local AI tools: an MCP server entry plus a session-start hook
 * that injects the compiled context. Every file we touch is backed up first and
 * only our own `zhiwo` entries are added or replaced.
 */

export const TARGETS = ['claude-code', 'codex', 'cursor'] as const;
export type Target = (typeof TARGETS)[number];

export interface Launch {
  /** Absolute node binary. */
  node: string;
  /** Absolute path to the zhiwo CLI entry. */
  bin: string;
  /** Vault path, passed explicitly so GUI-launched tools don't depend on env. */
  home: string;
}

export interface Change { file: string; action: string; preview?: string }

export interface ConnectOptions {
  dryRun?: boolean;
  /** Runs the `claude` CLI; injectable so tests never shell out. Throws if unavailable. */
  runClaude?: (args: string[]) => void;
}

const defaultRunClaude = (args: string[]) => { execFileSync('claude', args, { stdio: 'ignore' }); };

/** Our hook commands always contain this, which is how we find and replace them. */
const HOOK_MARK = 'hook session-start --client';

function args(l: Launch, ...rest: string[]): string[] {
  return [l.bin, ...rest, '--home', l.home];
}

const shellQuote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

function hookCommand(l: Launch, client: string): string {
  return [l.node, ...args(l, 'hook', 'session-start', '--client', client)].map(shellQuote).join(' ');
}

function readJson(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  const raw = readFileSync(file, 'utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${file} is not valid JSON; fix it by hand first (nothing was changed).`);
  }
}

function backupAndWrite(file: string, text: string, dryRun: boolean): void {
  if (dryRun) return;
  mkdirSync(dirname(file), { recursive: true });
  if (existsSync(file)) copyFileSync(file, `${file}.bak-zhiwo`);
  writeFileSync(file, text, 'utf8');
}

type HookGroup = { matcher?: string; hooks?: { type?: string; command?: string }[]; command?: string };

/** Add our hook to a `{ hooks: { [event]: group[] } }` document, replacing any earlier zhiwo entry. */
function upsertHook(doc: Record<string, unknown>, event: string, group: HookGroup): void {
  const hooks = (doc.hooks && typeof doc.hooks === 'object' ? doc.hooks : {}) as Record<string, HookGroup[]>;
  const ours = (g: HookGroup) => (g.command ?? '').includes(HOOK_MARK)
    || (g.hooks ?? []).some((h) => (h.command ?? '').includes(HOOK_MARK));
  hooks[event] = [...(Array.isArray(hooks[event]) ? hooks[event] : []).filter((g) => !ours(g)), group];
  doc.hooks = hooks;
}

function connectClaudeCode(l: Launch, dryRun: boolean, runClaude: (args: string[]) => void): Change[] {
  const changes: Change[] = [];
  const mcpArgs = ['mcp', 'add', '--scope', 'user', 'zhiwo', '--', l.node, ...args(l, 'mcp', '--client', 'claude-code')];
  const preview = `claude ${mcpArgs.map(shellQuote).join(' ')}`;
  let registered = false;
  if (!dryRun) {
    try {
      try { runClaude(['mcp', 'remove', '--scope', 'user', 'zhiwo']); } catch { /* not there yet */ }
      runClaude(mcpArgs);
      registered = true;
    } catch { /* claude CLI not on PATH */ }
  }
  changes.push({
    file: '~/.claude.json',
    action: registered ? 'registered MCP server "zhiwo" (user scope)' : 'run this to register the MCP server:',
    preview: registered ? undefined : preview,
  });

  const settings = join(homedir(), '.claude', 'settings.json');
  const doc = readJson(settings);
  upsertHook(doc, 'SessionStart', {
    matcher: 'startup|resume|clear|compact',
    hooks: [{ type: 'command', command: hookCommand(l, 'claude-code') }],
  });
  backupAndWrite(settings, `${JSON.stringify(doc, null, 2)}\n`, dryRun);
  changes.push({ file: settings, action: 'added SessionStart hook' });
  return changes;
}

function tomlString(s: string): string { return JSON.stringify(s); }

function connectCodex(l: Launch, dryRun: boolean): Change[] {
  const changes: Change[] = [];
  const config = join(homedir(), '.codex', 'config.toml');
  const block = [
    '[mcp_servers.zhiwo]',
    `command = ${tomlString(l.node)}`,
    `args = [${args(l, 'mcp', '--client', 'codex').map(tomlString).join(', ')}]`,
    '',
  ].join('\n');
  const current = existsSync(config) ? readFileSync(config, 'utf8') : '';
  // Replace an existing [mcp_servers.zhiwo] table (up to the next table header) or append.
  const re = /^\[mcp_servers\.zhiwo\][^\n]*\n(?:(?!\[)[^\n]*\n?)*/m;
  const next = re.test(current)
    ? current.replace(re, block)
    : `${current}${current && !current.endsWith('\n') ? '\n' : ''}${current ? '\n' : ''}${block}`;
  backupAndWrite(config, next, dryRun);
  changes.push({ file: config, action: 'set [mcp_servers.zhiwo]' });

  const hooksFile = join(homedir(), '.codex', 'hooks.json');
  const doc = readJson(hooksFile);
  upsertHook(doc, 'SessionStart', {
    matcher: 'startup|resume',
    hooks: [{ type: 'command', command: hookCommand(l, 'codex') }],
  });
  backupAndWrite(hooksFile, `${JSON.stringify(doc, null, 2)}\n`, dryRun);
  changes.push({ file: hooksFile, action: 'added SessionStart hook (approve it once with /hooks in Codex)' });
  return changes;
}

function connectCursor(l: Launch, dryRun: boolean): Change[] {
  const changes: Change[] = [];
  const mcpFile = join(homedir(), '.cursor', 'mcp.json');
  const mcp = readJson(mcpFile);
  const servers = (mcp.mcpServers && typeof mcp.mcpServers === 'object' ? mcp.mcpServers : {}) as Record<string, unknown>;
  servers.zhiwo = { command: l.node, args: args(l, 'mcp', '--client', 'cursor') };
  mcp.mcpServers = servers;
  backupAndWrite(mcpFile, `${JSON.stringify(mcp, null, 2)}\n`, dryRun);
  changes.push({ file: mcpFile, action: 'set mcpServers.zhiwo' });

  const hooksFile = join(homedir(), '.cursor', 'hooks.json');
  const doc = readJson(hooksFile);
  if (doc.version === undefined) doc.version = 1;
  upsertHook(doc, 'sessionStart', { command: hookCommand(l, 'cursor') });
  backupAndWrite(hooksFile, `${JSON.stringify(doc, null, 2)}\n`, dryRun);
  changes.push({ file: hooksFile, action: 'added sessionStart hook (Cursor may not always pass it to the model; MCP instructions are the fallback)' });
  return changes;
}

export function connect(target: Target, launch: Launch, opts: ConnectOptions = {}): Change[] {
  const dryRun = Boolean(opts.dryRun);
  switch (target) {
    case 'claude-code': return connectClaudeCode(launch, dryRun, opts.runClaude ?? defaultRunClaude);
    case 'codex': return connectCodex(launch, dryRun);
    case 'cursor': return connectCursor(launch, dryRun);
    default: throw new Error(`unknown target ${String(target)}`);
  }
}
