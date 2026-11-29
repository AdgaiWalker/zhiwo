import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Credentials for the HTTP server (`zhiwo serve`), in `.zhiwo/auth.sqlite`.
 *
 *  - Personal tokens (`zwp_…`), made on the command line for one client
 *    (`zhiwo token create dsh`). They do not expire; revoke them instead.
 *  - OAuth access (`zwa_…`, one hour) and refresh tokens (`zwr_…`, 30 days,
 *    rotated on every use) for web clients that connect through the
 *    authorization flow (claude.ai, ChatGPT, Grok).
 *
 * Only SHA-256 hashes are stored. Every token carries a client LABEL: that
 * label is the client name the vault's policy and trust rules apply to, so a
 * token never grants more than `clients.<label>` in config allows.
 */

export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_S = 30 * 24 * 3600;
const CODE_TTL_S = 300;

export const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');
const newToken = (prefix: string) => `${prefix}${randomBytes(24).toString('base64url')}`;

export interface TokenInfo {
  id: string;
  kind: 'personal' | 'access' | 'refresh';
  label: string;
  clientId?: string;
  created: string;
  expires?: string;
  lastUsed?: string;
  revoked: boolean;
  /** The resource an OAuth token was issued for (e.g. `…/mcp/readonly`). */
  resource?: string;
  /** Space-delimited OAuth scopes granted to this token. */
  scope?: string;
}

export interface OAuthClient {
  clientId: string;
  name?: string;
  redirectUris: string[];
  created: string;
}

export interface AuthCode {
  clientId: string;
  label: string;
  redirectUri: string;
  challenge: string;
  resource?: string;
  scope?: string;
}

/** A client label is used as a client name in config: keep it a plain slug. */
export function cleanLabel(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

export class AuthStore {
  private readonly db: DatabaseSync;

  constructor(root: string) {
    mkdirSync(join(root, '.zhiwo'), { recursive: true });
    this.db = new DatabaseSync(join(root, '.zhiwo', 'auth.sqlite'));
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tokens (
        hash TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, label TEXT NOT NULL,
        client_id TEXT, created TEXT NOT NULL, expires TEXT, last_used TEXT, revoked INTEGER NOT NULL DEFAULT 0,
        family TEXT, resource TEXT, scope TEXT
      );
      CREATE TABLE IF NOT EXISTS clients (
        client_id TEXT PRIMARY KEY, name TEXT, redirect_uris TEXT NOT NULL, created TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS codes (
        hash TEXT PRIMARY KEY, data TEXT NOT NULL, expires INTEGER NOT NULL
      );
    `);
    const cols = (this.db.prepare('PRAGMA table_info(tokens)').all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes('resource')) this.db.exec('ALTER TABLE tokens ADD COLUMN resource TEXT');
    if (!cols.includes('scope')) this.db.exec('ALTER TABLE tokens ADD COLUMN scope TEXT');
  }

  close(): void { this.db.close(); }

  // ------------------------------------------------------------ tokens

  private insert(kind: TokenInfo['kind'], label: string, ttlS: number | null, clientId?: string, family?: string, resource?: string, scope?: string): { token: string; id: string } {
    const prefix = kind === 'personal' ? 'zwp_' : kind === 'access' ? 'zwa_' : 'zwr_';
    const token = newToken(prefix);
    const id = randomBytes(4).toString('hex');
    const now = new Date();
    this.db.prepare('INSERT INTO tokens (hash, id, kind, label, client_id, created, expires, family, resource, scope) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      hashToken(token), id, kind, label, clientId ?? null, now.toISOString(),
      ttlS === null ? null : new Date(now.getTime() + ttlS * 1000).toISOString(), family ?? null, resource ?? null, scope ?? null,
    );
    return { token, id };
  }

  createPersonal(label: string): { token: string; id: string } {
    const l = cleanLabel(label);
    if (!l) throw new Error('token 需要一个客户端名，例如 zhiwo token create dsh');
    return this.insert('personal', l, null);
  }

  /** Access + refresh pair for an OAuth client. `family` ties rotated refresh tokens together. */
  issuePair(label: string, clientId: string, family = randomBytes(6).toString('hex'), resource?: string, scope?: string) {
    const access = this.insert('access', label, ACCESS_TTL_S, clientId, family, resource, scope);
    const refresh = this.insert('refresh', label, REFRESH_TTL_S, clientId, family, resource, scope);
    return {
      access_token: access.token, refresh_token: refresh.token, expires_in: ACCESS_TTL_S, token_type: 'Bearer' as const,
      ...(scope ? { scope } : {}),
    };
  }

  private row(token: string): (TokenInfo & { family?: string }) | null {
    const r = this.db.prepare('SELECT * FROM tokens WHERE hash = ?').get(hashToken(token)) as Record<string, any> | undefined;
    if (!r) return null;
    return {
      id: r.id, kind: r.kind, label: r.label, clientId: r.client_id ?? undefined, created: r.created,
      expires: r.expires ?? undefined, lastUsed: r.last_used ?? undefined, revoked: r.revoked === 1, family: r.family ?? undefined,
      resource: r.resource ?? undefined, scope: r.scope ?? undefined,
    };
  }

  /** A bearer token for a request: personal or access, live. Returns its label. */
  verify(token: string): TokenInfo | null {
    const t = this.row(token);
    if (!t || t.revoked || t.kind === 'refresh') return null;
    if (t.expires && Date.parse(t.expires) < Date.now()) return null;
    // Touch at most once a minute: a busy client must not write on every request.
    if (!t.lastUsed || Date.now() - Date.parse(t.lastUsed) > 60_000) {
      this.db.prepare('UPDATE tokens SET last_used = ? WHERE id = ?').run(new Date().toISOString(), t.id);
    }
    return t;
  }

  /**
   * Rotate a refresh token. Using a refresh token twice means it leaked:
   * the whole family (every token issued from that authorization) is revoked.
   */
  refresh(token: string, clientId: string): ReturnType<AuthStore['issuePair']> | null {
    const t = this.row(token);
    if (!t || t.kind !== 'refresh' || t.clientId !== clientId) return null;
    if (t.revoked) {
      if (t.family) this.db.prepare('UPDATE tokens SET revoked = 1 WHERE family = ?').run(t.family);
      return null;
    }
    if (t.expires && Date.parse(t.expires) < Date.now()) return null;
    this.db.prepare('UPDATE tokens SET revoked = 1 WHERE id = ?').run(t.id);
    return this.issuePair(t.label, clientId, t.family, t.resource, t.scope);
  }

  /** Every live credential, newest first. Refresh tokens are listed as the grant they keep alive. */
  list(): TokenInfo[] {
    const rows = this.db.prepare("SELECT * FROM tokens WHERE revoked = 0 AND kind != 'access' ORDER BY created DESC").all() as Record<string, any>[];
    return rows
      .filter((r) => !r.expires || Date.parse(r.expires) > Date.now())
      .map((r) => ({
        id: r.id, kind: r.kind, label: r.label, clientId: r.client_id ?? undefined, created: r.created,
        expires: r.expires ?? undefined, lastUsed: r.last_used ?? undefined, revoked: false,
        ...(r.resource ? { resource: r.resource } : {}),
        ...(r.scope ? { scope: r.scope } : {}),
      }));
  }

  /** Revoke a token presented in full (RFC 7009): any kind, with every token of its authorization. */
  revokeToken(token: string): void {
    const t = this.row(token);
    if (!t) return;
    if (t.family) this.db.prepare('UPDATE tokens SET revoked = 1 WHERE family = ?').run(t.family);
    else this.db.prepare('UPDATE tokens SET revoked = 1 WHERE id = ?').run(t.id);
  }

  /** Revoke by token id or by label (every token of that client). Returns how many. */
  revoke(idOrLabel: string): number {
    const byId = this.db.prepare('SELECT family FROM tokens WHERE id = ?').get(idOrLabel) as { family: string | null } | undefined;
    if (byId) {
      if (byId.family) return Number(this.db.prepare('UPDATE tokens SET revoked = 1 WHERE family = ? AND revoked = 0').run(byId.family).changes);
      return Number(this.db.prepare('UPDATE tokens SET revoked = 1 WHERE id = ? AND revoked = 0').run(idOrLabel).changes);
    }
    return Number(this.db.prepare('UPDATE tokens SET revoked = 1 WHERE label = ? AND revoked = 0').run(cleanLabel(idOrLabel)).changes);
  }

  // ------------------------------------------------------------ OAuth clients and codes

  registerClient(redirectUris: string[], name?: string): OAuthClient {
    const c: OAuthClient = { clientId: `zw_${randomBytes(12).toString('base64url')}`, name, redirectUris, created: new Date().toISOString() };
    this.db.prepare('INSERT INTO clients (client_id, name, redirect_uris, created) VALUES (?, ?, ?, ?)').run(
      c.clientId, name ?? null, JSON.stringify(redirectUris), c.created,
    );
    return c;
  }

  /**
   * Forget registrations that never led to a token within `maxAgeMs` (anyone
   * who can reach the server can register; only the user's approval makes a
   * client real). Returns how many registrations are left.
   */
  pruneClients(maxAgeMs: number, now = Date.now()): number {
    const cutoff = new Date(now - maxAgeMs).toISOString();
    this.db.prepare('DELETE FROM clients WHERE created < ? AND client_id NOT IN (SELECT DISTINCT client_id FROM tokens WHERE client_id IS NOT NULL)').run(cutoff);
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM clients').get() as { n: number }).n);
  }

  getClient(clientId: string): OAuthClient | null {
    const r = this.db.prepare('SELECT * FROM clients WHERE client_id = ?').get(clientId) as Record<string, any> | undefined;
    return r ? { clientId: r.client_id, name: r.name ?? undefined, redirectUris: JSON.parse(r.redirect_uris), created: r.created } : null;
  }

  createCode(data: AuthCode): string {
    const code = randomBytes(24).toString('base64url');
    this.db.prepare('DELETE FROM codes WHERE expires < ?').run(Date.now());
    this.db.prepare('INSERT INTO codes (hash, data, expires) VALUES (?, ?, ?)').run(hashToken(code), JSON.stringify(data), Date.now() + CODE_TTL_S * 1000);
    return code;
  }

  /** One use only. */
  takeCode(code: string): AuthCode | null {
    const h = hashToken(code);
    const r = this.db.prepare('SELECT data, expires FROM codes WHERE hash = ?').get(h) as { data: string; expires: number } | undefined;
    if (!r) return null;
    this.db.prepare('DELETE FROM codes WHERE hash = ?').run(h);
    return r.expires < Date.now() ? null : JSON.parse(r.data) as AuthCode;
  }
}

/** PKCE S256: BASE64URL(SHA256(verifier)) === challenge. */
export function pkceMatches(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const a = Buffer.from(createHash('sha256').update(verifier).digest('base64url'));
  const b = Buffer.from(challenge);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function sameSecret(a: string, b: string): boolean {
  const x = createHash('sha256').update(a).digest();
  const y = createHash('sha256').update(b).digest();
  return timingSafeEqual(x, y);
}
