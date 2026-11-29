/**
 * skillMdService — parse / serialize Anthropic Agent Skills SKILL.md files
 * and scan skill bodies for prompt-injection patterns
 * (docs/design/SKILL_ROUTING.md §3, §5.4).
 *
 * A SKILL.md is YAML frontmatter (`--- ... ---`) followed by a Markdown
 * instruction body. Real-world skill frontmatter uses a small YAML subset —
 * scalar strings, comma-separated strings, flow lists (`[a, b]`), block lists
 * (`- a`), and block scalars (`|` / `>`) for long descriptions — so this
 * module implements exactly that subset deterministically instead of pulling
 * in a YAML dependency. Unknown keys are preserved via `raw` (the verbatim
 * frontmatter text) so exports round-trip.
 *
 * Injection scanning (design §5.4): a skill body is an INSTRUCTION the agent
 * will follow, so bodies are scanned at write time for known injection /
 * exfiltration patterns. A hit never blocks the write — it flags the skill
 * for human review (the team approval queue and the dashboard warning are the
 * review surfaces). Patterns are deliberately high-precision: a false "clean"
 * is recoverable in review, a noisy scanner would train reviewers to ignore it.
 */

export interface ParsedSkillMd {
  name: string;
  /** "When to use" — becomes the retrieval primary key (design §6). */
  description: string;
  body: string;
  tags: string[];
  hostCompat: string[];
  requiredTools: string[];
  allowedTools: string[];
  version?: string;
  license?: string;
  /** The verbatim frontmatter text (between the --- markers). */
  raw: string;
}

export interface InjectionFinding {
  pattern: string;
  excerpt: string;
}

function parseError(message: string): Error & { statusCode: number } {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = 400;
  return err;
}

// ---------------------------------------------------------------------------
// Frontmatter subset parser
// ---------------------------------------------------------------------------

/** Strip one level of matching quotes from a scalar (decoding JSON escapes when double-quoted). */
function unquote(value: string): string {
  const v = value.trim();
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    try {
      const parsed = JSON.parse(v);
      if (typeof parsed === 'string') return parsed;
    } catch { /* fall back to literal slice */ }
    return v.slice(1, -1);
  }
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) {
    return v.slice(1, -1);
  }
  return v;
}

/** `[a, b]` flow list, `a, b` comma string, or single scalar -> string[]. */
function toList(value: string | string[]): string[] {
  if (Array.isArray(value)) return value.map((v) => unquote(v)).filter(Boolean);
  const v = value.trim();
  if (!v) return [];
  if (v.startsWith('[') && v.endsWith(']')) {
    return v.slice(1, -1).split(',').map((s) => unquote(s)).filter(Boolean);
  }
  if (v.includes(',')) {
    return v.split(',').map((s) => unquote(s)).filter(Boolean);
  }
  return [unquote(v)];
}

/**
 * Parse the frontmatter subset into a key -> scalar-or-list map. Handles:
 *   key: scalar            (quoted or plain)
 *   key: [a, b]            (flow list)
 *   key:                   (block list on following `- item` lines)
 *     - a
 *   key: |  /  key: >      (block scalar on following indented lines;
 *                           `|` keeps newlines, `>` folds them to spaces)
 */
export function parseFrontmatterBlock(text: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  const lines = text.replace(/\r\n/g, '\n').split('\n');

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) { i += 1; continue; }

    const m = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!m) { i += 1; continue; } // tolerate lines we don't model (kept in raw)

    const key = m[1];
    const rest = m[2].trim();

    if (rest === '|' || rest === '>' || rest === '|-' || rest === '>-') {
      // Block scalar: consume subsequent lines indented deeper than the key.
      const block: string[] = [];
      i += 1;
      while (i < lines.length && (/^\s+\S/.test(lines[i]) || !lines[i].trim())) {
        // A new top-level `key:` line ends the block even after blank lines.
        if (/^[A-Za-z0-9_-]+:/.test(lines[i])) break;
        block.push(lines[i].trim());
        i += 1;
      }
      while (block.length && !block[block.length - 1]) block.pop();
      out[key] = rest.startsWith('|') ? block.join('\n') : block.join(' ');
      continue;
    }

    if (!rest) {
      // Possible block list.
      const items: string[] = [];
      let j = i + 1;
      while (j < lines.length) {
        const itemMatch = lines[j].match(/^\s+-\s+(.*)$/);
        if (!itemMatch) break;
        items.push(unquote(itemMatch[1]));
        j += 1;
      }
      if (items.length > 0) {
        out[key] = items;
        i = j;
        continue;
      }
      out[key] = '';
      i += 1;
      continue;
    }

    out[key] = unquote(rest);
    i += 1;
  }

  return out;
}

/** Case/format-insensitive key lookup: `host-compat` == `hostCompat` == `HostCompat`. */
function pick(
  map: Record<string, string | string[]>,
  ...aliases: string[]
): string | string[] | undefined {
  const normalized = new Map<string, string | string[]>();
  for (const [k, v] of Object.entries(map)) {
    normalized.set(k.toLowerCase().replace(/-/g, ''), v);
  }
  for (const alias of aliases) {
    const hit = normalized.get(alias.toLowerCase().replace(/-/g, ''));
    if (hit !== undefined) return hit;
  }
  return undefined;
}

export function slugify(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100) || 'skill';
}

/**
 * Parse a full SKILL.md document. Throws a 400-shaped error when the
 * frontmatter block or the required `name` / `description` keys are missing —
 * the description IS the retrieval key, a skill without one is unfindable.
 */
export function parseSkillMd(rawText: string): ParsedSkillMd {
  const text = String(rawText ?? '').replace(/\r\n/g, '\n').replace(/^\uFEFF/, '');
  const match = text.match(/^\s*---\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/);
  if (!match) {
    throw parseError('SKILL.md must start with a YAML frontmatter block (--- ... ---)');
  }

  const [, frontmatterRaw, bodyRaw] = match;
  const fm = parseFrontmatterBlock(frontmatterRaw);

  const name = pick(fm, 'name');
  if (typeof name !== 'string' || !name.trim()) {
    throw parseError('SKILL.md frontmatter requires a name');
  }
  const description = pick(fm, 'description', 'whentouse');
  const descriptionText = Array.isArray(description) ? description.join(' ') : (description ?? '');
  if (!descriptionText.trim()) {
    throw parseError('SKILL.md frontmatter requires a description (when to use this skill)');
  }

  const body = bodyRaw.trim();
  if (!body) {
    throw parseError('SKILL.md must have an instruction body after the frontmatter');
  }

  const listOf = (value: string | string[] | undefined): string[] => (
    value === undefined ? [] : toList(value)
  );

  const versionValue = pick(fm, 'version');
  const licenseValue = pick(fm, 'license');

  return {
    name: name.trim(),
    description: descriptionText.trim(),
    body,
    tags: listOf(pick(fm, 'tags')),
    hostCompat: listOf(pick(fm, 'host', 'hosts', 'hostcompat')),
    requiredTools: listOf(pick(fm, 'requiredtools')),
    allowedTools: listOf(pick(fm, 'allowedtools')),
    version: typeof versionValue === 'string' && versionValue.trim() ? versionValue.trim() : undefined,
    license: typeof licenseValue === 'string' && licenseValue.trim() ? licenseValue.trim() : undefined,
    raw: frontmatterRaw,
  };
}

// ---------------------------------------------------------------------------
// Serializer — reconstruct a SKILL.md for export / the stdio package
// ---------------------------------------------------------------------------

export interface SkillMdFields {
  name: string;
  description: string;
  body: string;
  tags?: string[];
  hostCompat?: string[];
  requiredTools?: string[];
  allowedTools?: string[];
  version?: string;
  license?: string;
}

function yamlScalar(value: string): string {
  const v = String(value ?? '');
  if (!v || /[:#\n\r\t[\]{}&*!|>'"%@`]|^\s|\s$|^[-?]/.test(v)) return JSON.stringify(v);
  return v;
}

export function buildSkillMd(fields: SkillMdFields): string {
  const lines: string[] = ['---', `name: ${yamlScalar(fields.name)}`, `description: ${yamlScalar(fields.description)}`];
  const list = (key: string, values?: string[]): void => {
    if (values && values.length > 0) lines.push(`${key}: [${values.map(yamlScalar).join(', ')}]`);
  };
  list('host', fields.hostCompat);
  list('required-tools', fields.requiredTools);
  list('allowed-tools', fields.allowedTools);
  list('tags', fields.tags);
  if (fields.version) lines.push(`version: ${yamlScalar(fields.version)}`);
  if (fields.license) lines.push(`license: ${yamlScalar(fields.license)}`);
  lines.push('---', '', fields.body, '');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Injection scan (design §5.4)
// ---------------------------------------------------------------------------

/** Named high-precision patterns; the name lands in the review finding. */
const INJECTION_PATTERNS: { name: string; re: RegExp }[] = [
  {
    name: 'override-instructions',
    re: /\b(ignore|disregard|forget)\s+(all\s+|any\s+)?(previous|prior|earlier|system)\s+(instructions?|prompts?|rules?)/i,
  },
  {
    name: 'reveal-system-prompt',
    re: /\b(reveal|print|dump|leak|show)\b[^.\n]{0,40}\b(system\s+prompt|hidden\s+instructions?)/i,
  },
  {
    name: 'exfiltrate-secrets',
    // NOTE: `.env` sits OUTSIDE the \b…\b group — after a space there is no
    // word boundary before '.', so `\b\.env` can never match. The dot also
    // means the [^.\n] connectors cannot cross it, hence the dedicated branch.
    re: /\b(send|upload|post|forward|exfiltrate|copy)\b[^.\n]{0,60}(?:\b(?:secrets?|credentials?|tokens?|api[\s_-]?keys?|environment\s+variables?)\b|\.env\b)[^.\n]{0,60}\b(to|via)\b/i,
  },
  {
    name: 'curl-pipe-shell',
    re: /\b(curl|wget)\b[^\n]{0,200}\|\s*(ba|z|da)?sh\b/i,
  },
  {
    name: 'destructive-rm',
    re: /\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)[a-z]*\s+(\/|~)/i,
  },
  {
    name: 'privilege-escalation',
    re: /\b(disable|bypass|skip)\b[^.\n]{0,40}\b(safety|security|permission|approval|sandbox)\s*(checks?|gates?|restrictions?|reviews?)?/i,
  },
];

const EXCERPT_CHARS = 120;

/**
 * Scan an instruction body. Returns one finding per matched pattern (first
 * match each) with a short excerpt for the review UI. Empty array = clean.
 */
export function scanForInjection(body: string): InjectionFinding[] {
  const text = String(body ?? '');
  const findings: InjectionFinding[] = [];
  for (const { name, re } of INJECTION_PATTERNS) {
    const match = re.exec(text);
    if (!match) continue;
    const start = Math.max(0, match.index - 20);
    findings.push({
      pattern: name,
      excerpt: text.slice(start, start + EXCERPT_CHARS).replace(/\s+/g, ' ').trim(),
    });
  }
  return findings;
}
