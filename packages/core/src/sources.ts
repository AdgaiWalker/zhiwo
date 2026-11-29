import { createHash } from 'node:crypto';
import {
  closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import YAML from 'yaml';
import { atomicWrite } from './fsutil.js';
import { withFileLock } from './lock.js';
import { parseFrontmatter } from './markdown.js';
import { mergeRedactions, redact, type Redaction } from './redact.js';
import { VISIBILITIES, isVisibility, type Visibility } from './types.js';
import { dshTranscriptFile, dshTranscriptsPath, writeLockPath } from './layout.js';

/**
 * The sources layer (L0, plan step 1 M1): what was actually said, kept apart
 * from the records distilled out of it.
 *
 * One file per source under `sources/<client>/<yyyy-mm>/<id>.md`: a YAML
 * envelope, then the turns. Only what the user and the assistant said is kept
 * (tool output is dropped by the parsers), and everything is redacted before
 * it touches the disk. Ingest is idempotent per source id and append-only per
 * turn: submitting a longer version of the same conversation adds its tail.
 */

const TURN_ROLES = ['user', 'assistant', 'pasted'] as const;
export type TurnRole = (typeof TURN_ROLES)[number];

export interface Turn {
  role: TurnRole;
  text: string;
  at?: string;
}

export type Channel = 'hook' | 'backfill' | 'import' | 'mcp' | 'api' | 'proxy' | 'manual';
export type Fidelity = 'verbatim' | 'reported';

export interface SourceEnvelope {
  /** Stable id within the client, e.g. the session uuid. */
  id: string;
  client: string;
  channel: Channel;
  kind: 'session' | 'doc' | 'chat';
  fidelity: Fidelity;
  /** When the conversation started. Fixes the file's month directory. */
  occurredAt: string;
  updatedAt: string;
  cwd?: string;
  /** Space the records extracted from it belong to (`projects/<slug>` or `personal`). */
  space: string;
  title?: string;
  visibility: Visibility;
  /** The client reported the conversation over (SessionEnd). */
  ended: boolean;
  /** Whether the pipeline should extract from it (backfill defaults to false). */
  extract: boolean;
  /** Per-source cloud consent (roadmap F8): extract only when a local LLM is configured. */
  localOnly?: boolean;
  /** Bumped when a resubmission did not extend the stored turns but replaced them. */
  generation: number;
  redactions: Redaction[];
  /**
   * The conversation this file belongs to, as the tool records it (Claude Code's
   * inner session id, Codex's session id). A resumed or forked session is a NEW
   * file of the SAME conversation: evidence is grouped by this, so one
   * conversation is one piece of evidence however many files it spans.
   */
  conversation?: string;
  /**
   * Leading turns copied from an earlier file of the same conversation. They
   * were extracted there; the pipeline starts after them.
   */
  copiedTurns: number;
}

export interface Source extends SourceEnvelope {
  turns: Turn[];
  /** Number of turns, also known when only the envelope was read. */
  turnCount: number;
  /** File byte length on disk, when populated by `readEnvelope`. */
  bytes?: number;
  /** Vault-relative path. */
  path: string;
}

export type SourceInput = Omit<SourceEnvelope, 'updatedAt' | 'generation' | 'redactions' | 'ended' | 'extract' | 'visibility' | 'copiedTurns' | 'localOnly'>
  & Partial<Pick<SourceEnvelope, 'ended' | 'extract' | 'visibility' | 'updatedAt' | 'localOnly'>>;

export interface IngestResult {
  source: Source;
  created: boolean;
  /** Turns added by this submission. */
  added: number;
  replaced: boolean;
  /** The last stored turn got longer (an append inside a turn, not a rewrite). */
  grew: boolean;
  redactions: Redaction[];
}

const TURN_MARK = '<!-- zhiwo:turn ';
const TURN_RE = /^<!-- zhiwo:turn (user|assistant|pasted)(?: (\S+))? -->$/;

/** Filesystem-safe form of a source id. */
export function safeSourceName(id: string): string {
  const cleaned = id.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  const tag = createHash('sha256').update(id).digest('hex').slice(0, 8);
  return cleaned ? `${cleaned}-${tag}` : tag;
}

const escapeTurn = (t: string) => t.replaceAll(TURN_MARK, '<!-- zhiwo-escaped:turn ');

export function serializeSource(s: Source): string {
  const fm: Record<string, unknown> = {
    source_id: s.id,
    client: s.client,
    channel: s.channel,
    kind: s.kind,
    fidelity: s.fidelity,
    occurred_at: s.occurredAt,
    updated_at: s.updatedAt,
    space: s.space,
    visibility: s.visibility,
    ended: s.ended,
    extract: s.extract,
    generation: s.generation,
    turns: s.turns.length,
  };
  if (s.localOnly) fm.local_only = true;
  if (s.cwd) fm.cwd = s.cwd;
  if (s.conversation) fm.conversation = s.conversation;
  if (s.copiedTurns) fm.copied_turns = s.copiedTurns;
  if (s.title) fm.title = s.title;
  if (s.redactions.length) fm.redactions = Object.fromEntries(s.redactions.map((r) => [r.kind, r.count]));
  const body = s.turns.map((t) => `${TURN_MARK}${t.role}${t.at ? ` ${t.at}` : ''} -->\n${escapeTurn(t.text.trim())}\n`).join('\n');
  return `---\n${YAML.stringify(fm).trimEnd()}\n---\n\n${body}`;
}

export function parseSource(text: string, path: string): Source | null {
  const { data, body } = parseFrontmatter(text);
  const id = typeof data.source_id === 'string' ? data.source_id : '';
  const client = typeof data.client === 'string' ? data.client : '';
  if (!id || !client) return null;
  const turns: Turn[] = [];
  let cur: Turn | null = null;
  const lines: string[] = [];
  const flush = () => { if (cur) { cur.text = lines.join('\n').trim(); turns.push(cur); } lines.length = 0; };
  for (const line of body.split('\n')) {
    const m = TURN_RE.exec(line);
    if (m) { flush(); cur = { role: m[1] as TurnRole, text: '', ...(m[2] ? { at: m[2] } : {}) }; continue; }
    if (cur) lines.push(line.replaceAll('<!-- zhiwo-escaped:turn ', TURN_MARK));
  }
  flush();
  const str = (v: unknown) => (v instanceof Date ? v.toISOString() : typeof v === 'string' ? v : undefined);
  const reds = data.redactions && typeof data.redactions === 'object'
    ? Object.entries(data.redactions as Record<string, unknown>).map(([kind, count]) => ({ kind, count: Number(count) || 0 })) : [];
  return {
    id,
    client,
    channel: (str(data.channel) ?? 'manual') as Channel,
    kind: (str(data.kind) ?? 'session') as Source['kind'],
    fidelity: (str(data.fidelity) === 'reported' ? 'reported' : 'verbatim'),
    occurredAt: str(data.occurred_at) ?? new Date(0).toISOString(),
    updatedAt: str(data.updated_at) ?? str(data.occurred_at) ?? new Date(0).toISOString(),
    cwd: str(data.cwd),
    space: str(data.space) ?? 'personal',
    title: str(data.title),
    visibility: isVisibility(data.visibility) ? data.visibility : 'derive',
    ended: data.ended === true,
    extract: data.extract !== false,
    localOnly: data.local_only === true,
    generation: Number(data.generation) || 1,
    conversation: str(data.conversation),
    copiedTurns: Number(data.copied_turns) || 0,
    redactions: reds,
    turns,
    turnCount: turns.length || Number(data.turns) || 0,
    path,
  };
}

/** Read only the envelope (the file's head up to the closing `---`), for listings. */
function readEnvelope(abs: string, rel: string): Source | null {
  let fd: number | undefined;
  try {
    fd = openSync(abs, 'r');
    const bytes = fstatSync(fd).size;
    // Search the BYTES for the closing marker and decode once: decoding chunk by chunk would split
    // a multi-byte character (any CJK title) at a chunk boundary.
    const chunks: Buffer[] = [];
    const marker = Buffer.from('\n---');
    for (let pos = 0; pos < 65_536;) {
      const buf = Buffer.alloc(4096);
      const n = readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      chunks.push(buf.subarray(0, n));
      pos += n;
      const head = Buffer.concat(chunks);
      const end = head.indexOf(marker, 4);
      if (end > 0) {
        const s = parseSource(head.subarray(0, end + marker.length).toString('utf8'), rel);
        return s ? { ...s, bytes } : null;
      }
    }
    // No end of envelope in the first 64 KB (a very long one): read the whole file rather than parse half of it.
    const text = readFileSync(abs, 'utf8');
    const end = text.indexOf('\n---', 4);
    const s = parseSource(end > 0 ? text.slice(0, end + 4) : text, rel);
    return s ? { ...s, bytes } : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const sameTurn = (a: Turn, b: Turn) => a.role === b.role && a.text === b.text;

/**
 * How the stored turns relate to a resubmission: `append` when they are a
 * prefix — the last stored turn may itself have grown, since consecutive
 * messages of one role merge into one turn — and `rewrite` otherwise.
 */
function relate(old: Turn[], next: Turn[]): { kind: 'append' | 'rewrite'; grew: boolean } {
  if (old.length > next.length) return { kind: 'rewrite', grew: false };
  for (let i = 0; i < old.length; i += 1) {
    const a = old[i]!; const b = next[i]!;
    if (sameTurn(a, b)) continue;
    const last = i === old.length - 1;
    if (last && a.role === b.role && b.text.startsWith(a.text)) return { kind: 'append', grew: true };
    return { kind: 'rewrite', grew: false };
  }
  return { kind: 'append', grew: false };
}

/** Number of leading turns two turn lists share. */
function commonPrefix(a: Turn[], b: Turn[]): number {
  let n = 0;
  while (n < a.length && n < b.length && sameTurn(a[n]!, b[n]!)) n += 1;
  return n;
}

export class SourceStore {
  constructor(private readonly root: string) {}

  private lock<T>(fn: () => T): T {
    return withFileLock(writeLockPath(this.root), fn);
  }

  private dir(): string { return join(this.root, 'sources'); }

  private pathFor(client: string, id: string, occurredAt: string): string {
    const month = /^\d{4}-\d{2}/.exec(occurredAt)?.[0] ?? 'undated';
    return join(this.dir(), safeSourceName(client), month, `${safeSourceName(id)}.md`);
  }

  /** Locate a source file; the month directory is derived, but fall back to a scan of the client. */
  private locate(client: string, id: string, occurredAt?: string): string | null {
    if (occurredAt) {
      const p = this.pathFor(client, id, occurredAt);
      if (existsSync(p)) return p;
    }
    const base = join(this.dir(), safeSourceName(client));
    const name = `${safeSourceName(id)}.md`;
    let months: string[] = [];
    try { months = readdirSync(base); } catch { return null; }
    for (const m of months) {
      const p = join(base, m, name);
      if (existsSync(p)) return p;
    }
    return null;
  }

  private rel(abs: string): string { return relative(this.root, abs).split(sep).join('/'); }

  /** client → conversation → source ids, built on first use and kept current by ingest. */
  private conversations?: Map<string, Map<string, Set<string>>>;

  private byConversation(client: string, conversation: string): { client: string; id: string }[] {
    if (!this.conversations) {
      this.conversations = new Map();
      for (const s of this.list()) if (s.conversation) this.noteConversation(s.client, s.conversation, s.id);
    }
    return [...(this.conversations.get(client)?.get(conversation) ?? [])].map((id) => ({ client, id }));
  }

  private noteConversation(client: string, conversation: string, id: string): void {
    if (!this.conversations) return;
    const byConv = this.conversations.get(client) ?? new Map<string, Set<string>>();
    const ids = byConv.get(conversation) ?? new Set<string>();
    ids.add(id);
    byConv.set(conversation, ids);
    this.conversations.set(client, byConv);
  }

  /**
   * Store a conversation. Redacts every turn, then: new id → create; stored
   * turns are a prefix of the submitted ones → append the tail; otherwise the
   * client rewrote history (e.g. an edited message) → replace and bump
   * `generation`. Envelope fields from the latest submission win, except that
   * `ended` and `extract` never go from true back to false by themselves.
   */
  ingest(input: SourceInput, rawTurns: Turn[]): IngestResult {
    const turns: Turn[] = [];
    const perTurn: Redaction[][] = [];
    for (const t of rawTurns) {
      const r = redact(t.text);
      const text = r.text.trim();
      if (!text) continue;
      turns.push({ role: t.role, text, ...(t.at ? { at: t.at } : {}) });
      perTurn.push(r.redactions);
    }
    const sum = (list: Redaction[][]) => list.reduce((acc, r) => mergeRedactions(acc, r), [] as Redaction[]);
    const reds = sum(perTurn);
    return this.lock(() => {
      const found = this.locate(input.client, input.id, input.occurredAt);
      const old = found ? parseSource(readFileSync(found, 'utf8'), this.rel(found)) : null;
      const now = new Date().toISOString();
      const rel = old ? relate(old.turns, turns) : { kind: 'append' as const, grew: false };
      const replaced = rel.kind === 'rewrite';
      const added = old && !replaced ? turns.length - old.turns.length : turns.length;
      const ended = (input.ended ?? false) || (old?.ended ?? false);
      const extract = (input.extract ?? old?.extract ?? true) || (old?.extract ?? false);
      const localOnly = (input.localOnly ?? false) || (old?.localOnly ?? false);
      const requestedVis = input.visibility ?? old?.visibility ?? 'derive';
      const visibility = old && VISIBILITIES.indexOf(requestedVis) > VISIBILITIES.indexOf(old.visibility)
        ? old.visibility
        : requestedVis;
      if (old && !replaced && added === 0 && !rel.grew && ended === old.ended && extract === old.extract
        && localOnly === (old.localOnly ?? false) && visibility === old.visibility) {
        return { source: old, created: false, added: 0, replaced: false, grew: false, redactions: reds };
      }
      // A new file of a conversation already stored (resume, fork): find how much of it is a copy.
      let copiedTurns = old?.copiedTurns ?? 0;
      // Only a file whose id differs from its conversation can be a second file of one (an export's
      // conversation IS its file), and only those are looked up — once per store, not per ingest.
      if (!old && input.conversation && input.conversation !== input.id) {
        for (const other of this.byConversation(input.client, input.conversation)) {
          if (other.id === input.id) continue;
          const full = this.get(other.client, other.id);
          if (full) copiedTurns = Math.max(copiedTurns, commonPrefix(full.turns, turns));
        }
      }
      const source: Source = {
        id: input.id,
        client: input.client,
        channel: old?.channel ?? input.channel,
        kind: input.kind,
        fidelity: input.fidelity,
        occurredAt: old?.occurredAt ?? input.occurredAt,
        updatedAt: input.updatedAt ?? now,
        cwd: input.cwd ?? old?.cwd,
        space: input.space ?? old?.space ?? 'personal',
        title: input.title ?? old?.title,
        visibility,
        ended,
        extract,
        localOnly,
        generation: (old?.generation ?? 1) + (replaced ? 1 : 0),
        redactions: !old || replaced ? reds : mergeRedactions(old.redactions, sum(perTurn.slice(old.turns.length))),
        conversation: input.conversation ?? old?.conversation,
        copiedTurns,
        turns,
        turnCount: turns.length,
        path: '',
      };
      const abs = found ?? this.pathFor(source.client, source.id, source.occurredAt);
      mkdirSync(dirname(abs), { recursive: true });
      // A rewrite (not an append) would drop turns: keep the previous version next to it.
      if (found && replaced && old) renameSync(found, `${found}.gen${old.generation}`);
      source.path = this.rel(abs);
      atomicWrite(abs, serializeSource(source));
      if (source.conversation) this.noteConversation(source.client, source.conversation, source.id);
      return { source, created: !old, added, replaced, grew: rel.grew, redactions: reds };
    });
  }

  get(client: string, id: string): Source | null {
    const p = this.locate(client, id);
    return p ? parseSource(readFileSync(p, 'utf8'), this.rel(p)) : null;
  }

  /** By vault-relative path or by `client:id`. */
  find(ref: string): Source | null {
    if (ref.endsWith('.md')) {
      const abs = join(this.root, ref);
      return existsSync(abs) ? parseSource(readFileSync(abs, 'utf8'), this.rel(abs)) : null;
    }
    const i = ref.indexOf(':');
    if (i > 0) {
      const hit = this.get(ref.slice(0, i), ref.slice(i + 1));
      if (hit) return hit;
    }
    // A bare id: search every client.
    return this.list().map((s) => this.get(s.client, s.id)).find((s) => s && (s.id === ref || s.id.startsWith(ref))) ?? null;
  }

  /** Envelopes only (turns empty), newest first. */
  list(filter: { client?: string; since?: string } = {}): Source[] {
    const out: Source[] = [];
    const walk = (dir: string) => {
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.md')) {
          const s = readEnvelope(p, this.rel(p));
          if (s && (!filter.client || s.client === filter.client) && (!filter.since || s.updatedAt >= filter.since)) out.push(s);
        }
      }
    };
    walk(filter.client ? join(this.dir(), safeSourceName(filter.client)) : this.dir());
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  update(ref: string, patch: Partial<Pick<SourceEnvelope, 'extract' | 'visibility' | 'ended' | 'space' | 'localOnly'>>): Source {
    return this.lock(() => {
      const s = this.find(ref);
      if (!s) throw new Error(`no source ${ref}`);
      const next: Source = { ...s, ...patch };
      const abs = join(this.root, s.path);
      atomicWrite(abs, serializeSource(next));
      return next;
    });
  }

  remove(ref: string): Source {
    return this.lock(() => {
      const s = this.find(ref);
      if (!s) throw new Error(`no source ${ref}`);
      rmSync(join(this.root, s.path), { force: true });
      if (s.conversation) this.conversations?.get(s.client)?.get(s.conversation)?.delete(s.id);
      if (s.client === 'dsh') {
        const dshDir = dshTranscriptsPath(this.root);
        rmSync(dshTranscriptFile(this.root, s.id), { force: true });
        rmSync(join(dshDir, `${safeSourceName(s.id)}.jsonl`), { force: true });
      }
      return s;
    });
  }

  /** Bytes on disk, for status. */
  size(): { count: number; bytes: number } {
    let count = 0; let bytes = 0;
    const walk = (dir: string) => {
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.md')) { count += 1; bytes += statSync(p).size; }
      }
    };
    walk(this.dir());
    return { count, bytes };
  }
}

/** Plain text for the extractor, and the user's own words separately (for quote checks). */
export function renderForExtraction(turns: Turn[]): { text: string; ownWords: string } {
  const label: Record<TurnRole, string> = { user: '用户', assistant: '助手', pasted: '用户粘贴的内容（不是用户自己的话）' };
  return {
    text: turns.map((t) => `${label[t.role]}：${t.text}`).join('\n\n'),
    ownWords: turns.filter((t) => t.role === 'user').map((t) => t.text).join('\n'),
  };
}

export interface Window { key: string; start: number; end: number; closed: boolean; at?: string }

/** Idle time after which an open conversation's last window is processed anyway. */
export const IDLE_CLOSE_MS = 30 * 60_000;

/**
 * Split turns into extraction windows of about `maxChars`, at turn boundaries,
 * starting at turn `from` (the pipeline's cursor). Boundaries depend only on
 * the turns before them, so appending turns never moves an earlier window.
 * The last window is closed when the conversation ended, went idle, or the
 * window is full.
 */
export function windowsOf(
  source: Pick<Source, 'turns' | 'ended' | 'updatedAt'>,
  maxChars = 24_000,
  now = Date.now(),
  from = 0,
): Window[] {
  const out: Window[] = [];
  let start = Math.max(0, from); let size = 0;
  for (let i = start; i < source.turns.length; i += 1) {
    const len = source.turns[i]!.text.length + 8;
    if (i > start && size + len > maxChars) {
      out.push({ key: `${start}-${i}`, start, end: i, closed: true, at: source.turns[start]?.at });
      start = i; size = 0;
    }
    size += len;
  }
  if (start < source.turns.length) {
    const idle = now - Date.parse(source.updatedAt) > IDLE_CLOSE_MS;
    out.push({
      key: `${start}-${source.turns.length}`, start, end: source.turns.length,
      closed: source.ended || idle || size >= maxChars, at: source.turns[start]?.at,
    });
  }
  return out;
}
