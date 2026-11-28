import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';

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

/** `git@github.com:Owner/Repo.git` / `https://github.com/Owner/Repo` → `owner-repo`. */
export function slugFromRemote(url: string): string | null {
  const m = /[:/]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim());
  if (!m) return null;
  const slug = slugify(`${m[1]}-${m[2]}`);
  return slug || null;
}

export interface ProjectInfo {
  /** `projects/<slug>` */
  space: string;
  slug: string;
  root: string;
  remote: string | null;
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
  return { space: `projects/${slug}`, slug, root, remote };
}
