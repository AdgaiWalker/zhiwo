/**
 * A project's identity is its git remote, normalised.
 *
 * The point of a shared project identity is that two people arrive at the same one
 * WITHOUT coordinating. A typed name cannot do that — you write `web-app`, your
 * colleague writes `webapp`, and the team's memory has quietly forked, which is
 * exactly what the old hand-typed project did. A git remote can, because it is
 * discovered rather than chosen.
 *
 * That guarantee lives or dies here. If two clones of one repository can produce
 * two keys, the model collapses back into the typo problem it exists to solve; if
 * two DIFFERENT repositories can produce one key, two teams' memories merge, which
 * is worse. So this file does one thing and is tested exhaustively.
 *
 * The key is deliberately not a URL. It is a stable identity:
 *
 *   git@github.com:QingJ01/Commonly.git    ┐
 *   https://github.com/QingJ01/Commonly    ├──>  github.com/qingj01/commonly
 *   ssh://git@github.com:22/QingJ01/Commonly.git ┘
 */

/** Longer than any real remote; a truncated key could collide with another repo. */
const MAX_KEY_LENGTH = 200;
const MAX_HOST_ALIASES = 20;

export type GitHostAliases = Record<string, string>;

export interface RepoRef {
  /** `github.com` */
  host: string;
  /** `acme`, or `acme/backend` for a GitLab subgroup. */
  owner: string;
  /** `web-app` */
  name: string;
  /** `github.com/acme/web-app` — the whole thing, which is what we store. */
  key: string;
}

/**
 * A remote we cannot resolve to a stable identity is NOT a project.
 *
 * A filesystem path is the tempting case, and it is exactly the one to refuse: my
 * `/d/project/Commonly` is your `~/code/commonly`, so a path-derived key is
 * per-machine. Inventing an identity there would produce a "shared" project that no
 * colleague's clone could ever reproduce — personal memory wearing a team's name.
 * Returning null lets the caller fall back to personal scope, which is the honest
 * answer.
 */
function normalizeRepoKeyInternal(
  remote: string | null | undefined,
  allowSingleLabelHost: boolean,
): string | null {
  if (typeof remote !== 'string') return null;
  let value = remote.trim();
  if (!value || value.length > MAX_KEY_LENGTH * 3) return null;

  // A local path is per-machine. Refuse before anything else, so a Windows path
  // ('C:\code\repo') cannot be mistaken for a host:path scp-style remote below.
  if (/^[a-zA-Z]:[\\/]/.test(value) || value.startsWith('/') || value.startsWith('.')) return null;
  if (/^file:\/\//i.test(value)) return null;

  // scp-style: git@host:owner/repo(.git). Rewrite to a URL so one parser handles all.
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(value);
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    value = `ssh://${scp[1]}/${scp[2]}`;
  } else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    // Bare `github.com/acme/web-app` — already key-shaped.
    value = `https://${value}`;
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }

  // The host. Credentials and the port are dropped on the floor: a CI checkout bakes
  // a token into the remote, and letting it reach the key would both fork the
  // identity (one key per token) and store a credential in the database.
  const host = url.hostname.toLowerCase();
  if (!host || (!allowSingleLabelHost && !host.includes('.'))) return null;

  const path = url.pathname
    .replace(/\.git\/?$/i, '')
    .replace(/^\/+|\/+$/g, '')
    .toLowerCase();

  // Owner + at least a repo name. `github.com/acme` alone is not a repository.
  const segments = path.split('/').filter(Boolean);
  if (segments.length < 2) return null;
  if (segments.some((s) => !/^[a-z0-9._-]+$/.test(s))) return null;

  const key = `${host}/${segments.join('/')}`;
  return key.length <= MAX_KEY_LENGTH ? key : null;
}

export function normalizeRepoKey(remote: string | null | undefined): string | null {
  return normalizeRepoKeyInternal(remote, false);
}

/**
 * Parse the unstable form only far enough to find permission-filtered candidate
 * projects. The returned key is a lookup hint, never a repository identity to
 * store. Without a matching organization alias it remains unusable.
 */
export function parseSingleLabelRepoRef(
  remote: string | null | undefined,
): RepoRef | null {
  if (normalizeRepoKey(remote)) return null;
  const candidate = normalizeRepoKeyInternal(remote, true);
  if (!candidate) return null;
  const [host, ...rest] = candidate.split('/');
  if (host.includes('.') || rest.length < 2) return null;
  return {
    host,
    owner: rest.slice(0, -1).join('/'),
    name: rest[rest.length - 1],
    key: candidate,
  };
}

function normalizeCanonicalHost(input: string): string | null {
  const value = input.trim();
  if (!value) return null;

  let url: URL;
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      url = new URL(value);
      if ((url.pathname && url.pathname !== '/') || url.search || url.hash) return null;
    } else {
      if (/[\\/@?#]/.test(value)) return null;
      url = new URL(`https://${value}`);
    }
  } catch {
    return null;
  }

  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host.includes('.') || host.length > 253 || !/^[a-z0-9.-]+$/.test(host)) return null;
  if (host.startsWith('.') || host.endsWith('.') || host.includes('..')) return null;
  return host;
}

/**
 * Validate and canonicalise the organization-owned map used for machine-local
 * SSH/DNS aliases. A short name is never globally stable, so this function does
 * not turn it into one; it only validates the explicit mapping that can later be
 * applied inside an already-authorised organization.
 */
export function parseGitHostAliases(input: unknown): GitHostAliases | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length > MAX_HOST_ALIASES) return null;

  const aliases: GitHostAliases = {};
  for (const [rawAlias, rawCanonical] of entries) {
    if (typeof rawCanonical !== 'string') return null;
    const alias = rawAlias.trim().toLowerCase();
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(alias)) return null;
    const canonical = normalizeCanonicalHost(rawCanonical);
    if (!canonical) return null;
    aliases[alias] = canonical;
  }
  return aliases;
}

/**
 * Resolve a single-label intranet remote only through an explicit host map.
 * Stable remotes always win and ignore aliases, so an organization setting can
 * never rewrite github.com (or another already-global identity).
 */
export function normalizeRepoKeyWithAliases(
  remote: string | null | undefined,
  inputAliases: GitHostAliases,
): string | null {
  const stable = normalizeRepoKey(remote);
  if (stable) return stable;

  const aliases = parseGitHostAliases(inputAliases);
  if (!aliases) return null;
  const shortRef = parseSingleLabelRepoRef(remote);
  if (!shortRef) return null;
  if (!Object.prototype.hasOwnProperty.call(aliases, shortRef.host)) return null;
  const canonicalHost = aliases[shortRef.host];
  if (!canonicalHost) return null;
  const key = `${canonicalHost}/${shortRef.owner}/${shortRef.name}`;
  return key.length <= MAX_KEY_LENGTH ? key : null;
}

/** Split a key into the parts the resolver reasons about. Null if it is not one. */
export function parseRepoKey(key: string | null | undefined): RepoRef | null {
  const normalized = normalizeRepoKey(key);
  if (!normalized) return null;

  const [host, ...rest] = normalized.split('/');
  const name = rest[rest.length - 1];
  // A GitLab subgroup (`acme/backend/api`) makes the owner a path, not a segment.
  const owner = rest.slice(0, -1).join('/');
  return { host, owner, name, key: normalized };
}
