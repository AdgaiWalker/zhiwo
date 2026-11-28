import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * Wire Zhiwo into local AI tools: an MCP server entry plus a session-start hook
 * that injects the compiled context. Every file we touch is backed up first and
 * only our own `zhiwo` entries are added or replaced.
 */

export const TARGETS = ['claude-code', 'codex', 'cursor', 'gemini-cli', 'dsh'] as const;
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
  /** Absolute path of the built @zhiwo/dsh-plugin entry. */
  dshPluginPath?: string;
  /** Runs the `claude` CLI; injectable so tests never shell out. Throws if unavailable. */
  runClaude?: (args: string[]) => void;
}

const defaultRunClaude = (args: string[]) => { execFileSync('claude', args, { stdio: 'ignore' }); };

/** Our hook commands always contain one of these, which is how we find and replace them. */
const HOOK_MARKS = { 'session-start': 'hook session-start --client', capture: 'hook capture --client' } as const;
type HookKind = keyof typeof HOOK_MARKS;

function args(l: Launch, ...rest: string[]): string[] {
  return [l.bin, ...rest, '--home', l.home];
}

const shellQuote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

function hookCommand(l: Launch, client: string, kind: HookKind = 'session-start'): string {
  return [l.node, ...args(l, 'hook', kind, '--client', client)].map(shellQuote).join(' ');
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

type HookGroup = { matcher?: string; hooks?: { type?: string; command?: string; name?: string; timeout?: number }[]; command?: string };

/** Add our hook to a `{ hooks: { [event]: group[] } }` document, replacing any earlier zhiwo entry. */
function upsertHook(doc: Record<string, unknown>, event: string, group: HookGroup, kind: HookKind = 'session-start'): void {
  const mark = HOOK_MARKS[kind];
  const hooks = (doc.hooks && typeof doc.hooks === 'object' ? doc.hooks : {}) as Record<string, HookGroup[]>;
  const ours = (g: HookGroup) => (g.command ?? '').includes(mark)
    || (g.hooks ?? []).some((h) => (h.command ?? '').includes(mark));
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
  // Capture: every finished turn (cheap: it only queues), before compaction, and at the end.
  for (const event of ['Stop', 'PreCompact', 'SessionEnd']) {
    upsertHook(doc, event, { hooks: [{ type: 'command', command: hookCommand(l, 'claude-code', 'capture') }] }, 'capture');
  }
  backupAndWrite(settings, `${JSON.stringify(doc, null, 2)}\n`, dryRun);
  changes.push({ file: settings, action: 'added SessionStart hook and capture hooks (Stop, PreCompact, SessionEnd)' });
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
  // Codex has no session-end event: a session is treated as over after 30 idle minutes.
  upsertHook(doc, 'Stop', { hooks: [{ type: 'command', command: hookCommand(l, 'codex', 'capture') }] }, 'capture');
  backupAndWrite(hooksFile, `${JSON.stringify(doc, null, 2)}\n`, dryRun);
  changes.push({ file: hooksFile, action: 'added SessionStart and Stop (capture) hooks — approve them once with /hooks in Codex' });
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

/**
 * Gemini CLI: an MCP server entry plus hooks in ~/.gemini/settings.json. The
 * hooks follow its documented shape (geminicli.com/docs/hooks): SessionStart
 * injects context through `hookSpecificOutput.additionalContext`; AfterAgent
 * (every turn), PreCompress and SessionEnd queue the session for capture —
 * their input carries `transcript_path`. SessionEnd does not wait for hooks,
 * which is fine: ours only writes a queue file.
 */
function connectGemini(l: Launch, dryRun: boolean): Change[] {
  const file = join(geminiHomeDir(), 'settings.json');
  const doc = readJson(file);
  const servers = (doc.mcpServers && typeof doc.mcpServers === 'object' ? doc.mcpServers : {}) as Record<string, unknown>;
  servers.zhiwo = { command: l.node, args: args(l, 'mcp', '--client', 'gemini-cli'), trust: false };
  doc.mcpServers = servers;
  upsertHook(doc, 'SessionStart', {
    matcher: '*', hooks: [{ name: 'zhiwo-context', type: 'command', command: hookCommand(l, 'gemini-cli'), timeout: 10_000 }],
  });
  for (const event of ['AfterAgent', 'PreCompress', 'SessionEnd']) {
    upsertHook(doc, event, {
      matcher: '*', hooks: [{ name: 'zhiwo-capture', type: 'command', command: hookCommand(l, 'gemini-cli', 'capture'), timeout: 10_000 }],
    }, 'capture');
  }
  backupAndWrite(file, `${JSON.stringify(doc, null, 2)}\n`, dryRun);
  return [{ file, action: 'set mcpServers.zhiwo, SessionStart hook and capture hooks (AfterAgent, PreCompress, SessionEnd); /hooks in Gemini CLI lists them' }];
}

/**
 * DeepSeek Harness: the native plugin (@zhiwo/dsh-plugin: context + capture)
 * and the MCP client row for the tools, in `$DSH_HOME/cordis.patch.yml` — the
 * user-level patch layer every profile loads. Our rows sit between marker
 * comments and are replaced as a block; nothing else in the file is touched.
 * The plugin's settings go to `$DSH_HOME/zhiwo.json`.
 */
const DSH_BEGIN = '# zhiwo:begin — written by `zhiwo connect dsh`; edit outside these markers';
const DSH_END = '# zhiwo:end';

const dshHomeDir = (): string => process.env.DSH_HOME || join(homedir(), '.dsh');
const geminiHomeDir = (): string => join(homedir(), '.gemini');

/**
 * What `connect all` means: every target, except the ones that only make sense
 * when their tool has a config directory here (Gemini CLI, DeepSeek Harness).
 */
export function installedTargets(): Target[] {
  return TARGETS.filter((t) => (t !== 'gemini-cli' || existsSync(geminiHomeDir())) && (t !== 'dsh' || existsSync(dshHomeDir())));
}

function connectDsh(l: Launch, dryRun: boolean, pluginPath: string): Change[] {
  const dshHome = dshHomeDir();
  const patch = join(dshHome, 'cordis.patch.yml');
  const existing = existsSync(patch) ? readFileSync(patch, 'utf8') : '';
  const without = existing.replace(new RegExp(`\\n?${DSH_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${DSH_END}\\n?`), '\n').trimEnd();
  if (without.trim() && !/^\s*-/m.test(without.replace(/^\s*#.*$/gm, '').trim().split('\n')[0] ?? '')) {
    throw new Error(`${patch} is not a list of patch operations; add the zhiwo rows by hand (nothing was changed).`);
  }
  const q = (s: string) => JSON.stringify(s);
  const block = [
    DSH_BEGIN,
    '- insert:',
    `    - id: zhiwo`,
    `      name: ${q(pluginPath)}`,
    `    - id: zhiwo-mcp`,
    `      name: "@deepseek-ai/dsh-mcp-client"`,
    '      config:',
    '        serverName: zhiwo',
    '        transport: stdio',
    `        command: ${q(l.node)}`,
    `        args: [${args(l, 'mcp', '--client', 'dsh').map(q).join(', ')}]`,
    DSH_END,
  ].join('\n');
  const text = `${without ? `${without}\n\n` : ''}${block}\n`;
  backupAndWrite(patch, text, dryRun);
  const settings = join(dshHome, 'zhiwo.json');
  backupAndWrite(settings, `${JSON.stringify({ home: l.home, bin: l.bin, node: l.node }, null, 2)}\n`, dryRun);
  return [
    { file: patch, action: 'added the zhiwo plugin (context + capture) and the zhiwo MCP server; restart dsh', preview: dryRun ? block : undefined },
    { file: settings, action: 'plugin settings (vault and zhiwo command)' },
  ];
}

export function connect(target: Target, launch: Launch, opts: ConnectOptions = {}): Change[] {
  const dryRun = Boolean(opts.dryRun);
  switch (target) {
    case 'claude-code': return connectClaudeCode(launch, dryRun, opts.runClaude ?? defaultRunClaude);
    case 'codex': return connectCodex(launch, dryRun);
    case 'cursor': return connectCursor(launch, dryRun);
    case 'gemini-cli': return connectGemini(launch, dryRun);
    case 'dsh': return connectDsh(launch, dryRun, opts.dshPluginPath ?? '');
    default: throw new Error(`unknown target ${String(target)}`);
  }
}
