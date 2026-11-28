/**
 * The repo key IS the design.
 *
 * A project's identity is worth having only because two people arrive at the same
 * identity WITHOUT coordinating — that is the mechanical precondition for team
 * memory. A typed name fails it (you write `web-app`, your colleague writes
 * `webapp`, and the team's memory has quietly forked). A git remote succeeds
 * because it is discovered rather than chosen.
 *
 * But only if every way of writing the same remote collapses to one string. If two
 * clones of one repo can produce two keys, the whole model falls straight back into
 * the typo problem it exists to solve. So this gets an exhaustive table, not a spot
 * check: it is the guarantee, not a helper.
 */
import { describe, it, expect } from 'vitest';
import {
  normalizeRepoKey,
  normalizeRepoKeyWithAliases,
  parseGitHostAliases,
  parseRepoKey,
  parseSingleLabelRepoRef,
} from './repoKey.js';

describe('normalizeRepoKey', () => {
  // Every row is the SAME repository. All of them must produce one key.
  const SAME_REPO = 'github.com/qingj01/commonly';
  const EQUIVALENT = [
    'git@github.com:QingJ01/Commonly.git',
    'git@github.com:QingJ01/Commonly',
    'https://github.com/QingJ01/Commonly.git',
    'https://github.com/QingJ01/Commonly',
    'https://github.com/QingJ01/Commonly/',
    'http://github.com/QingJ01/Commonly.git',
    'ssh://git@github.com/QingJ01/Commonly.git',
    'ssh://git@github.com:22/QingJ01/Commonly.git',
    // A token baked into the remote by a CI checkout. It must NEVER reach the key
    // — that would both fork the identity and store a credential.
    'https://x-access-token:ghs_SECRET@github.com/QingJ01/Commonly.git',
    'https://QingJ01:hunter2@github.com/QingJ01/Commonly.git',
    '  https://github.com/QingJ01/Commonly.git  ',
    'GIT@GITHUB.COM:QingJ01/Commonly.git',
  ];

  it.each(EQUIVALENT)('collapses %s onto one key', (remote) => {
    expect(normalizeRepoKey(remote)).toBe(SAME_REPO);
  });

  it('never lets a credential into the key', () => {
    for (const remote of EQUIVALENT) {
      const key = normalizeRepoKey(remote);
      expect(key).not.toMatch(/ghs_|hunter2|x-access-token|@/);
    }
  });

  // Different repos must NOT collapse. A key that over-normalises would merge two
  // teams' memories, which is worse than forking one.
  it.each([
    ['github.com/qingj01/commonly', 'github.com/qingj01/other'],
    ['github.com/qingj01/commonly', 'github.com/someone/commonly'],
    ['github.com/qingj01/commonly', 'gitlab.com/qingj01/commonly'],
  ])('keeps %s and %s apart', (a, b) => {
    expect(normalizeRepoKey(a)).not.toBe(normalizeRepoKey(b));
  });

  it('handles hosts other than github', () => {
    expect(normalizeRepoKey('git@gitlab.com:acme/web-app.git')).toBe('gitlab.com/acme/web-app');
    expect(normalizeRepoKey('https://git.internal.acme.dev/team/api.git')).toBe('git.internal.acme.dev/team/api');
    expect(normalizeRepoKey('git@bitbucket.org:acme/thing.git')).toBe('bitbucket.org/acme/thing');
  });

  it('keeps a nested path (GitLab subgroups)', () => {
    expect(normalizeRepoKey('https://gitlab.com/acme/backend/api.git')).toBe('gitlab.com/acme/backend/api');
  });

  // Anything we cannot resolve to a stable identity is NOT a project. Guessing here
  // would invent an identity that a colleague's clone would never reproduce.
  it.each([
    ['', 'empty'],
    ['   ', 'blank'],
    ['not a url', 'free text'],
    ['/local/path/repo', 'a filesystem path — per-machine, not shareable'],
    ['C:\\code\\repo', 'a Windows path'],
    ['file:///home/me/repo', 'a file:// remote'],
    ['github.com', 'a host with no repo'],
    ['github.com/onlyowner', 'an owner with no repo'],
    ['https://github.com/', 'nothing after the host'],
  ])('refuses %s (%s)', (input) => {
    expect(normalizeRepoKey(input)).toBeNull();
  });

  it('refuses an absurdly long remote rather than truncating it into a collision', () => {
    expect(normalizeRepoKey(`https://github.com/acme/${'x'.repeat(300)}`)).toBeNull();
  });
});

describe('parseRepoKey', () => {
  it('splits a key into the parts the resolver reasons about', () => {
    expect(parseRepoKey('github.com/acme/web-app')).toEqual({
      host: 'github.com', owner: 'acme', name: 'web-app', key: 'github.com/acme/web-app',
    });
  });

  it('treats a GitLab subgroup path as part of the owner', () => {
    expect(parseRepoKey('gitlab.com/acme/backend/api')).toEqual({
      host: 'gitlab.com', owner: 'acme/backend', name: 'api', key: 'gitlab.com/acme/backend/api',
    });
  });

  it('returns null for anything normalizeRepoKey would have refused', () => {
    expect(parseRepoKey('github.com')).toBeNull();
    expect(parseRepoKey('not a key')).toBeNull();
  });
});

describe('single-label intranet host aliases', () => {
  it('keeps strict repository identity from accepting a machine-local alias', () => {
    expect(normalizeRepoKey('git@gitlab:team/backend.git')).toBeNull();
  });

  it.each([
    'git@gitlab:team/backend.git',
    'ssh://git@gitlab/team/backend.git',
    'https://gitlab/team/backend.git',
  ])('maps %s through an explicitly configured canonical host', (remote) => {
    expect(normalizeRepoKeyWithAliases(remote, {
      gitlab: 'gitlab.company.local',
    })).toBe('gitlab.company.local/team/backend');
  });

  it('does not let an alias override an already stable remote', () => {
    expect(normalizeRepoKeyWithAliases('git@gitlab.example.com:team/backend.git', {
      'gitlab.example.com': 'attacker.example.com',
      gitlab: 'gitlab.company.local',
    })).toBe('gitlab.example.com/team/backend');
  });

  it('returns null when the short host has no configured mapping', () => {
    expect(normalizeRepoKeyWithAliases('git@gitlab:team/backend.git', {})).toBeNull();
  });

  it('does not treat an inherited object property as a configured alias', () => {
    expect(normalizeRepoKeyWithAliases('git@constructor:team/backend.git', {})).toBeNull();
  });

  it('exposes a short remote path for permission-filtered candidate lookup', () => {
    expect(parseSingleLabelRepoRef('git@gitlab:acme/platform/backend.git')).toEqual({
      host: 'gitlab',
      owner: 'acme/platform',
      name: 'backend',
      key: 'gitlab/acme/platform/backend',
    });
    expect(parseSingleLabelRepoRef('git@gitlab.company.local:acme/platform/backend.git')).toBeNull();
  });

  it('normalizes a valid alias map', () => {
    expect(parseGitHostAliases({
      ' GitLab ': 'GITLAB.COMPANY.LOCAL',
      'corp-git': 'https://code.company.internal/',
    })).toEqual({
      gitlab: 'gitlab.company.local',
      'corp-git': 'code.company.internal',
    });
  });

  it.each([
    [null, 'non-object'],
    [['gitlab', 'gitlab.company.local'], 'array'],
    [{ 'git.lab': 'gitlab.company.local' }, 'alias is not one DNS label'],
    [{ gitlab: 'gitlab' }, 'canonical host is still machine-local'],
    [{ gitlab: 'https://gitlab.company.local/path' }, 'canonical host contains a path'],
    [Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`git${i}`, `git${i}.company.local`])), 'too many aliases'],
  ])('rejects %s (%s)', (input, _reason) => {
    expect(parseGitHostAliases(input)).toBeNull();
  });
});
