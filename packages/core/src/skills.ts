import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { scanMemoryText } from './guard.js';
import { buildSkillMd, parseSkillMd, slugify, type ParsedSkillMd } from './lib/skillMd.js';
import { withFileLock } from './lock.js';
import type { Vault } from './vault.js';
import { writeLockPath } from './layout.js';

/**
 * The skill library (roadmap C1): how the user does things, as Agent Skills
 * (`SKILL.md`: frontmatter with name + description, then instructions).
 *
 * Skills are the deliberate inverse of memories: a memory is data, a skill is
 * an INSTRUCTION an agent will follow. So the gate is unconditional:
 *
 *  - `skills/<slug>/SKILL.md` — active, findable and loadable by any client
 *    that may read.
 *  - `skills/.proposed/<slug>/SKILL.md` — written by an AI. Never found,
 *    never loaded, until the user approves it (`zhiwo skill approve`). Trust
 *    level does not matter: even a trusted local tool only proposes.
 *
 * Every write is scanned for injection-shaped instructions and logged; a
 * replaced version is kept in `skills/<slug>/.history/`.
 */

export interface Skill extends ParsedSkillMd {
  slug: string;
  status: 'active' | 'proposed';
  /** Who proposed it (`agent:<client>`), for proposed skills. */
  proposedBy?: string;
  /** Injection-shaped lines found when it was written. */
  findings: { pattern: string; excerpt: string }[];
  path: string;
}

const META = '.zhiwo.json';

/**
 * A folder name for a name. ASCII names keep their readable slug; a name with
 * anything else (Chinese, say) gets a hash of the WHOLE name appended, so
 * 写周报 and 做汇报 never share a folder.
 */
export function nameSlug(name: string, fallback = 'x'): string {
  const ascii = slugify(name).replace(/^skill$/, '');
  // eslint-disable-next-line no-control-regex
  if (ascii && !/[^\x00-\x7f]/.test(name)) return ascii;
  return `${ascii || fallback}-${createHash('sha256').update(name.trim()).digest('hex').slice(0, 10)}`;
}

/** `host: claude` covers claude-code and claude-ai; an exact name still matches only itself. */
function hostMatches(declared: string, client: string): boolean {
  const d = declared.trim().toLowerCase();
  const c = client.trim().toLowerCase();
  return d === c || c.startsWith(`${d}-`) || d.split('-')[0] === c.split('-')[0] && !d.includes('-');
}

export class SkillStore {
  constructor(private readonly vault: Vault) {}

  private dir(status: Skill['status']): string {
    return status === 'active' ? join(this.vault.root, 'skills') : join(this.vault.root, 'skills', '.proposed');
  }

  private read(status: Skill['status'], slug: string): Skill | null {
    const path = join(this.dir(status), slug, 'SKILL.md');
    let text: string;
    try { text = readFileSync(path, 'utf8'); } catch { return null; }
    let parsed: ParsedSkillMd;
    try { parsed = parseSkillMd(text); } catch { return null; }
    let meta: { proposedBy?: string } = {};
    try { meta = JSON.parse(readFileSync(join(this.dir(status), slug, META), 'utf8')); } catch { /* none */ }
    return { ...parsed, slug, status, proposedBy: meta.proposedBy, findings: scanMemoryText(`${parsed.description}\n${parsed.body}`), path };
  }

  list(status: Skill['status'] | 'all' = 'active'): Skill[] {
    const out: Skill[] = [];
    for (const st of status === 'all' ? (['active', 'proposed'] as const) : [status]) {
      let names: string[] = [];
      try { names = readdirSync(this.dir(st)).filter((n) => !n.startsWith('.')); } catch { continue; }
      for (const n of names) { const s = this.read(st, n); if (s) out.push(s); }
    }
    return out.sort((a, b) => a.slug.localeCompare(b.slug));
  }

  get(name: string, status: Skill['status'] = 'active'): Skill | null {
    return this.read(status, nameSlug(name, 'skill')) ?? this.list(status).find((s) => s.name === name || s.slug === name) ?? null;
  }

  /**
   * Find active skills for a task. The description is the retrieval key: a
   * match there counts most; words, then (for Chinese) two-character pieces.
   */
  search(query: string, opts: { host?: string; limit?: number } = {}): (Skill & { score: number })[] {
    const words = query.toLowerCase().split(/[\s,，。.!！?？;；:：、"'“”()（）]+/).filter(Boolean);
    const pieces = words.flatMap((w) => (/[㐀-鿿]/.test(w) && w.length > 2
      ? Array.from({ length: w.length - 1 }, (_, i) => w.slice(i, i + 2)) : []));
    return this.list('active')
      .filter((s) => !opts.host || !s.hostCompat.length || s.hostCompat.some((h) => hostMatches(h, opts.host!)))
      .map((s) => {
        const desc = s.description.toLowerCase();
        const rest = `${s.name} ${s.tags.join(' ')} ${s.body.slice(0, 2000)}`.toLowerCase();
        let score = 0;
        for (const w of words) score += desc.includes(w) ? 3 : rest.includes(w) ? 1 : 0;
        for (const p of pieces) score += desc.includes(p) ? 1 : rest.includes(p) ? 0.3 : 0;
        return { ...s, score };
      })
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, opts.limit ?? 5);
  }

  /**
   * Save a skill. The user (`by: 'user'`) saves it active; anything else
   * proposes it. Returns the stored skill.
   */
  /** Every write holds the vault write lock (re-entrant): another process may be approving or proposing. */
  private locked<T>(fn: () => T): T { return withFileLock(writeLockPath(this.vault.root), fn); }

  save(text: string, by: string): Skill { return this.locked(() => this.saveUnlocked(text, by)); }

  private saveUnlocked(text: string, by: string): Skill {
    const parsed = parseSkillMd(text);
    const slug = nameSlug(parsed.name, 'skill');
    const status: Skill['status'] = by === 'user' ? 'active' : 'proposed';
    const findings = scanMemoryText(`${parsed.description}\n${parsed.body}`);
    const dir = join(this.dir(status), slug);
    const path = join(dir, 'SKILL.md');
    const md = buildSkillMd(parsed);
    this.keepHistory(status, slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, md);
    if (status === 'proposed') writeFileSync(join(dir, META), `${JSON.stringify({ proposedBy: by }, null, 2)}\n`);
    this.vault.activity({
      action: status === 'active' ? 'skill-save' : 'skill-propose',
      detail: `${slug}${findings.length ? `（像指令注入的写法：${findings.map((f) => f.pattern).join('、')}）` : ''}`,
      ...(findings.length ? { security: true } : {}),
    });
    return { ...parsed, slug, status, proposedBy: status === 'proposed' ? by : undefined, findings, path };
  }

  /** The user approves a proposed skill: it becomes active (replacing an active one of that name). */
  approve(name: string): Skill { return this.locked(() => this.approveUnlocked(name)); }

  private approveUnlocked(name: string): Skill {
    const s = this.get(name, 'proposed');
    if (!s) throw new Error(`没有待批准的技能 ${name}`);
    this.keepHistory('active', s.slug);
    const target = join(this.dir('active'), s.slug);
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'SKILL.md'), readFileSync(s.path, 'utf8'));
    rmSync(join(this.dir('proposed'), s.slug), { recursive: true, force: true });
    this.vault.activity({ action: 'skill-approve', detail: `${s.slug}${s.proposedBy ? `（${s.proposedBy} 提议）` : ''}`, security: true });
    return this.read('active', s.slug)!;
  }

  /** Remove a skill (active or proposed). The last version is kept in history. */
  remove(name: string, status: Skill['status'] = 'active'): void { this.locked(() => this.removeUnlocked(name, status)); }

  private removeUnlocked(name: string, status: Skill['status']): void {
    const s = this.get(name, status);
    if (!s) throw new Error(`没有技能 ${name}`);
    this.keepHistory(status, s.slug);
    const dir = join(this.dir(status), s.slug);
    if (status === 'active') {
      // Keep the history folder; drop the live file.
      rmSync(join(dir, 'SKILL.md'), { force: true });
    } else rmSync(dir, { recursive: true, force: true });
    this.vault.activity({ action: status === 'active' ? 'skill-remove' : 'skill-reject', detail: s.slug });
  }

  private keepHistory(status: Skill['status'], slug: string): void {
    const file = join(this.dir(status), slug, 'SKILL.md');
    if (!existsSync(file)) return;
    const hist = join(this.dir('active'), slug, '.history');
    mkdirSync(hist, { recursive: true });
    copyFileSync(file, join(hist, `${new Date().toISOString().replace(/[:.]/g, '-')}${status === 'proposed' ? '.proposed' : ''}.md`));
  }
}

/** Import a folder of skills (`<dir>/<name>/SKILL.md`, e.g. ~/.claude/skills) as the user's own. */
export function importSkillDir(vault: Vault, dir: string): Skill[] {
  const store = new SkillStore(vault);
  const out: Skill[] = [];
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return out; }
  for (const n of names) {
    const file = join(dir, n, 'SKILL.md');
    if (!existsSync(file)) continue;
    try { out.push(store.save(readFileSync(file, 'utf8'), 'user')); } catch { /* not a valid SKILL.md */ }
  }
  return out;
}
