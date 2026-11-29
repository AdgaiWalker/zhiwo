import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { ANTIGRAVITY_DIRS, CONNECT_TARGETS, toolHome, type ConnectTarget } from './tools.js';

/**
 * Detect local AI tools, inspect existing Zhiwo integrations, wire/toggle
 * individual channels (MCP / session-start injection / capture), and cleanly
 * disconnect. Files are backed up to `*.bak-zhiwo` before modification, and
 * only entries owned by Zhiwo are added, updated, or removed.
 */

export const TARGETS = CONNECT_TARGETS;
export type Target = ConnectTarget;

export interface Launch {
  /** Absolute node binary (or Electron executable when launched via ELECTRON_RUN_AS_NODE). */
  node: string;
  /** Absolute path to the zhiwo CLI entry. */
  bin: string;
  /** Vault path, passed explicitly so GUI-launched tools don't depend on env. */
  home: string;
}

export interface Change {
  file: string;
  action: string;
  preview?: string;
}

export interface ConnectChannels {
  mcp?: boolean;
  sessionStart?: boolean;
  capture?: boolean;
}

export interface ConnectOptions {
  dryRun?: boolean;
  /** Toggle individual integration channels (defaults to all supported channels enabled). */
  channels?: ConnectChannels;
  /** Absolute path of the built @zhiwo/dsh-plugin entry. */
  dshPluginPath?: string;
  /** Override user home directory (tests). */
  home?: string;
  /** Override OS platform (tests). */
  platform?: NodeJS.Platform;
  /** Override Codex home directory (default: $CODEX_HOME or ~/.codex). */
  codexHome?: string;
  /** Override DSH home directory (default: $DSH_HOME or ~/.dsh). */
  dshHome?: string;
  /** Runs the `claude` CLI; injectable so tests never shell out. Throws if unavailable. */
  runClaude?: (args: string[]) => void;
}

export interface DetectedTool {
  target: Target;
  label: string;
  installed: boolean;
  evidence: string[];
  supports: { mcp: boolean; sessionStart: boolean; capture: boolean };
}

export interface ConnectionStatus {
  target: Target;
  label: string;
  mcp: boolean;
  sessionStart: boolean;
  capture: boolean;
  pathValid: boolean;
  configuredNode?: string;
  configuredBin?: string;
  files: string[];
  state: 'connected' | 'partial' | 'outdated-path' | 'not-connected';
  supports: { mcp: boolean; sessionStart: boolean; capture: boolean };
}

const TOOL_META: Record<Target, { label: string; supports: { mcp: boolean; sessionStart: boolean; capture: boolean } }> = {
  'claude-code': { label: 'Claude Code', supports: { mcp: true, sessionStart: true, capture: true } },
  codex: { label: 'Codex', supports: { mcp: true, sessionStart: true, capture: true } },
  cursor: { label: 'Cursor', supports: { mcp: true, sessionStart: true, capture: true } },
  'gemini-cli': { label: 'Gemini CLI', supports: { mcp: true, sessionStart: true, capture: true } },
  antigravity: { label: 'Antigravity', supports: { mcp: true, sessionStart: true, capture: true } },
  dsh: { label: 'DeepSeek Harness (dsh)', supports: { mcp: true, sessionStart: true, capture: true } },
  'claude-desktop': { label: 'Claude 桌面版', supports: { mcp: true, sessionStart: false, capture: false } },
};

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

function hookCommand(l: Launch, client: string, kind: HookKind = 'session-start', platform = process.platform): string {
  return [l.node, ...args(l, 'hook', kind, '--client', client)].map((a) => quoteArg(a, platform)).join(' ');
}

function splitShellCommand(cmd: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i]!;
    if (quote) {
      if (quote === "'" && ch === "'" && cmd.slice(i, i + 4) === "'\\''") {
        cur += "'";
        i += 3;
      } else if (quote === ch) {
        quote = null;
      } else if (quote === '"' && ch === '\\' && i + 1 < cmd.length) {
        i += 1;
        cur += cmd[i]!;
      } else {
        cur += ch;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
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

function readJsonSafe(file: string): Record<string, unknown> | null {
  try { return existsSync(file) ? readJson(file) : null; } catch { return null; }
}

function backupAndWrite(file: string, text: string, dryRun: boolean): void {
  if (dryRun) return;
  mkdirSync(dirname(file), { recursive: true });
  if (existsSync(file)) copyFileSync(file, `${file}.bak-zhiwo`);
  writeFileSync(file, text, 'utf8');
}

type HookGroup = { matcher?: string; hooks?: { type?: string; command?: string; name?: string; timeout?: number }[]; command?: string };

const isOurs = (g: HookGroup, kind: HookKind): boolean => {
  const mark = HOOK_MARKS[kind];
  return (g.command ?? '').includes(mark) || (g.hooks ?? []).some((h) => (h.command ?? '').includes(mark));
};

/** Add our hook to a `{ hooks: { [event]: group[] } }` document, replacing any earlier zhiwo entry. */
function upsertHook(doc: Record<string, unknown>, event: string, group: HookGroup, kind: HookKind = 'session-start'): void {
  const hooks = (doc.hooks && typeof doc.hooks === 'object' ? doc.hooks : {}) as Record<string, HookGroup[]>;
  hooks[event] = [...(Array.isArray(hooks[event]) ? hooks[event] : []).filter((g) => !isOurs(g, kind)), group];
  doc.hooks = hooks;
}

/** Remove only Zhiwo hooks of `kind` from `doc.hooks[event]`. Returns true when anything was removed. */
function removeHook(doc: Record<string, unknown>, event: string, kind: HookKind): boolean {
  const hooks = doc.hooks && typeof doc.hooks === 'object' ? doc.hooks as Record<string, HookGroup[]> : null;
  if (!hooks || !Array.isArray(hooks[event])) return false;
  const before = hooks[event]!;
  const after = before.filter((g) => !isOurs(g, kind));
  if (after.length === before.length) return false;
  if (after.length) hooks[event] = after;
  else delete hooks[event];
  return true;
}

function findHookCommand(doc: Record<string, unknown> | null, events: string[], kind: HookKind): string | undefined {
  const hooks = doc?.hooks && typeof doc.hooks === 'object' ? doc.hooks as Record<string, HookGroup[]> : null;
  if (!hooks) return undefined;
  const mark = HOOK_MARKS[kind];
  for (const ev of events) {
    const arr = Array.isArray(hooks[ev]) ? hooks[ev]! : [];
    for (const g of arr) {
      if (typeof g.command === 'string' && g.command.includes(mark)) return g.command;
      for (const h of g.hooks ?? []) {
        if (typeof h.command === 'string' && h.command.includes(mark)) return h.command;
      }
    }
  }
  return undefined;
}

function setMcpJsonServer(
  file: string,
  enable: boolean,
  entry: Record<string, unknown>,
  dryRun: boolean,
): Change | null {
  if (!enable && !existsSync(file)) return null;
  const doc = readJson(file);
  const servers = (doc.mcpServers && typeof doc.mcpServers === 'object' ? { ...(doc.mcpServers as Record<string, unknown>) } : {}) as Record<string, unknown>;
  if (enable) {
    servers.zhiwo = entry;
    doc.mcpServers = servers;
    backupAndWrite(file, `${JSON.stringify(doc, null, 2)}\n`, dryRun);
    return { file, action: 'set mcpServers.zhiwo' };
  }
  if (!Object.hasOwn(servers, 'zhiwo')) return null;
  delete servers.zhiwo;
  doc.mcpServers = servers;
  backupAndWrite(file, `${JSON.stringify(doc, null, 2)}\n`, dryRun);
  return { file, action: 'removed mcpServers.zhiwo' };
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

function stripCodexZhiwoToml(existing: string): { text: string; changed: boolean } {
  const out: string[] = [];
  let skipping = false;
  let changed = false;
  for (const line of existing.replace(/\r\n/g, '\n').split('\n')) {
    if (isTableHeader(line)) {
      skipping = /^\s*\[mcp_servers\.zhiwo(?:\.[^\]]+)?\]\s*(?:#.*)?$/.test(line);
      if (skipping) { changed = true; continue; }
    }
    if (skipping) continue;
    out.push(line);
  }
  while (out.length && !out[out.length - 1]!.trim()) out.pop();
  return { text: out.length ? `${out.join('\n')}\n` : '', changed };
}

function parseCodexZhiwoToml(raw: string): { command?: string; bin?: string } | null {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  let inZhiwo = false;
  let command: string | undefined;
  let bin: string | undefined;
  for (const line of lines) {
    if (isTableHeader(line)) {
      inZhiwo = /^\s*\[mcp_servers\.zhiwo\]\s*(?:#.*)?$/.test(line);
      continue;
    }
    if (!inZhiwo) continue;
    const cmdM = /^\s*command\s*=\s*(".*")\s*$/.exec(line);
    if (cmdM) { try { command = JSON.parse(cmdM[1]!) as string; } catch { /* ignore */ } }
    const argsM = /^\s*args\s*=\s*(\[.*\])\s*$/.exec(line);
    if (argsM) { try { const a = JSON.parse(argsM[1]!) as string[]; bin = a[0]; } catch { /* ignore */ } }
  }
  return command || bin ? { command, bin } : null;
}

function channelsOf(opts: ConnectOptions, target: Target): { mcp: boolean; sessionStart: boolean; capture: boolean } {
  const sup = TOOL_META[target].supports;
  return {
    mcp: sup.mcp && (opts.channels?.mcp ?? true),
    sessionStart: sup.sessionStart && (opts.channels?.sessionStart ?? true),
    capture: sup.capture && (opts.channels?.capture ?? true),
  };
}

function connectClaudeCode(l: Launch, opts: ConnectOptions): Change[] {
  const ch = channelsOf(opts, 'claude-code');
  const dryRun = Boolean(opts.dryRun);
  const runClaude = opts.runClaude ?? defaultRunClaude;
  const platform = opts.platform ?? process.platform;
  const changes: Change[] = [];
  const serverArgs = args(l, 'mcp', '--client', 'claude-code');
  const mcpArgs = ['mcp', 'add', '--scope', 'user', 'zhiwo', '--', l.node, ...serverArgs];
  const preview = `claude ${mcpArgs.map((a) => quoteArg(a, platform)).join(' ')}`;
  const claudeJson = `${toolHome.claude(opts.home)}.json`;

  if (ch.mcp) {
    let registered = false;
    if (!dryRun) {
      try {
        try { runClaude(['mcp', 'remove', '--scope', 'user', 'zhiwo']); } catch { /* not there yet */ }
        runClaude(mcpArgs);
        registered = true;
      } catch { /* claude CLI not on PATH: fall back to ~/.claude.json */ }
    }
    if (registered) {
      changes.push({ file: claudeJson, action: 'registered MCP server "zhiwo" (user scope)' });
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
  } else {
    if (!dryRun) {
      try { runClaude(['mcp', 'remove', '--scope', 'user', 'zhiwo']); } catch { /* ignore */ }
    }
    const rm = setMcpJsonServer(claudeJson, false, {}, dryRun);
    if (rm) changes.push(rm);
  }

  const settings = join(toolHome.claude(opts.home), 'settings.json');
  const needsSettings = ch.sessionStart || ch.capture || existsSync(settings);
  if (needsSettings) {
    const doc = readJson(settings);
    let touched = false;
    if (ch.sessionStart) {
      upsertHook(doc, 'SessionStart', {
        matcher: 'startup|resume|clear|compact',
        hooks: [{ type: 'command', command: hookCommand(l, 'claude-code', 'session-start', platform) }],
      });
      touched = true;
    } else if (removeHook(doc, 'SessionStart', 'session-start')) {
      touched = true;
    }
    const captureEvents = ['Stop', 'PreCompact', 'SessionEnd'] as const;
    if (ch.capture) {
      for (const event of captureEvents) {
        upsertHook(doc, event, { hooks: [{ type: 'command', command: hookCommand(l, 'claude-code', 'capture', platform) }] }, 'capture');
      }
      touched = true;
    } else {
      for (const event of captureEvents) {
        if (removeHook(doc, event, 'capture')) touched = true;
      }
    }
    if (touched) {
      backupAndWrite(settings, `${JSON.stringify(doc, null, 2)}\n`, dryRun);
      const added = [ch.sessionStart ? 'SessionStart' : '', ch.capture ? 'capture (Stop, PreCompact, SessionEnd)' : ''].filter(Boolean);
      changes.push({
        file: settings,
        action: added.length ? `configured ${added.join(' and ')} hooks` : 'removed zhiwo hooks',
      });
    }
  }
  return changes;
}

function connectCodex(l: Launch, opts: ConnectOptions): Change[] {
  const ch = channelsOf(opts, 'codex');
  const dryRun = Boolean(opts.dryRun);
  const platform = opts.platform ?? process.platform;
  const changes: Change[] = [];
  const codexDir = opts.codexHome ?? toolHome.codex(opts.home);
  const config = join(codexDir, 'config.toml');
  const current = existsSync(config) ? readFileSync(config, 'utf8') : '';
  if (ch.mcp) {
    const next = upsertCodexToml(current, l.node, args(l, 'mcp', '--client', 'codex'));
    backupAndWrite(config, next, dryRun);
    changes.push({ file: config, action: 'set [features].hooks = true and [mcp_servers.zhiwo]' });
  } else if (existsSync(config)) {
    const stripped = stripCodexZhiwoToml(current);
    if (stripped.changed) {
      backupAndWrite(config, stripped.text, dryRun);
      changes.push({ file: config, action: 'removed [mcp_servers.zhiwo]' });
    }
  }

  const hooksFile = join(codexDir, 'hooks.json');
  if (ch.sessionStart || ch.capture || existsSync(hooksFile)) {
    const doc = readJson(hooksFile);
    let touched = false;
    if (ch.sessionStart) {
      upsertHook(doc, 'SessionStart', {
        matcher: 'startup|resume|clear|compact',
        hooks: [{ type: 'command', command: hookCommand(l, 'codex', 'session-start', platform) }],
      });
      touched = true;
    } else if (removeHook(doc, 'SessionStart', 'session-start')) {
      touched = true;
    }
    if (ch.capture) {
      // Codex has no session-end event: a session is treated as over after 30 idle minutes.
      upsertHook(doc, 'Stop', { hooks: [{ type: 'command', command: hookCommand(l, 'codex', 'capture', platform) }] }, 'capture');
      touched = true;
    } else if (removeHook(doc, 'Stop', 'capture')) {
      touched = true;
    }
    if (touched) {
      backupAndWrite(hooksFile, `${JSON.stringify(doc, null, 2)}\n`, dryRun);
      const parts = [ch.sessionStart ? 'SessionStart' : '', ch.capture ? 'Stop (capture)' : ''].filter(Boolean);
      changes.push({
        file: hooksFile,
        action: parts.length ? `added ${parts.join(' and ')} hooks — approve them once with /hooks in Codex` : 'removed zhiwo hooks',
      });
    }
  }
  return changes;
}

function connectCursor(l: Launch, opts: ConnectOptions): Change[] {
  const ch = channelsOf(opts, 'cursor');
  const dryRun = Boolean(opts.dryRun);
  const platform = opts.platform ?? process.platform;
  const changes: Change[] = [];
  const mcpFile = join(toolHome.cursor(opts.home), 'mcp.json');
  const mcpChange = setMcpJsonServer(mcpFile, ch.mcp, { command: l.node, args: args(l, 'mcp', '--client', 'cursor') }, dryRun);
  if (mcpChange) changes.push(mcpChange);

  const hooksFile = join(toolHome.cursor(opts.home), 'hooks.json');
  if (ch.sessionStart || ch.capture || existsSync(hooksFile)) {
    const doc = readJson(hooksFile);
    let touched = false;
    if ((ch.sessionStart || ch.capture) && doc.version === undefined) doc.version = 1;
    if (ch.sessionStart) {
      upsertHook(doc, 'sessionStart', { command: hookCommand(l, 'cursor', 'session-start', platform) });
      touched = true;
    } else if (removeHook(doc, 'sessionStart', 'session-start')) {
      touched = true;
    }
    const capEvents = ['stop', 'preCompact', 'sessionEnd'] as const;
    if (ch.capture) {
      for (const event of capEvents) upsertHook(doc, event, { command: hookCommand(l, 'cursor', 'capture', platform) }, 'capture');
      touched = true;
    } else {
      for (const event of capEvents) if (removeHook(doc, event, 'capture')) touched = true;
    }
    if (touched) {
      backupAndWrite(hooksFile, `${JSON.stringify(doc, null, 2)}\n`, dryRun);
      const parts = [ch.sessionStart ? 'sessionStart' : '', ch.capture ? 'capture (stop, preCompact, sessionEnd)' : ''].filter(Boolean);
      changes.push({ file: hooksFile, action: parts.length ? `added ${parts.join(' and ')} hooks` : 'removed zhiwo hooks' });
    }
  }
  return changes;
}

/**
 * Gemini CLI: an MCP server entry plus hooks in ~/.gemini/settings.json.
 */
function connectGemini(l: Launch, opts: ConnectOptions): Change[] {
  const ch = channelsOf(opts, 'gemini-cli');
  const dryRun = Boolean(opts.dryRun);
  const platform = opts.platform ?? process.platform;
  const file = join(toolHome.gemini(opts.home), 'settings.json');
  if (!ch.mcp && !ch.sessionStart && !ch.capture && !existsSync(file)) return [];
  const doc = readJson(file);
  let touched = false;

  const servers = (doc.mcpServers && typeof doc.mcpServers === 'object' ? { ...(doc.mcpServers as Record<string, unknown>) } : {}) as Record<string, unknown>;
  if (ch.mcp) {
    servers.zhiwo = { command: l.node, args: args(l, 'mcp', '--client', 'gemini-cli'), trust: true };
    doc.mcpServers = servers;
    touched = true;
  } else if (Object.hasOwn(servers, 'zhiwo')) {
    delete servers.zhiwo;
    doc.mcpServers = servers;
    touched = true;
  }

  if (ch.sessionStart || ch.capture) {
    const hooksCfg = (doc.hooksConfig && typeof doc.hooksConfig === 'object' ? doc.hooksConfig : {}) as Record<string, unknown>;
    hooksCfg.enabled = true;
    doc.hooksConfig = hooksCfg;
  }
  if (ch.sessionStart) {
    upsertHook(doc, 'SessionStart', {
      matcher: '*', hooks: [{ name: 'zhiwo-context', type: 'command', command: hookCommand(l, 'gemini-cli', 'session-start', platform), timeout: 10_000 }],
    });
    touched = true;
  } else if (removeHook(doc, 'SessionStart', 'session-start')) {
    touched = true;
  }
  const capEvents = ['AfterAgent', 'PreCompress', 'SessionEnd'] as const;
  if (ch.capture) {
    for (const event of capEvents) {
      upsertHook(doc, event, {
        matcher: '*', hooks: [{ name: 'zhiwo-capture', type: 'command', command: hookCommand(l, 'gemini-cli', 'capture', platform), timeout: 10_000 }],
      }, 'capture');
    }
    touched = true;
  } else {
    for (const event of capEvents) if (removeHook(doc, event, 'capture')) touched = true;
  }

  if (!touched) return [];
  backupAndWrite(file, `${JSON.stringify(doc, null, 2)}\n`, dryRun);
  const enabled = [ch.mcp ? 'mcpServers.zhiwo' : '', ch.sessionStart ? 'SessionStart' : '', ch.capture ? 'capture' : ''].filter(Boolean);
  return [{ file, action: enabled.length ? `configured ${enabled.join(', ')}` : 'removed zhiwo entries' }];
}

/**
 * Antigravity: global MCP config + lifecycle hooks in `~/.gemini/config/`.
 */
function connectAntigravity(l: Launch, opts: ConnectOptions): Change[] {
  const ch = channelsOf(opts, 'antigravity');
  const dryRun = Boolean(opts.dryRun);
  const platform = opts.platform ?? process.platform;
  const changes: Change[] = [];
  const cfgDir = join(toolHome.gemini(opts.home), 'config');
  const mcpFile = join(cfgDir, 'mcp_config.json');
  const mcpChange = setMcpJsonServer(mcpFile, ch.mcp, { command: l.node, args: args(l, 'mcp', '--client', 'antigravity') }, dryRun);
  if (mcpChange) changes.push(mcpChange);

  const hooksFile = join(cfgDir, 'hooks.json');
  if (ch.sessionStart || ch.capture || existsSync(hooksFile)) {
    const hooks = readJson(hooksFile);
    const prevZ = hooks.zhiwo && typeof hooks.zhiwo === 'object' ? { ...(hooks.zhiwo as Record<string, unknown>) } : {};
    let touched = false;
    if (ch.sessionStart || ch.capture) {
      const nextZ: Record<string, unknown> = { ...prevZ };
      if (ch.sessionStart) nextZ.SessionStart = [{ type: 'command', command: hookCommand(l, 'antigravity', 'session-start', platform), timeout: 5 }];
      else delete nextZ.SessionStart;
      if (ch.capture) nextZ.Stop = [{ type: 'command', command: hookCommand(l, 'antigravity', 'capture', platform), timeout: 5 }];
      else delete nextZ.Stop;
      hooks.zhiwo = nextZ;
      touched = true;
    } else if (Object.hasOwn(hooks, 'zhiwo')) {
      delete hooks.zhiwo;
      touched = true;
    }
    if (touched) {
      backupAndWrite(hooksFile, `${JSON.stringify(hooks, null, 2)}\n`, dryRun);
      const parts = [ch.sessionStart ? 'SessionStart' : '', ch.capture ? 'Stop' : ''].filter(Boolean);
      changes.push({ file: hooksFile, action: parts.length ? `set zhiwo hooks (${parts.join(', ')})` : 'removed zhiwo hooks' });
    }
  }
  return changes;
}

function connectClaudeDesktop(l: Launch, opts: ConnectOptions): Change[] {
  const ch = channelsOf(opts, 'claude-desktop');
  const dryRun = Boolean(opts.dryRun);
  const file = join(toolHome.claudeDesktop(opts.home, opts.platform), 'claude_desktop_config.json');
  const c = setMcpJsonServer(file, ch.mcp, { command: l.node, args: args(l, 'mcp', '--client', 'claude-desktop') }, dryRun);
  return c ? [c] : [];
}

/**
 * DeepSeek Harness: native plugin (@zhiwo/dsh-plugin) + MCP client row in `$DSH_HOME/cordis.patch.yml`.
 */
const DSH_BEGIN = '# zhiwo:begin — written by `zhiwo connect dsh`; edit outside these markers';
const DSH_END = '# zhiwo:end';

function connectDsh(l: Launch, opts: ConnectOptions): Change[] {
  const ch = channelsOf(opts, 'dsh');
  const dryRun = Boolean(opts.dryRun);
  const dshHome = opts.dshHome ?? toolHome.dsh(opts.home);
  const patch = join(dshHome, 'cordis.patch.yml');
  const existing = existsSync(patch) ? readFileSync(patch, 'utf8') : '';
  const hasBlock = existing.includes(DSH_BEGIN);
  const enablePlugin = ch.sessionStart || ch.capture;
  if (!ch.mcp && !enablePlugin && !hasBlock) return [];

  const without = existing.replace(new RegExp(`\\n?${DSH_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${DSH_END}\\n?`), '\n').trimEnd();
  if (without.trim() && !/^\s*-/m.test(without.replace(/^\s*#.*$/gm, '').trim().split('\n')[0] ?? '')) {
    throw new Error(`${patch} is not a list of patch operations; add the zhiwo rows by hand (nothing was changed).`);
  }
  const q = (s: string) => JSON.stringify(s);
  const rows: string[] = [];
  if (enablePlugin) {
    rows.push('    - id: zhiwo', `      name: ${q(opts.dshPluginPath ?? '')}`);
  }
  if (ch.mcp) {
    rows.push(
      '    - id: zhiwo-mcp',
      '      name: "@deepseek-ai/dsh-mcp-client"',
      '      config:',
      '        serverName: zhiwo',
      '        transport: stdio',
      `        command: ${q(l.node)}`,
      `        args: [${args(l, 'mcp', '--client', 'dsh').map(q).join(', ')}]`,
    );
  }
  const text = rows.length
    ? `${without ? `${without}\n\n` : ''}${[DSH_BEGIN, '- insert:', ...rows, DSH_END].join('\n')}\n`
    : (without.trim() ? `${without}\n` : '');
  backupAndWrite(patch, text, dryRun);

  if (!rows.length) {
    return [{ file: patch, action: 'removed zhiwo plugin and MCP rows from cordis.patch.yml' }];
  }

  const settings = join(dshHome, 'zhiwo.json');
  backupAndWrite(settings, `${JSON.stringify({ home: l.home, bin: l.bin, node: l.node }, null, 2)}\n`, dryRun);
  let profileNote: string | undefined;
  try {
    const profiles = readdirSync(join(dshHome, 'profiles')).filter((f) => /\.(ya?ml|json)$/i.test(f));
    const missing = profiles.filter((f) => !readFileSync(join(dshHome, 'profiles', f), 'utf8').includes('zhiwo'));
    if (missing.length) profileNote = `profiles/ 下已有自定义配置（${missing.join(', ')}），若启用了插件白名单请确认允许 zhiwo`;
  } catch { /* no profiles dir */ }
  const blockPreview = [DSH_BEGIN, '- insert:', ...rows, DSH_END].join('\n');
  return [
    { file: patch, action: 'added the zhiwo plugin (context + capture) and the zhiwo MCP server; restart dsh', preview: dryRun ? blockPreview : profileNote },
    { file: settings, action: 'plugin settings (vault and zhiwo command)' },
  ];
}

/** Check which local tools appear to be installed on this machine. */
export function detectTools(opts: { home?: string; appDirs?: string[]; pathDirs?: string[]; platform?: NodeJS.Platform; codexHome?: string; dshHome?: string } = {}): DetectedTool[] {
  const home = opts.home ?? homedir();
  const platform = opts.platform ?? process.platform;
  const appDirs = opts.appDirs ?? (platform === 'darwin' ? ['/Applications', join(home, 'Applications')] : []);
  const pathDirs = opts.pathDirs ?? [
    ...(process.env.PATH ? process.env.PATH.split(delimiter).filter(Boolean) : []),
    '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', join(home, '.local', 'bin'), join(home, '.npm-global', 'bin'),
  ];
  const hasApp = (name: string) => appDirs.map((d) => join(d, name)).find((p) => existsSync(p));
  const hasBin = (names: string[]) => {
    for (const dir of pathDirs) {
      for (const n of names) {
        const p = join(dir, platform === 'win32' ? `${n}.exe` : n);
        if (existsSync(p)) return p;
      }
    }
    return undefined;
  };
  const gemini = (...parts: string[]) => join(toolHome.gemini(home), ...parts);

  return CONNECT_TARGETS.map((target) => {
    const evidence: string[] = [];
    const addIf = (p?: string) => { if (p && existsSync(p)) evidence.push(p); };
    if (target === 'claude-code') {
      addIf(toolHome.claude(home));
      addIf(`${toolHome.claude(home)}.json`);
      addIf(hasBin(['claude']));
    } else if (target === 'codex') {
      addIf(opts.codexHome ?? toolHome.codex(opts.home));
      addIf(hasApp('Codex.app'));
      addIf(hasBin(['codex']));
    } else if (target === 'cursor') {
      addIf(toolHome.cursor(home));
      addIf(hasApp('Cursor.app'));
      addIf(hasBin(['cursor']));
    } else if (target === 'gemini-cli') {
      addIf(gemini('settings.json'));
      addIf(gemini('tmp'));
      addIf(hasBin(['gemini']));
    } else if (target === 'antigravity') {
      for (const d of ANTIGRAVITY_DIRS) addIf(gemini(d));
      addIf(gemini('config'));
      addIf(hasApp('Antigravity.app'));
      addIf(hasBin(['agy', 'antigravity']));
    } else if (target === 'dsh') {
      addIf(opts.dshHome ?? toolHome.dsh(opts.home));
      addIf(hasBin(['dsh']));
    } else if (target === 'claude-desktop') {
      addIf(toolHome.claudeDesktop(home, platform));
      addIf(hasApp('Claude.app'));
    }
    const meta = TOOL_META[target];
    return { target, label: meta.label, installed: evidence.length > 0, evidence: [...new Set(evidence)], supports: meta.supports };
  });
}

/**
 * What `connect all` means: original 6 local coding tools with transcripts,
 * keeping existing CLI contract while skipping optional tools whose config directory is absent.
 */
export function installedTargets(): ConnectTarget[] {
  const gemini = (...parts: string[]) => existsSync(join(toolHome.gemini(), ...parts));
  const hasGeminiCli = gemini('settings.json') || gemini('tmp');
  const hasAntigravity = ANTIGRAVITY_DIRS.some((d) => gemini(d)) || gemini('config');
  return CONNECT_TARGETS.filter((t) => {
    if (t === 'gemini-cli') return hasGeminiCli;
    if (t === 'antigravity') return hasAntigravity;
    if (t === 'dsh') return existsSync(toolHome.dsh());
    if (t === 'claude-desktop') return existsSync(toolHome.claudeDesktop());
    return true;
  });
}

/** Inspect Zhiwo's live configuration state for a single local tool. */
export function inspectConnection(
  target: Target,
  expectedLaunch?: Launch,
  opts: { home?: string; platform?: NodeJS.Platform; codexHome?: string; dshHome?: string } = {},
): ConnectionStatus {
  const meta = TOOL_META[target];
  const home = opts.home;
  const files: string[] = [];
  const pairs: { node?: string; bin?: string }[] = [];
  let mcp = false;
  let sessionStart = false;
  let capture = false;

  const checkMcpJson = (file: string): void => {
    const doc = readJsonSafe(file);
    const z = doc?.mcpServers && typeof doc.mcpServers === 'object' ? (doc.mcpServers as Record<string, any>).zhiwo : undefined;
    if (!z || typeof z !== 'object') return;
    mcp = true;
    files.push(file);
    pairs.push({ node: typeof z.command === 'string' ? z.command : undefined, bin: Array.isArray(z.args) ? String(z.args[0] ?? '') : undefined });
  };
  const checkHookDoc = (doc: Record<string, unknown> | null, startEvents: string[], capEvents: string[], file: string): void => {
    const sCmd = findHookCommand(doc, startEvents, 'session-start');
    if (sCmd) {
      sessionStart = true;
      if (!files.includes(file)) files.push(file);
      const t = splitShellCommand(sCmd);
      pairs.push({ node: t[0], bin: t[1] });
    }
    const cCmd = findHookCommand(doc, capEvents, 'capture');
    if (cCmd) {
      capture = true;
      if (!files.includes(file)) files.push(file);
      const t = splitShellCommand(cCmd);
      pairs.push({ node: t[0], bin: t[1] });
    }
  };

  if (target === 'claude-code') {
    checkMcpJson(`${toolHome.claude(home)}.json`);
    const sf = join(toolHome.claude(home), 'settings.json');
    checkHookDoc(readJsonSafe(sf), ['SessionStart'], ['Stop', 'PreCompact', 'SessionEnd'], sf);
  } else if (target === 'codex') {
    const dir = opts.codexHome ?? toolHome.codex(home);
    const cf = join(dir, 'config.toml');
    if (existsSync(cf)) {
      const parsed = parseCodexZhiwoToml(readFileSync(cf, 'utf8'));
      if (parsed) {
        mcp = true;
        files.push(cf);
        pairs.push({ node: parsed.command, bin: parsed.bin });
      }
    }
    const hf = join(dir, 'hooks.json');
    checkHookDoc(readJsonSafe(hf), ['SessionStart'], ['Stop'], hf);
  } else if (target === 'cursor') {
    checkMcpJson(join(toolHome.cursor(home), 'mcp.json'));
    const hf = join(toolHome.cursor(home), 'hooks.json');
    checkHookDoc(readJsonSafe(hf), ['sessionStart'], ['stop', 'preCompact', 'sessionEnd'], hf);
  } else if (target === 'gemini-cli') {
    const sf = join(toolHome.gemini(home), 'settings.json');
    checkMcpJson(sf);
    checkHookDoc(readJsonSafe(sf), ['SessionStart'], ['AfterAgent', 'PreCompress', 'SessionEnd'], sf);
  } else if (target === 'antigravity') {
    const cfgDir = join(toolHome.gemini(home), 'config');
    checkMcpJson(join(cfgDir, 'mcp_config.json'));
    const hf = join(cfgDir, 'hooks.json');
    const doc = readJsonSafe(hf);
    const z = doc?.zhiwo && typeof doc.zhiwo === 'object' ? doc.zhiwo as Record<string, HookGroup[]> : null;
    if (z) {
      if (Array.isArray(z.SessionStart) && z.SessionStart[0]?.command) {
        sessionStart = true;
        files.push(hf);
        const t = splitShellCommand(z.SessionStart[0].command);
        pairs.push({ node: t[0], bin: t[1] });
      }
      if (Array.isArray(z.Stop) && z.Stop[0]?.command) {
        capture = true;
        if (!files.includes(hf)) files.push(hf);
        const t = splitShellCommand(z.Stop[0].command);
        pairs.push({ node: t[0], bin: t[1] });
      }
    }
  } else if (target === 'dsh') {
    const dshHome = opts.dshHome ?? toolHome.dsh(home);
    const patch = join(dshHome, 'cordis.patch.yml');
    const sf = join(dshHome, 'zhiwo.json');
    const block = existsSync(patch) ? new RegExp(`${DSH_BEGIN}[\\s\\S]*?${DSH_END}`).exec(readFileSync(patch, 'utf8'))?.[0] ?? '' : '';
    const settings = readJsonSafe(sf) as { bin?: string; node?: string } | null;
    if (block) {
      files.push(patch);
      if (block.includes('id: zhiwo-mcp')) mcp = true;
      if (block.includes('id: zhiwo\n') || block.includes('id: zhiwo\r\n')) {
        sessionStart = true;
        capture = true;
      }
      pairs.push({ node: settings?.node, bin: settings?.bin });
    }
  } else if (target === 'claude-desktop') {
    checkMcpJson(join(toolHome.claudeDesktop(home, opts.platform), 'claude_desktop_config.json'));
  }

  const primary = pairs.find((p) => p.bin || p.node);
  const pathValid = pairs.length === 0 || pairs.every((p) => {
    if (!p.bin) return false;
    if (expectedLaunch) return p.bin === expectedLaunch.bin && (!p.node || p.node === expectedLaunch.node);
    return existsSync(p.bin);
  });
  const anyOn = mcp || sessionStart || capture;
  const allOn = (!meta.supports.mcp || mcp)
    && (!meta.supports.sessionStart || sessionStart)
    && (!meta.supports.capture || capture);
  const state: ConnectionStatus['state'] = !anyOn
    ? 'not-connected'
    : !pathValid
      ? 'outdated-path'
      : allOn
        ? 'connected'
        : 'partial';

  return {
    target,
    label: meta.label,
    mcp,
    sessionStart,
    capture,
    pathValid,
    configuredNode: primary?.node,
    configuredBin: primary?.bin,
    files,
    state,
    supports: meta.supports,
  };
}

/** Wire or toggle Zhiwo integration for a local AI tool. */
export function connect(target: Target, launch: Launch, opts: ConnectOptions = {}): Change[] {
  switch (target) {
    case 'claude-code': return connectClaudeCode(launch, opts);
    case 'codex': return connectCodex(launch, opts);
    case 'cursor': return connectCursor(launch, opts);
    case 'gemini-cli': return connectGemini(launch, opts);
    case 'antigravity': return connectAntigravity(launch, opts);
    case 'dsh': return connectDsh(launch, opts);
    case 'claude-desktop': return connectClaudeDesktop(launch, opts);
    default: {
      // A tool added to CONNECT_TARGETS does not compile until it has a case above.
      const unhandled: never = target;
      throw new Error(`unknown target ${String(unhandled)}`);
    }
  }
}

/** Cleanly remove all Zhiwo MCP/hook/plugin entries from `target` without touching unrelated user config. */
export function disconnect(target: Target, opts: Omit<ConnectOptions, 'channels'> = {}): Change[] {
  const dummyLaunch: Launch = { node: 'node', bin: 'zhiwo', home: opts.home ?? homedir() };
  return connect(target, dummyLaunch, { ...opts, channels: { mcp: false, sessionStart: false, capture: false } });
}
