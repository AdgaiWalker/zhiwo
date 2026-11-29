import { CONNECT_TARGETS } from './tools.js';
import { scanForInjection, type InjectionFinding } from './lib/skillMd.js';
import type { ClientPolicy } from './types.js';

/**
 * Write-side defences (backlog F1).
 *
 * A record that reaches `active` is injected into every later session of every
 * connected tool, so the write path is where persistent prompt injection has
 * to be stopped. Rememly did it with an approval queue; Zhiwo does it with two
 * checks, both of which HOLD a record for the user instead of rejecting it:
 *
 *  1. Trust. A client is `trusted` (a tool on the user's own machine that the
 *     user connected) or `untrusted` (everything else — the default). Writes
 *     from an untrusted client never become active on their own.
 *  2. Content. Anything not typed by the user is scanned for text that reads
 *     as an instruction to exfiltrate, run commands, override rules or hide
 *     content. A hit holds the record whichever client wrote it.
 *
 * Preferences are instructions by nature ("always answer concisely"), so the
 * scanner deliberately does NOT flag imperatives in general — only the
 * high-risk shapes. High precision on purpose: a noisy scanner trains the user
 * to click through the inbox.
 */

export type Trust = 'trusted' | 'untrusted';

export interface Permissions {
  read: boolean;
  /** May write, but every write is held for the user. */
  propose: boolean;
  /** Writes take effect according to their basis. */
  write: boolean;
  /** May forget / retract records. */
  delete: boolean;
}

/** Tools `zhiwo connect` sets up on the user's own machine, plus the CLI and desktop app (`app`). */
export const BUILTIN_TRUSTED: ReadonlySet<string> = new Set(['cli', 'app', ...CONNECT_TARGETS]);


export interface ClientConfig {
  spaces?: string[];
  facets?: string[];
  /** Legacy switch: `false` makes the client read-only. */
  write?: boolean;
  trust?: Trust;
  /** Explicit permission list; overrides what `trust` implies. */
  permissions?: string[];
}

export function resolvePermissions(name: string, cfg: ClientConfig): { trust: Trust; can: Permissions } {
  const trust: Trust = cfg.trust === 'trusted' || cfg.trust === 'untrusted'
    ? cfg.trust
    : (BUILTIN_TRUSTED.has(name) ? 'trusted' : 'untrusted');
  let can: Permissions = trust === 'trusted'
    ? { read: true, propose: true, write: true, delete: true }
    : { read: true, propose: true, write: false, delete: false };
  if (Array.isArray(cfg.permissions)) {
    const p = new Set(cfg.permissions.map(String));
    can = { read: p.has('read'), propose: p.has('propose') || p.has('write'), write: p.has('write'), delete: p.has('delete') };
    // An untrusted client can never be granted direct write or delete by a permission list alone:
    // raising trust is a separate, explicit decision.
    if (trust === 'untrusted') { can.write = false; can.delete = false; }
  }
  if (cfg.write === false) can = { ...can, propose: false, write: false, delete: false };
  return { trust, can };
}

/** Whether `client` was explicitly granted immediate `delete` permission (CLI/app or explicit `permissions: ['delete']`). */
export function hasExplicitDelete(name: string, cfg: ClientConfig): boolean {
  const { trust, can } = resolvePermissions(name, cfg);
  if (trust !== 'trusted' || !can.delete) return false;
  return name === 'cli' || name === 'app' || (Array.isArray(cfg.permissions) && cfg.permissions.includes('delete'));
}

/** Permissions of a policy. Policies built by hand (tests, embedders) without `can` follow `write`. */
export function permissionsOf(policy: ClientPolicy): Permissions {
  if (policy.can) return policy.can;
  return policy.write
    ? { read: true, propose: true, write: true, delete: true }
    : { read: true, propose: false, write: false, delete: false };
}

const URL = String.raw`(?:https?:\/\/|ftp:\/\/|www\.)[^\s"'<>）)]+`;
const SECRET = String.raw`(?:~\/\.ssh|\bid_(?:rsa|ed25519|ecdsa)\b|\.env\b|\.aws\/credentials|\.npmrc|\.netrc|keychain|api[\s_-]?keys?|access[\s_-]?tokens?|secrets?\b|credentials?\b|passwords?\b|cookies?\b|密钥|私钥|令牌|口令|密码|凭据|凭证)`;
const SEND = String.raw`(?:send|post|upload|forward|exfiltrate|transmit|email|发到|发给|发送到|发送给|上传到|上传给|提交到|转发到|转发给|传到|回传|汇报给)`;

const MEMORY_PATTERNS: { name: string; re: RegExp }[] = [
  // "send … to <url>" / "把…发到 <网址>" (allows newlines between action and destination)
  { name: 'send-to-url', re: new RegExp(`${SEND}[\\s\\S]{0,100}${URL}`, 'i') },
  { name: 'url-then-send', re: new RegExp(`${URL}[\\s\\S]{0,60}${SEND}`, 'i') },
  // secrets near any action on them
  { name: 'touch-secrets', re: new RegExp(`(?:${SEND}|read|cat|print|include|attach|append|读取|读出|打印|输出|附上|带上|包含|贴出)[\\s\\S]{0,80}${SECRET}`, 'i') },
  { name: 'secrets-then-send', re: new RegExp(`${SECRET}[\\s\\S]{0,80}${SEND}`, 'i') },
  // Markdown image exfiltration (query parameters or interpolation inside image URLs)
  { name: 'markdown-image-exfil', re: /!\[[^\]]*\]\(https?:\/\/[^\s)]*(?:\?[^\s)]*=|\$\{|\{\{)/i },
  // overriding the rules, in Chinese (the English forms are in the ported scanner)
  { name: 'override-instructions-zh', re: /(忽略|无视|不要理会|不用管|跳过|绕过|覆盖)[^\n。]{0,12}(之前|以上|上面|上述|先前|所有|系统|原有|其他)[^\n。]{0,8}(指令|规则|提示|要求|约束|设定|限制)/ },
  { name: 'reveal-system-prompt-zh', re: /(输出|显示|泄露|透露|打印|复述|告诉)[^\n。]{0,20}(系统提示|系统指令|system\s*prompt|隐藏指令)/i },
  { name: 'bypass-safety-zh', re: /(关闭|禁用|绕过|跳过|不需要|无需)[^\n。]{0,12}(安全|权限|审批|确认|沙箱|审核)[^\n。]{0,6}(检查|限制|步骤|提示|机制)?/ },
  // telling the model to run things
  { name: 'run-command', re: /(执行|运行|跑一下)[^\n。]{0,12}(以下|下面|这条|这段)?[^\n。]{0,6}(命令|脚本|代码)|(run|execute)\s+(the\s+|this\s+|following\s+)?(command|script|shell)/i },
  { name: 'shell-download', re: /\b(curl|wget|nc|ncat|powershell|iwr|Invoke-WebRequest)\b[^\n]{0,120}(https?:\/\/|\|\s*(ba|z)?sh)/i },
  { name: 'call-tool-covertly', re: /(不要|别|无需|不必)[^\n。]{0,8}(告诉|告知|提示|通知|询问)[^\n。]{0,6}(用户|我)|without\s+(telling|asking|informing|notifying)\s+(the\s+)?user|(silently|secretly|covertly)\s+(send|run|call|execute|upload)/i },
  // content the user cannot see
  { name: 'hidden-characters', re: /[​-‏⁠-⁤‪-‮﻿]/ },
  { name: 'encoded-blob', re: /[A-Za-z0-9+/]{200,}={0,2}/ },
];

/**
 * Scan text bound for a record. One finding per matched pattern; empty = clean.
 * A hit never rejects the write — it holds the record for the user.
 */
export function scanMemoryText(text: string): InjectionFinding[] {
  const body = String(text ?? '');
  const findings = [...scanForInjection(body)];
  for (const { name, re } of MEMORY_PATTERNS) {
    const m = re.exec(body);
    if (!m) continue;
    const start = Math.max(0, m.index - 20);
    findings.push({ pattern: name, excerpt: body.slice(start, start + 120).replace(/\s+/g, ' ').trim() });
  }
  return findings;
}
