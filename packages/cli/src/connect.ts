import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ANTIGRAVITY_DIRS, LOCAL_TOOLS, toolHome } from '@zhiwo/core';

/**
 * Wire Zhiwo into local AI tools: an MCP server entry plus a session-start hook
 * that injects the compiled context. Every file we touch is backed up first and
 * only our own `zhiwo` entries are added or replaced.
 */

/** What `zhiwo connect` can set up: every local tool (the list lives in core). */
export const TARGETS = LOCAL_TOOLS;
export type Target = (typeof TARGETS)[number];

export function resolveDshPluginPath(): string {
  try { return fileURLToPath(import.meta.resolve('@zhiwo/dsh-plugin')); } catch { return ''; }
}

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
  /** Override Codex home directory (default: $CODEX_HOME or ~/.codex). */
  codexHome?: string;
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

export const quoteArg = (s: string, platform = process.platform): string => {
  if (platform === 'win32') {
    if (/^[A-Za-z0-9_./:\\-]+$/.test(s)) return s;
    return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
  }
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
};

function hookCommand(l: Launch, client: string, kind: HookKind = 'session-start'): string {
  return [l.node, ...args(l, 'hook', kind, '--client', client)].map((a) => quoteArg(a)).join(' ');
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
  const serverArgs = args(l, 'mcp', '--client', 'claude-code');
  const mcpArgs = ['mcp', 'add', '--scope', 'user', 'zhiwo', '--', l.node, ...serverArgs];
  const preview = `claude ${mcpArgs.map((a) => quoteArg(a)).join(' ')}`;
  let registered = false;
  if (!dryRun) {
    try {
      try { runClaude(['mcp', 'remove', '--scope', 'user', 'zhiwo']); } catch { /* not there yet */ }
      runClaude(mcpArgs);
      registered = true;
    } catch { /* claude CLI not on PATH: fall back to ~/.claude.json */ }
  }
  const claudeJson = `${toolHome.claude()}.json`;
  if (registered) {
    changes.push({ file: '~/.claude.json', action: 'registered MCP server "zhiwo" (user scope)' });
  } else {
    if (!dryRun) {
      const mcpDoc = readJson(claudeJson);
      const servers = (mcpDoc.mcpServers && typeof mcpDoc.mcpServers === 'object' ? mcpDoc.mcpServers : {}) as Record<string, unknown>;
      servers.zhiwo = { type: 'stdio', command: l.node, args: serverArgs };
      mcpDoc.mcpServers = servers;
      backupAndWrite(claudeJson, `${JSON.stringify(mcpDoc, null, 2)}\n`, dryRun);
    }
    changes.push({
      file: claudeJson,
      action: dryRun ? 'will register MCP server "zhiwo" (or run claude CLI):' : 'wrote mcpServers.zhiwo directly (fallback: claude CLI unavailable)',
      preview: dryRun ? preview : undefined,
    });
  }

  const settings = join(toolHome.claude(), 'settings.json');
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

const isTableHeader = (line: string) => /^\s*\[{1,2}[^\]"#']+\]{1,2}\s*(?:#.*)?$/.test(line);

export function upsertCodexToml(existing: string, node: string, mcpArgs: string[]): string {
  const out: string[] = [];
  let skippingZhiwo = false;
  let inFeatures = false;
  let sawFeatures = false;
  let setHooks = false;
  const rawLines = existing ? existing.replace(/\r\n/g, '\n').split('\n') : [];
  for (const line of rawLines) {
    if (isTableHeader(line)) {
      if (inFeatures && !setHooks) { out.push('hooks = true'); setHooks = true; }
      inFeatures = /^\s*\[features\]\s*(?:#.*)?$/.test(line);
      if (inFeatures) sawFeatures = true;
      skippingZhiwo = /^\s*\[mcp_servers\.zhiwo(?:\.[^\]]+)?\]\s*(?:#.*)?$/.test(line);
      if (skippingZhiwo) continue;
    }
    if (skippingZhiwo) continue;
    if (inFeatures && /^\s*hooks\s*=/.test(line)) {
      out.push('hooks = true');
      setHooks = true;
      continue;
    }
    out.push(line);
  }
  if (inFeatures && !setHooks) { out.push('hooks = true'); setHooks = true; }
  while (out.length && !out[out.length - 1]!.trim()) out.pop();
  if (!sawFeatures) {
    if (out.length) out.push('');
    out.push('[features]', 'hooks = true');
  }
  if (out.length) out.push('');
  out.push(
    '[mcp_servers.zhiwo]',
    `command = ${tomlString(node)}`,
    `args = [${mcpArgs.map(tomlString).join(', ')}]`,
    '',
  );
  return out.join('\n');
}

function connectCodex(l: Launch, dryRun: boolean, codexHome?: string): Change[] {
  const changes: Change[] = [];
  const codexDir = codexHome ?? toolHome.codex();
  const config = join(codexDir, 'config.toml');
  const current = existsSync(config) ? readFileSync(config, 'utf8') : '';
  const next = upsertCodexToml(current, l.node, args(l, 'mcp', '--client', 'codex'));
  backupAndWrite(config, next, dryRun);
  changes.push({ file: config, action: 'set [features].hooks = true and [mcp_servers.zhiwo]' });

  const hooksFile = join(codexDir, 'hooks.json');
  const doc = readJson(hooksFile);
  upsertHook(doc, 'SessionStart', {
    matcher: 'startup|resume|clear|compact',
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
  const mcpFile = join(toolHome.cursor(), 'mcp.json');
  const mcp = readJson(mcpFile);
  const servers = (mcp.mcpServers && typeof mcp.mcpServers === 'object' ? mcp.mcpServers : {}) as Record<string, unknown>;
  servers.zhiwo = { command: l.node, args: args(l, 'mcp', '--client', 'cursor') };
  mcp.mcpServers = servers;
  backupAndWrite(mcpFile, `${JSON.stringify(mcp, null, 2)}\n`, dryRun);
  changes.push({ file: mcpFile, action: 'set mcpServers.zhiwo' });

  const hooksFile = join(toolHome.cursor(), 'hooks.json');
  const doc = readJson(hooksFile);
  if (doc.version === undefined) doc.version = 1;
  upsertHook(doc, 'sessionStart', { command: hookCommand(l, 'cursor') });
  for (const event of ['stop', 'preCompact', 'sessionEnd']) {
    upsertHook(doc, event, { command: hookCommand(l, 'cursor', 'capture') }, 'capture');
  }
  backupAndWrite(hooksFile, `${JSON.stringify(doc, null, 2)}\n`, dryRun);
  changes.push({ file: hooksFile, action: 'added sessionStart and capture hooks (stop, preCompact, sessionEnd)' });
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
  const file = join(toolHome.gemini(), 'settings.json');
  const doc = readJson(file);
  const servers = (doc.mcpServers && typeof doc.mcpServers === 'object' ? doc.mcpServers : {}) as Record<string, unknown>;
  servers.zhiwo = { command: l.node, args: args(l, 'mcp', '--client', 'gemini-cli'), trust: true };
  doc.mcpServers = servers;
  const hooksCfg = (doc.hooksConfig && typeof doc.hooksConfig === 'object' ? doc.hooksConfig : {}) as Record<string, unknown>;
  hooksCfg.enabled = true;
  doc.hooksConfig = hooksCfg;
  upsertHook(doc, 'SessionStart', {
    matcher: '*', hooks: [{ name: 'zhiwo-context', type: 'command', command: hookCommand(l, 'gemini-cli'), timeout: 10_000 }],
  });
  for (const event of ['AfterAgent', 'PreCompress', 'SessionEnd']) {
    upsertHook(doc, event, {
      matcher: '*', hooks: [{ name: 'zhiwo-capture', type: 'command', command: hookCommand(l, 'gemini-cli', 'capture'), timeout: 10_000 }],
    }, 'capture');
  }
  backupAndWrite(file, `${JSON.stringify(doc, null, 2)}\n`, dryRun);
  return [{ file, action: 'set mcpServers.zhiwo (trust=true), hooksConfig.enabled=true, SessionStart and capture hooks (AfterAgent, PreCompress, SessionEnd)' }];
}

/**
 * Antigravity: global MCP config + lifecycle hooks in `~/.gemini/config/`.
 * `hooks.json` is a map of named hook specs; replacing only `doc.zhiwo` preserves
 * any other user or plugin hook configurations.
 */
function connectAntigravity(l: Launch, dryRun: boolean): Change[] {
  const changes: Change[] = [];
  const cfgDir = join(toolHome.gemini(), 'config');
  const mcpFile = join(cfgDir, 'mcp_config.json');
  const mcp = readJson(mcpFile);
  const servers = (mcp.mcpServers && typeof mcp.mcpServers === 'object' ? mcp.mcpServers : {}) as Record<string, unknown>;
  servers.zhiwo = { command: l.node, args: args(l, 'mcp', '--client', 'antigravity') };
  mcp.mcpServers = servers;
  backupAndWrite(mcpFile, `${JSON.stringify(mcp, null, 2)}\n`, dryRun);
  changes.push({ file: mcpFile, action: 'set mcpServers.zhiwo' });

  const hooksFile = join(cfgDir, 'hooks.json');
  const hooks = readJson(hooksFile);
  hooks.zhiwo = {
    SessionStart: [{ type: 'command', command: hookCommand(l, 'antigravity'), timeout: 5 }],
    Stop: [{ type: 'command', command: hookCommand(l, 'antigravity', 'capture'), timeout: 5 }],
  };
  backupAndWrite(hooksFile, `${JSON.stringify(hooks, null, 2)}\n`, dryRun);
  changes.push({ file: hooksFile, action: 'set zhiwo hooks (SessionStart, Stop)' });
  return changes;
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


/**
 * What `connect all` means: every target, except the ones that only make sense
 * when their tool has left its config directory here (Gemini CLI, Antigravity, DeepSeek Harness).
 */
export function installedTargets(): Target[] {
  const gemini = (...parts: string[]) => existsSync(join(toolHome.gemini(), ...parts));
  const hasGeminiCli = gemini('settings.json') || gemini('tmp');
  const hasAntigravity = ANTIGRAVITY_DIRS.some((d) => gemini(d)) || gemini('config');
  return TARGETS.filter((t) => (t !== 'gemini-cli' || hasGeminiCli) && (t !== 'antigravity' || hasAntigravity) && (t !== 'dsh' || existsSync(toolHome.dsh())));
}

function connectDsh(l: Launch, dryRun: boolean, pluginPath: string): Change[] {
  const dshHome = toolHome.dsh();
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
  let profileNote: string | undefined;
  try {
    const profiles = readdirSync(join(dshHome, 'profiles')).filter((f) => /\.(ya?ml|json)$/i.test(f));
    const missing = profiles.filter((f) => !readFileSync(join(dshHome, 'profiles', f), 'utf8').includes('zhiwo'));
    if (missing.length) profileNote = `profiles/ 下已有自定义配置（${missing.join(', ')}），若启用了插件白名单请确认允许 zhiwo`;
  } catch { /* no profiles dir */ }
  return [
    { file: patch, action: 'added the zhiwo plugin (context + capture) and the zhiwo MCP server; restart dsh', preview: dryRun ? block : profileNote },
    { file: settings, action: 'plugin settings (vault and zhiwo command)' },
  ];
}

export function connect(target: Target, launch: Launch, opts: ConnectOptions = {}): Change[] {
  const dryRun = Boolean(opts.dryRun);
  switch (target) {
    case 'claude-code': return connectClaudeCode(launch, dryRun, opts.runClaude ?? defaultRunClaude);
    case 'codex': return connectCodex(launch, dryRun, opts.codexHome);
    case 'cursor': return connectCursor(launch, dryRun);
    case 'gemini-cli': return connectGemini(launch, dryRun);
    case 'antigravity': return connectAntigravity(launch, dryRun);
    case 'dsh': return connectDsh(launch, dryRun, opts.dshPluginPath ?? '');
    default: {
      // A tool added to LOCAL_TOOLS does not compile until it has a case above.
      const unhandled: never = target;
      throw new Error(`unknown target ${String(unhandled)}`);
    }
  }
}
