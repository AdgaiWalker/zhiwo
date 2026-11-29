/// <reference types="vitest" />
/**
 * Architecture rules, checked by machine. Each rule here was a real mess once;
 * the test keeps it from growing back. To change a rule, change it here in the
 * same commit and say why — see docs/architecture.md.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, normalize, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
/** Repo-relative paths always use `/`, whatever the platform. */
const posix = (p: string) => p.split(sep).join('/');
const parse = (p: string) => ts.createSourceFile(p, read(p), ts.ScriptTarget.Latest, true);

/** Non-test source files of a package, relative to the repo root. */
function sources(pkg: string): string[] {
  const dir = join(ROOT, 'packages', pkg, 'src');
  return (readdirSync(dir, { recursive: true }) as string[])
    .filter((f) => /\.(ts|mts|cts|tsx)$/.test(f) && !/\.test\.\w+$/.test(f) && !f.endsWith('.d.ts'))
    .map((f) => posix(join('packages', pkg, 'src', f)));
}

const PACKAGES = ['core', 'server', 'cli', 'dsh-plugin', 'app-api', 'desktop'] as const;
const ALL = PACKAGES.flatMap(sources);

/**
 * Every module specifier a file names, read from the syntax tree (so prose in a
 * comment or a string is not an import): `import`/`export … from`, dynamic
 * `import()`, `import('…').Type`, `require()`, `import.meta.resolve()`.
 */
function imports(file: string): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteralLike(n.moduleSpecifier)) {
      out.push(n.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference) && ts.isStringLiteralLike(n.moduleReference.expression)) {
      out.push(n.moduleReference.expression.text);
    } else if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument) && ts.isStringLiteralLike(n.argument.literal)) {
      out.push(n.argument.literal.text);
    } else if (ts.isCallExpression(n) && n.arguments[0] && ts.isStringLiteralLike(n.arguments[0])) {
      const callee = n.expression;
      const dynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const require_ = ts.isIdentifier(callee) && callee.text === 'require';
      const metaResolve = ts.isPropertyAccessExpression(callee) && callee.name.text === 'resolve' && ts.isMetaProperty(callee.expression);
      if (dynamicImport || require_ || metaResolve) out.push(n.arguments[0].text);
    }
    ts.forEachChild(n, visit);
  };
  visit(parse(file));
  return out;
}
const resolveRelative = (from: string, spec: string) => {
  const base = posix(normalize(join(dirname(from), spec)));
  if (/\.(js|cjs|mjs)$/.test(base)) {
    const ext = base.endsWith('.cjs') ? '.cts' : base.endsWith('.mjs') ? '.mts' : '.ts';
    const candidate = base.replace(/\.(js|cjs|mjs)$/, ext);
    if (existsSync(join(ROOT, candidate))) return candidate;
    const tsx = base.replace(/\.(js|cjs|mjs)$/, '.tsx');
    if (existsSync(join(ROOT, tsx))) return tsx;
    return candidate;
  }
  for (const suffix of ['.ts', '.tsx', '.mts', '.cts']) {
    if (existsSync(join(ROOT, `${base}${suffix}`))) return `${base}${suffix}`;
  }
  return base;
};

describe('package layering', () => {
  /** What each package may import from the workspace. Dependencies point one way: desktop -> app-api -> server -> core <- dsh-plugin. */
  const MAY_USE: Record<string, string[]> = {
    core: [],
    server: ['core'],
    cli: ['core', 'server', 'dsh-plugin'],
    'app-api': ['core', 'server'],
    desktop: ['core', 'server', 'app-api'],
    // Runs inside another tool's process. From core: redaction, the capture switches (it reads config.json
    // through captureConfigAt on every turn), and where its files go (toolHome, dshTranscriptFile).
    'dsh-plugin': ['core'],
  };
  /** npm name → package directory, from the package.json files (the CLI's name is plain `zhiwo`). */
  const NAME = new Map(PACKAGES.map((pkg) => [JSON.parse(read(`packages/${pkg}/package.json`)).name as string, pkg] as const));
  const workspaceTarget = (spec: string) => [...NAME].find(([name]) => spec === name || spec.startsWith(`${name}/`))?.[1];

  it.each(PACKAGES)('%s imports only the workspace packages it is allowed to', (pkg) => {
    const bad = sources(pkg).flatMap((f) => imports(f)
      .filter((s) => { const to = workspaceTarget(s); return to !== undefined && !MAY_USE[pkg]!.includes(to); })
      .map((s) => `${f} → ${s}`));
    expect(bad).toEqual([]);
  });

  it('workspace packages are imported by name only, never by a path inside them', () => {
    const bad = ALL.flatMap((f) => imports(f)
      .filter((s) => workspaceTarget(s) !== undefined && !NAME.has(s))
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
  /**
   * A way of spelling a rule, and the only files allowed to spell it. `pattern` is matched against the source
   * text; `piece` against each string in the code (comments and user-facing sentences that merely mention a
   * path do not count). These catch the idiom coming back, not a determined workaround.
   */
  interface Rule { rule: string; homes: string[]; scope?: string[]; pattern?: RegExp; piece?: (s: string) => boolean }
  const CORE_AND_SERVER = [...sources('core'), ...sources('server')];
  const SINGLE_HOME: Rule[] = [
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
      rule: 'the state directory name → statePath',
      piece: (s) => s === '.zhiwo' || s.startsWith('/.zhiwo') || s.startsWith('\\.zhiwo'),
      homes: ['packages/core/src/layout.ts'],
    },
    {
      rule: 'the vault write lock path → writeLockPath',
      piece: (s) => s === 'write.lock' || s.endsWith('/write.lock'),
      homes: ['packages/core/src/layout.ts'],
    },
    { rule: 'the list of local tools → LOCAL_TOOLS', pattern: /'claude-code', 'codex'/, homes: ['packages/core/src/tools.ts'] },
    {
      rule: 'where each tool keeps its files → toolHome / ANTIGRAVITY_DIRS',
      piece: (s) => ['.claude', '.codex', '.cursor', '.gemini', '.dsh', 'antigravity-cli', 'antigravity-ide'].includes(s),
      homes: ['packages/core/src/tools.ts'],
    },
    { rule: 'a tool\'s own home override → toolHome', pattern: /env\.(CODEX_HOME|DSH_HOME)/, homes: ['packages/core/src/tools.ts'] },
    {
      rule: 'opening a SQLite file (WAL, wait for a busy writer) → openDatabase',
      pattern: /new DatabaseSync\(|from 'node:sqlite'/,
      homes: ['packages/core/src/sqlite.ts'],
    },
    { rule: 'the capture kill switch → captureOffByEnv', pattern: /env\.ZHIWO_CAPTURE_OFF/, homes: ['packages/core/src/config.ts'] },
    { rule: 'write-then-rename → atomicWrite', piece: (s) => s === '.tmp', homes: ['packages/core/src/fsutil.ts'] },
    {
      // Only in core and server: a tool that `connect` writes to may well have a config.json of its own.
      rule: 'where config.json is and how it is read → config.ts',
      piece: (s) => s === 'config.json' || s.endsWith('/config.json'),
      scope: CORE_AND_SERVER,
      homes: ['packages/core/src/config.ts'],
    },
    {
      rule: 'config.json is changed only under the vault lock, with an activity entry → Vault.setTrust / setCapture',
      pattern: /\bupdateConfig\(/,
      homes: ['packages/core/src/config.ts', 'packages/core/src/vault.ts'],
    },
    {
      rule: 'a client-supplied conversation id → cleanConversationId',
      pattern: /A-Za-z0-9\._:-\]/,
      homes: ['packages/server/src/conversation.ts'],
    },
    { rule: 'where this CLI lives on disk → selfLaunch', pattern: /import\.meta\.url/, scope: sources('cli'), homes: ['packages/cli/src/command.ts'] },
  ];

  it.each(SINGLE_HOME)('$rule', ({ pattern, piece, homes, scope }) => {
    const spelled = (f: string) => (pattern ? pattern.test(read(f)) : stringPieces(f).some(piece!));
    expect((scope ?? ALL).filter((f) => spelled(f) && !homes.includes(f))).toEqual([]);
  });

  it('surfaces answer "what does Zhiwo know about X" through recall(), not by assembling the search themselves', () => {
    const bad = [...sources('cli'), ...sources('server'), ...sources('app-api'), ...sources('desktop')]
      .filter((f) => /\b(hybridRecall|entityNeighbours|servedFilter)\(/.test(read(f)));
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
    const bin = parse('packages/cli/src/bin.ts');
    /** `import { commands as X } from './commands/<file>.js'` → file → X */
    const imported = new Map<string, string>();
    /** Names spread into the object literal that initialises `COMMANDS`. */
    const spread = new Set<string>();
    const visit = (n: ts.Node): void => {
      if (ts.isImportDeclaration(n) && ts.isStringLiteralLike(n.moduleSpecifier) && n.importClause?.namedBindings && ts.isNamedImports(n.importClause.namedBindings)) {
        const local = n.importClause.namedBindings.elements.find((e) => (e.propertyName ?? e.name).text === 'commands')?.name.text;
        if (local) imported.set(resolveRelative('packages/cli/src/bin.ts', n.moduleSpecifier.text), local);
      }
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === 'COMMANDS' && n.initializer) {
        // `{…}`, `{…} satisfies T`, `{…} as T`, `({…})` are all the same table.
        let table: ts.Expression = n.initializer;
        while (ts.isSatisfiesExpression(table) || ts.isAsExpression(table) || ts.isParenthesizedExpression(table)) table = table.expression;
        expect(ts.isObjectLiteralExpression(table), 'COMMANDS must be an object literal that spreads the command groups').toBe(true);
        for (const p of (table as ts.ObjectLiteralExpression).properties) if (ts.isSpreadAssignment(p) && ts.isIdentifier(p.expression)) spread.add(p.expression.text);
      }
      ts.forEachChild(n, visit);
    };
    visit(bin);
    for (const { file } of groups) {
      const local = imported.get(file);
      expect(local, `${file} is not imported by bin.ts`).toBeTruthy();
      expect(spread.has(local!), `${file} is not spread into COMMANDS`).toBe(true);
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

/**
 * The text of every string in a file, from the syntax tree (so a path mentioned in a comment is not code):
 * plain strings whole, template strings as the literal pieces between their `${…}`.
 */
function stringPieces(file: string): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) out.push(n.text);
    else if (ts.isTemplateExpression(n)) out.push(n.head.text, ...n.templateSpans.map((sp) => sp.literal.text));
    ts.forEachChild(n, visit);
  };
  visit(parse(file));
  return out;
}

/** Names of the functions, constants, classes and enums a file exports (not its types), however it spells the export. */
function exportedValues(file: string): string[] {
  const exported = (n: ts.Node) => ts.canHaveModifiers(n) && ts.getModifiers(n)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  return parse(file).statements.flatMap((st) => {
    // export { a, b as c }  (a re-export `export { a } from './x.js'` belongs to x)
    if (ts.isExportDeclaration(st) && !st.moduleSpecifier && !st.isTypeOnly && st.exportClause && ts.isNamedExports(st.exportClause)) {
      return st.exportClause.elements.filter((e) => !e.isTypeOnly).map((e) => e.name.text);
    }
    if (!exported(st)) return [];
    if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) && st.name) return [st.name.text];
    if (ts.isVariableStatement(st)) {
      const names = (b: ts.BindingName): string[] => (ts.isIdentifier(b) ? [b.text] : b.elements.flatMap((e) => (ts.isOmittedExpression(e) ? [] : names(e.name))));
      return st.declarationList.declarations.flatMap((d) => names(d.name));
    }
    return [];
  });
}

/** Every identifier a file uses, from the syntax tree: a name in a comment or a string is not a use. */
function identifiers(file: string): Set<string> {
  const out = new Set<string>();
  const visit = (n: ts.Node): void => { if (ts.isIdentifier(n)) out.add(n.text); ts.forEachChild(n, visit); };
  visit(parse(file));
  return out;
}

describe('module interfaces stay as small as their users need', () => {
  it('no function, constant or class is exported without a user in another file', () => {
    /**
     * `export` is a promise to other modules. A helper only its own file uses is an
     * implementation detail: leave it unexported, so it can change freely. (Types are exempt — a
     * function's option and result types are part of its signature. `lib/` is ported code, kept as is.)
     * An entry here needs a reason.
     */
    const ALLOWED = new Set<string>([
      // Part of @zhiwo/server's documented interface (packages/server/README.md).
      'packages/server/src/mcp.ts: SERVER_INSTRUCTIONS',
    ]);
    const tests = PACKAGES.flatMap((pkg) => (readdirSync(join(ROOT, 'packages', pkg, 'src'), { recursive: true }) as string[])
      .filter((f) => /\.test\.\w+$/.test(f)).map((f) => posix(join('packages', pkg, 'src', f))));
    const scripts = readdirSync(join(ROOT, 'scripts'), { withFileTypes: true }).filter((e) => e.isFile()).map((e) => `scripts/${e.name}`);
    const users = [...ALL, ...tests, ...scripts].map((f) => ({ f, names: identifiers(f) }));
    const orphans = ALL
      .filter((f) => !f.endsWith('/index.ts') && !f.includes('/lib/'))
      .flatMap((f) => exportedValues(f).map((name) => ({ f, name })))
      .filter(({ f, name }) => !users.some((o) => o.f !== f && o.names.has(name)))
      .map(({ f, name }) => `${f}: ${name}`);
    // An entry that has gained a user is stale: it would hide the export becoming an orphan again.
    expect([...ALLOWED].filter((x) => !orphans.includes(x))).toEqual([]);
    expect(orphans.filter((x) => !ALLOWED.has(x))).toEqual([]);
  });
});

describe('the public surface of @zhiwo/core', () => {
  const index = parse('packages/core/src/index.ts');

  it('is an explicit list: no `export *` of values', () => {
    const stars = index.statements.filter((st) => ts.isExportDeclaration(st) && !st.isTypeOnly && !st.exportClause);
    expect(stars.map((st) => st.getText())).toEqual([]);
  });

  it('lists a function, constant or class only while another package or a script uses it', () => {
    /** Public on purpose although nothing in this repo calls it yet. An entry needs a reason. */
    const ALLOWED = new Set<string>([]);
    const listed = index.statements.flatMap((st) => (
      ts.isExportDeclaration(st) && !st.isTypeOnly && st.exportClause && ts.isNamedExports(st.exportClause)
        ? st.exportClause.elements.filter((e) => !e.isTypeOnly).map((e) => e.name.text) : []));
    expect(listed.length).toBeGreaterThan(50);
    const consumers = [
      ...(['server', 'cli', 'dsh-plugin', 'app-api', 'desktop'] as const).flatMap((pkg) => (readdirSync(join(ROOT, 'packages', pkg, 'src'), { recursive: true }) as string[])
        .filter((f) => /\.(ts|mts|cts|tsx)$/.test(f)).map((f) => posix(join('packages', pkg, 'src', f)))),
      ...readdirSync(join(ROOT, 'scripts'), { withFileTypes: true }).filter((e) => e.isFile()).map((e) => `scripts/${e.name}`),
    ].map(identifiers);
    expect(listed.filter((name) => !ALLOWED.has(name) && !consumers.some((ids) => ids.has(name)))).toEqual([]);
  });
});

describe('the MCP server', () => {
  const groups = sources('server').filter((f) => f.includes('/tools/') && !f.endsWith('/context.ts'));

  it('registers tools only in the tool groups, and mcp.ts wires every group', () => {
    const registering = sources('server').filter((f) => /registerTool\(/.test(read(f)));
    expect(registering.filter((f) => !groups.includes(f))).toEqual([]);
    const wired = imports('packages/server/src/mcp.ts').map((s) => resolveRelative('packages/server/src/mcp.ts', s));
    expect(groups.filter((g) => !wired.includes(g))).toEqual([]);
  });

  it('tool groups do not import each other', () => {
    const bad = groups.flatMap((f) => imports(f)
      .filter((s) => s.startsWith('.') && groups.includes(resolveRelative(f, s)))
      .map((s) => `${f} → ${s}`));
    expect(bad).toEqual([]);
  });
});

describe('documentation is the contract', () => {
  const reference = read('docs/reference.md');

  it('every environment variable the code reads is documented in docs/reference.md', () => {
    const UNDOCUMENTED_ON_PURPOSE = new Set<string>([]);
    const read_ = new Set(ALL.flatMap((f) => [...read(f).matchAll(/process\.env\.([A-Z][A-Z0-9_]+)|\benv\('([A-Z][A-Z0-9_]+)'\)|\b(ZHIWO_[A-Z0-9_]*[A-Z0-9])\b/g)]
      .map((m) => m[1] ?? m[2] ?? m[3]!)));
    const missing = [...read_].filter((v) => !UNDOCUMENTED_ON_PURPOSE.has(v) && !reference.includes(v)).sort();
    expect(missing).toEqual([]);
  });

  it('every MCP tool is documented in docs/reference.md', () => {
    const tools = sources('server').flatMap((f) => [...read(f).matchAll(/registerTool\('([a-z_]+)'/g)].map((m) => m[1]!));
    expect(tools.length).toBeGreaterThan(10);
    expect(tools.filter((t) => !reference.includes(`\`${t}\``))).toEqual([]);
  });
});
