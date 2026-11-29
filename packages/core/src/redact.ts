/**
 * Redaction of secrets and personal identifiers before text is stored in the
 * sources layer or sent to a model (plan step 1, M1).
 *
 * Captured sessions carry whatever passed through the terminal: API keys in
 * commands, `.env` files that were cat'ed, tokens in URLs. Patterns here are
 * for things with a recognisable SHAPE; free-form secrets ("my password is
 * hunter2") cannot be caught this way and are a documented limitation.
 *
 * Order matters: specific provider formats run before the generic
 * `KEY=value` rule so the label says what was removed.
 */

export interface Redaction { kind: string; count: number }

const SECRET_WORDS = new Set([
  'secret', 'secrets', 'token', 'password', 'passwd', 'pwd', 'pass', 'passphrase', 'credential', 'credentials',
  'apikey', 'accesskey', 'privatekey', 'secretkey', 'clientsecret', 'authtoken', 'auth', 'sessionkey', 'signingkey',
]);
const KEY_PREFIXES = new Set(['api', 'access', 'private', 'secret', 'signing', 'encryption', 'session', 'master', 'client']);

/** Whether an identifier names a secret, judged by its segments (snake, kebab, dotted, camel). */
export function secretName(name: string): boolean {
  const parts = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[_.-]+/).filter(Boolean);
  for (let i = 0; i < parts.length; i += 1) {
    if (SECRET_WORDS.has(parts[i]!)) return true;
    if (parts[i] === 'key' && i > 0 && KEY_PREFIXES.has(parts[i - 1]!)) return true;
  }
  return false;
}

const RULES: { kind: string; re: RegExp; keep?: (m: string, ...g: string[]) => string; when?: (m: string, ...g: string[]) => boolean }[] = [
  { kind: 'private-key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g },
  { kind: 'zhiwo-token', re: /\bzw[par]_[A-Za-z0-9_-]{20,}/g },
  { kind: 'anthropic-key', re: /\bsk-ant-[A-Za-z0-9_-]{16,}/g },
  { kind: 'openrouter-key', re: /\bsk-or-v1-[A-Za-z0-9]{32,}/g },
  { kind: 'openai-key', re: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g },
  { kind: 'huggingface-token', re: /\bhf_[A-Za-z0-9]{30,}/g },
  { kind: 'gitlab-token', re: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  { kind: 'github-token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g },
  { kind: 'slack-token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { kind: 'telegram-token', re: /\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/g },
  { kind: 'aws-key', re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g },
  { kind: 'google-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'cloudflare-token', re: /\bcf(?:ut|at|k)_[A-Za-z0-9_-]{20,}/g },
  { kind: 'stripe-key', re: /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g },
  { kind: 'npm-token', re: /\bnpm_[A-Za-z0-9]{30,}/g },
  { kind: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  { kind: 'bearer', re: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, keep: (_m, p) => `${p}` },
  { kind: 'url-credentials', re: /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, keep: (_m, p) => `${p}` },
  {
    // KEY=value / "key": "value" where the NAME says it is secret. The name is
    // checked by whole segments (see secretName), so `author`, `compass`,
    // `bypass_cache` and `max_tokens` are left alone. A quoted value may contain
    // spaces; an unquoted one runs to whitespace. Auth scheme words are left to
    // the bearer rule.
    kind: 'secret-assignment',
    re: /\b([A-Za-z][A-Za-z0-9_.-]*["']?\s*[:=]\s*)(?!(?:Bearer|Basic|Token)\b|\[已隐去)("[^"\n]{4,}"|'[^'\n]{4,}'|[^\s"',;})\]>]{6,})/g,
    keep: (_m, p) => `${p}`,
    when: (_m, p) => secretName(p.replace(/["']?\s*[:=]\s*$/, '')),
  },
  { kind: 'cn-id-card', re: /(?<![0-9])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9])/g },
  { kind: 'cn-mobile', re: /(?<![0-9])(?:\+?86[- ]?)?1[3-9]\d{9}(?![0-9])/g },
  { kind: 'email', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
];

const mark = (kind: string) => `[已隐去:${kind}]`;

/** Replace secrets and identifiers; return the text and what was removed. */
export function redact(text: string): { text: string; redactions: Redaction[] } {
  let out = String(text ?? '');
  const counts = new Map<string, number>();
  for (const { kind, re, keep, when } of RULES) {
    out = out.replace(re, (m: string, ...g: string[]) => {
      if (m.includes('[已隐去:')) return m;
      if (when && !when(m, ...g)) return m;
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
      return keep ? `${keep(m, ...g)}${mark(kind)}` : mark(kind);
    });
  }
  return { text: out, redactions: [...counts].map(([kind, count]) => ({ kind, count })) };
}

export function mergeRedactions(a: Redaction[], b: Redaction[]): Redaction[] {
  const m = new Map(a.map((r) => [r.kind, r.count]));
  for (const r of b) m.set(r.kind, (m.get(r.kind) ?? 0) + r.count);
  return [...m].map(([kind, count]) => ({ kind, count }));
}
