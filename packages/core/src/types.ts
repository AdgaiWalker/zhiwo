/**
 * Facets of the self model plus the engineering kinds used in project spaces.
 * See docs/design.md §1.
 */
export const SELF_FACETS = ['voice', 'behavior', 'knowledge', 'thinking', 'preference', 'people'] as const;
export const WORK_KINDS = ['fact', 'decision', 'convention', 'note'] as const;
export const FACETS = [...SELF_FACETS, ...WORK_KINDS] as const;
export type Facet = (typeof FACETS)[number];

/**
 * vault   — archived only; never processed, never served
 * derive  — may be used to derive traits; never served verbatim
 * agents  — may be served to connected AI clients
 * public  — may appear in public exports
 */
export const VISIBILITIES = ['vault', 'derive', 'agents', 'public'] as const;
export type Visibility = (typeof VISIBILITIES)[number];
export const SERVABLE: ReadonlySet<Visibility> = new Set(['agents', 'public']);

export type Status = 'active' | 'superseded' | 'forgotten';

/** `personal`, `work`, or `projects/<slug>`. */
export type Space = string;

export interface Item {
  id: string;
  title: string;
  body: string;
  facet: Facet;
  space: Space;
  visibility: Visibility;
  status: Status;
  tags: string[];
  /** Who wrote it: `user`, `agent:<client>`, `import:<source>`. */
  source: string;
  confidence?: number;
  created: string;
  updated: string;
  validFrom?: string;
  validTo?: string;
  supersedes?: string;
  supersededBy?: string;
}

export interface ClientPolicy {
  /** Client name, recorded on receipts and as `agent:<name>` on writes. */
  name: string;
  /** Space prefixes this client may read; `*` = all. */
  spaces: string[];
  /** Facets this client may read; `*` = all. */
  facets: string[];
  /** Whether this client may write. */
  write: boolean;
}

export function isFacet(v: unknown): v is Facet {
  return typeof v === 'string' && (FACETS as readonly string[]).includes(v);
}

export function isVisibility(v: unknown): v is Visibility {
  return typeof v === 'string' && (VISIBILITIES as readonly string[]).includes(v);
}

export function isValidSpace(v: string): boolean {
  return v === 'personal' || v === 'work' || /^projects\/[a-z0-9][a-z0-9._-]{0,99}$/.test(v);
}
