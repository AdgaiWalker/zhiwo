/// <reference types="vitest" />
/**
 * Architecture rules, checked by machine. Each rule here was a real mess once;
 * the test keeps it from growing back. To change a rule, change it here in the
 * same commit and say why — see docs/architecture.md.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, normalize, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
/** Repo-relative paths always use `/`, whatever the platform. */
const posix = (p: string) => p.split(sep).join('/');

/** Non-test source files of a package, relative to the repo root. */
function sources(pkg: string): string[] {
  const dir = join(ROOT, 'packages', pkg, 'src');
  return (readdirSync(dir, { recursive: true }) as string[])
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.d.ts'))
    .map((f) => posix(join('packages', pkg, 'src', f)));
}

const PACKAGES = ['core', 'server', 'cli', 'dsh-plugin'] as const;
const ALL = PACKAGES.flatMap(sources);

/**
 * Every module specifier a file names: `from '…'`, bare `import '…'`, dynamic
 * `import(…)`, `require(…)`, `import.meta.resolve(…)` — any quote style, type-only
 * included. Deliberately loose: a specifier inside a comment counts too, which can only
 * make a check stricter.
 */
function imports(file: string): string[] {
  const q = '[\'"`]';
  const re = new RegExp(`\\bfrom\\s*${q}([^'"\`\\n]+)${q}|\\bimport\\s*${q}([^'"\`\\n]+)${q}|\\b(?:import|require|resolve)\\(\\s*${q}([^'"\`\\n]+)${q}`, 'g');
  return [...read(file).matchAll(re)].map((m) => m[1] ?? m[2] ?? m[3]!);
}
const resolveRelative = (from: string, spec: string) => posix(normalize(join(dirname(from), spec))).replace(/\.js$/, '.ts');

describe('package layering', () => {
  /** What each package may import from the workspace. Dependencies point one way: cli → server → core. */
  const MAY_USE: Record<string, string[]> = {
    core: [],
    server: ['@zhiwo/core'],
    cli: ['@zhiwo/core', '@zhiwo/server', '@zhiwo/dsh-plugin'],
    'dsh-plugin': [], // runs inside another tool's process: no dependencies at all
  };

  it.each(PACKAGES)('%s imports only the workspace packages it is allowed to', (pkg) => {
    const bad = sources(pkg).flatMap((f) => imports(f)
      .filter((s) => s.startsWith('@zhiwo/') && !MAY_USE[pkg]!.includes(s))
      .map((s) => `${f} → ${s}`));
    expect(bad).toEqual([]);
  });

  it('no file reaches into another package by relative path', () => {
    const bad = ALL.flatMap((f) => imports(f)
      .filter((s) => s.startsWith('.'))
      .filter((s) => relative(join('packages', f.split('/')[1]!, 'src'), resolveRelative(f, s)).startsWith('..'))
      .map((s) => `${f} → ${s}`));
    expect(bad).toEqual([]);
  });

  it('a package\'s index.ts is its public surface: nothing inside the package imports it', () => {
    const bad = ALL.flatMap((f) => imports(f)
      .filter((s) => s.startsWith('.') && /(^|\/)index\.ts$/.test(resolveRelative(f, s)))
      .map((s) => `${f} → ${s}`));
    expect(bad).toEqual([]);
  });
});

describe('no import cycles', () => {
  /** Known cycles. Empty, and meant to stay so: an entry needs a reason written next to it. */
  const ALLOWED = new Set<string>([]);

  it.each(PACKAGES)('%s', (pkg) => {
    const files = sources(pkg);
    const graph = new Map(files.map((f) => [f, imports(f).filter((s) => s.startsWith('.')).map((s) => resolveRelative(f, s))]));
    const cycles = new Set<string>();
    const stack: string[] = [];
    const done = new Set<string>();
    const visit = (n: string): void => {
      const at = stack.indexOf(n);
      if (at >= 0) {
        // Name a cycle from its alphabetically first member so each is reported once.
        const loop = stack.slice(at);
        const start = loop.indexOf([...loop].sort()[0]!);
        const ordered = [...loop.slice(start), ...loop.slice(0, start)];
        cycles.add([...ordered, ordered[0]].join(' -> '));
        return;
      }
      if (done.has(n)) return;
      stack.push(n);
      for (const m of graph.get(n) ?? []) visit(m);
      stack.pop();
      done.add(n);
    };
    files.forEach(visit);
    expect([...cycles].filter((c) => !ALLOWED.has(c))).toEqual([]);
  });
});

describe('one implementation per rule', () => {
  /** A pattern that spells a rule, and the only files allowed to contain it. */
  const SINGLE_HOME: { rule: string; pattern: RegExp; homes: string[] }[] = [
    { rule: 'what a bare "as of" date means → parseAsOf', pattern: /T23:59:59/, homes: ['packages/core/src/time.ts'] },
    {
      rule: 'space patterns (`projects/*`) → policyCoversSpace / servedFilter / the index query',
      pattern: /endsWith\('\/\*'\)/,
      homes: ['packages/core/src/delivery.ts', 'packages/core/src/compile.ts', 'packages/core/src/index-db.ts'],
    },
    { rule: 'a project known only by slug → projectFromSlug', pattern: /repoKey: null/, homes: ['packages/core/src/project.ts'] },
    {
      rule: 'which facets default to the project space → defaultSpaceFor',
      pattern: /\['decision', 'convention', 'fact'\]/,
      homes: ['packages/core/src/project.ts'],
    },
    {
      rule: 'the state directory name → statePath (the dsh plugin has no dependencies, so it spells it out)',
      pattern: /'\.zhiwo'/,
      homes: ['packages/core/src/layout.ts', 'packages/dsh-plugin/src/index.ts'],
    },
    { rule: 'the vault write lock path → writeLockPath', pattern: /'write\.lock'/, homes: ['packages/core/src/layout.ts'] },
    { rule: 'write-then-rename → atomicWrite', pattern: /process\.pid\}\.tmp/, homes: ['packages/core/src/fsutil.ts'] },
    { rule: 'where config.json is and how it is read → config.ts', pattern: /'config\.json'/, homes: ['packages/core/src/config.ts'] },
    {
      rule: 'a client-supplied conversation id → cleanConversationId',
      pattern: /A-Za-z0-9\._:-\]/,
      homes: ['packages/server/src/conversation.ts'],
    },
    {
      rule: 'where this CLI lives on disk → selfLaunch',
      pattern: /import\.meta\.url/,
      homes: ['packages/cli/src/command.ts'],
    },
  ];

  it.each(SINGLE_HOME)('$rule', ({ pattern, homes }) => {
    const scope = pattern.source.includes('import\\.meta') ? sources('cli') : ALL;
    expect(scope.filter((f) => pattern.test(read(f)) && !homes.includes(f))).toEqual([]);
  });

  it('surfaces answer "what does Zhiwo know about X" through recall(), not by assembling the search themselves', () => {
    const bad = [...sources('cli'), ...sources('server')].filter((f) => /\b(hybridRecall|entityNeighbours|servedFilter)\(/.test(read(f)));
    expect(bad).toEqual([]);
  });
});

describe('the CLI', async () => {
  const groupFiles = sources('cli').filter((f) => f.includes('/commands/'));
  /** The real tables, loaded from the modules: what `bin.ts` spreads into COMMANDS. */
  const groups = await Promise.all(groupFiles.map(async (file) => ({
    file,
    commands: (await import(pathToFileURL(join(ROOT, file)).href) as { commands: Record<string, unknown> }).commands,
  })));
  const registered = groups.flatMap((g) => Object.entries(g.commands).map(([name, fn]) => ({ name, fn, file: g.file })));

  it('has commands, each registered once across the groups', () => {
    expect(registered.length).toBeGreaterThan(30);
    const names = registered.map((r) => r.name);
    expect(names.filter((n, i) => names.indexOf(n) !== i)).toEqual([]);
  });

  it('bin.ts dispatches every command group', () => {
    const bin = read('packages/cli/src/bin.ts');
    const spread = /const COMMANDS[^=]*=\s*\{([^}]*)\}/.exec(bin)?.[1] ?? '';
    for (const { file } of groups) {
      const local = new RegExp(`import \\{ commands as (\\w+) \\} from './commands/${file.split('/').pop()!.replace(/\.ts$/, '.js')}'`).exec(bin)?.[1];
      expect(local, `${file} is not imported by bin.ts`).toBeTruthy();
      expect(spread, `${file} is not spread into COMMANDS`).toMatch(new RegExp(`\\.\\.\\.${local}\\b`));
    }
  });

  it('describes every command in --help and in docs/reference.md', () => {
    const help = read('packages/cli/src/bin.ts');
    const reference = read('docs/reference.md');
    // An alias (`skills` for `skill`) is the same function under a second name; the first name is the documented one.
    const primary = registered.filter((r) => registered.find((x) => x.fn === r.fn) === r);
    // `zhiwo import` must not be satisfied by `zhiwo import-chats`.
    const mentioned = (text: string, name: string) => new RegExp(`(?:zhiwo |\\| )${name}(?![\\w-])`).test(text);
    expect(primary.filter((r) => !mentioned(help, r.name)).map((r) => r.name)).toEqual([]);
    expect(primary.filter((r) => !mentioned(reference, r.name)).map((r) => r.name)).toEqual([]);
  });

  it('command groups do not import each other', () => {
    const bad = groupFiles.flatMap((f) => imports(f)
      .filter((s) => s.startsWith('.') && resolveRelative(f, s).includes('/commands/'))
      .map((s) => `${f} → ${s}`));
    expect(bad).toEqual([]);
  });
});

describe('documentation is the contract', () => {
  const reference = read('docs/reference.md');

  it('every environment variable the code reads is documented in docs/reference.md', () => {
    /** Tuning knobs of lib/serving.ts, which nothing calls yet (see docs/architecture.md, pending decisions). */
    const UNDOCUMENTED_ON_PURPOSE = new Set(['MCP_SERVE_BYTE_CEILING', 'MCP_SERVE_BUDGET_TOKENS', 'SERVE_MIN_REGION_CHARS', 'SERVE_RELATIVE_FLOOR']);
    const read_ = new Set(ALL.flatMap((f) => [...read(f).matchAll(/process\.env\.([A-Z][A-Z0-9_]+)|\benv\('([A-Z][A-Z0-9_]+)'\)|\b(ZHIWO_[A-Z0-9_]*[A-Z0-9])\b/g)]
      .map((m) => m[1] ?? m[2] ?? m[3]!)));
    const missing = [...read_].filter((v) => !UNDOCUMENTED_ON_PURPOSE.has(v) && !reference.includes(v)).sort();
    expect(missing).toEqual([]);
  });

  it('every MCP tool is documented in docs/reference.md', () => {
    const tools = [...read('packages/server/src/mcp.ts').matchAll(/registerTool\('([a-z_]+)'/g)].map((m) => m[1]!);
    expect(tools.length).toBeGreaterThan(10);
    expect(tools.filter((t) => !reference.includes(`\`${t}\``))).toEqual([]);
  });
});
