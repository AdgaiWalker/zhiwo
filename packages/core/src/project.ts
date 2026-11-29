import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';
import { parseRepoKey, normalizeRepoKey } from './lib/repoKey.js';

function git(cwd: string, args: string[]): string | null {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000,
    }).trim() || null;
  } catch {
    return null;
  }
}

export function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/\.git$/, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, 100);
}

/**
 * `git@github.com:Owner/Repo.git` / `https://github.com/Owner/Repo` → `owner-repo`.
 * Every spelling of one remote collapses to one slug (see lib/repoKey.ts).
 */
export function slugFromRemote(url: string): string | null {
  const ref = parseRepoKey(normalizeRepoKey(url));
  if (!ref) return null;
  const slug = ref.host === 'github.com' ? `${ref.owner}-${ref.name}` : `${ref.host}-${ref.owner}-${ref.name}`;
  return slugify(slug) || null;
}

export interface ProjectInfo {
  /** `projects/<slug>` */
  space: string;
  slug: string;
  root: string;
  remote: string | null;
  /** Canonical `host/owner/name`, when the remote resolves to one. */
  repoKey: string | null;
}

/**
 * Resolve the project space for a working directory. Only git checkouts count
 * as projects, so a plain folder (e.g. home) never becomes a project space.
 */
export function resolveProject(cwd: string): ProjectInfo | null {
  const root = git(cwd, ['rev-parse', '--show-toplevel']);
  if (!root) return null;
  const remote = git(root, ['config', '--get', 'remote.origin.url']);
  const slug = (remote && slugFromRemote(remote)) || slugify(basename(root));
  if (!slug) return null;
  return { space: `projects/${slug}`, slug, root, remote, repoKey: normalizeRepoKey(remote) };
}

/** A project named by its slug alone (an API caller, `--project`): no checkout to resolve. */
export function projectFromSlug(slug: string): ProjectInfo {
  return { space: `projects/${slug}`, slug, root: '', remote: null, repoKey: null };
}

/** Facets that describe a project rather than the person. */
const PROJECT_FACETS: readonly string[] = ['decision', 'convention', 'fact'];

/**
 * Where a record goes when the writer did not say: project facets go to the
 * project the writer is standing in, everything else is about the person.
 */
export function defaultSpaceFor(facet: string, project: ProjectInfo | null): string {
  return project && PROJECT_FACETS.includes(facet) ? project.space : 'personal';
}
