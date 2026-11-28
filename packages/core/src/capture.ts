import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { resolveProject, slugify } from './project.js';
import { safeSourceName, type IngestResult } from './sources.js';
import {
  TRANSCRIPT_CLIENTS, findCodexSession, parseTranscript, type TranscriptClient,
} from './transcripts.js';
import type { Vault } from './vault.js';

/**
 * Session capture (plan step 1, M4).
 *
 * AI tools call hooks synchronously and time them out, while parsing a large
 * session and extracting from it takes seconds to minutes. So the hook only
 * writes a small request into `.zhiwo/queue/` and starts a background worker;
 * the worker drains the queue into the sources layer and runs the pipeline.
 * One request file per session, overwritten by each firing: a session that
 * fires `Stop` after every turn still costs one parse per worker pass.
 */

export interface CaptureRequest {
  client: TranscriptClient;
  sessionId: string;
  transcriptPath?: string;
  cwd?: string;
  /** `stop` (a turn finished), `compact` (before context compaction), `end` (session over). */
  event: 'stop' | 'compact' | 'end';
  at: string;
}

export interface CaptureConfig {
  enabled: boolean;
  /** Project slugs (`owner-repo`) never captured. */
  excludeProjects: string[];
}

export const DEFAULT_CAPTURE: CaptureConfig = { enabled: true, excludeProjects: [] };

const queueDir = (root: string) => join(root, '.zhiwo', 'queue');

export function isCaptureClient(v: unknown): v is TranscriptClient {
  return typeof v === 'string' && (TRANSCRIPT_CLIENTS as readonly string[]).includes(v);
}

/** Map a hook payload's event name to ours. */
export function captureEvent(name: unknown): CaptureRequest['event'] {
  const n = String(name ?? '').toLowerCase();
  if (n.includes('end')) return 'end';
  if (n.includes('compact')) return 'compact';
  return 'stop';
}

/** Write (or overwrite) the request for one session. Cheap: this runs inside the hook. */
export function enqueueCapture(root: string, req: CaptureRequest): string {
  const dir = queueDir(root);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${req.client}-${safeSourceName(req.sessionId)}.json`);
  // Once a session has ended, a late `stop` must not reopen it.
  let event = req.event;
  try {
    const prev = JSON.parse(readFileSync(file, 'utf8')) as CaptureRequest;
    if (prev.event === 'end') event = 'end';
  } catch { /* first request for this session */ }
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...req, event }), 'utf8');
  renameSync(tmp, file);
  return file;
}

export function pendingCaptures(root: string): string[] {
  try {
    return readdirSync(queueDir(root)).filter((f) => f.endsWith('.json')).map((f) => join(queueDir(root), f));
  } catch {
    return [];
  }
}

/** The space a session's records go to: its git project, else personal. */
export function spaceForCwd(cwd: string | undefined): string {
  if (!cwd) return 'personal';
  if (existsSync(cwd)) {
    const p = resolveProject(cwd);
    return p ? p.space : 'personal';
  }
  // The directory is gone (an old session): fall back to its name, as a project only if it looks like one.
  const slug = slugify(basename(cwd));
  return slug && slug !== slugify(basename(process.env.HOME ?? '')) ? `projects/${slug}` : 'personal';
}

export interface DrainResult {
  ingested: IngestResult[];
  skipped: { request: string; reason: string }[];
}

/**
 * Turn queued requests into sources. A request is removed only if it did not
 * change while it was being processed (a hook may fire again meanwhile).
 */
export async function drainCaptureQueue(vault: Vault, opts: { home?: string } = {}): Promise<DrainResult> {
  const out: DrainResult = { ingested: [], skipped: [] };
  const cfg = vault.captureConfig();
  for (const file of pendingCaptures(vault.root)) {
    let raw: string;
    try { raw = readFileSync(file, 'utf8'); } catch { continue; }
    const done = () => {
      try { if (readFileSync(file, 'utf8') === raw) rmSync(file, { force: true }); } catch { /* already gone */ }
    };
    let req: CaptureRequest;
    try { req = JSON.parse(raw) as CaptureRequest; } catch { out.skipped.push({ request: file, reason: 'unreadable' }); rmSync(file, { force: true }); continue; }
    const space = spaceForCwd(req.cwd);
    const slug = space.startsWith('projects/') ? space.slice('projects/'.length) : '';
    if (!cfg.enabled || (slug && cfg.excludeProjects.includes(slug))) {
      out.skipped.push({ request: file, reason: !cfg.enabled ? 'capture off' : `project ${slug} excluded` });
      done();
      continue;
    }
    const path = req.transcriptPath && existsSync(req.transcriptPath) ? req.transcriptPath
      : req.client === 'codex' ? findCodexSession(req.sessionId, opts.home) : null;
    if (!path) { out.skipped.push({ request: file, reason: 'session file not found' }); done(); continue; }
    try {
      // eslint-disable-next-line no-await-in-loop
      const s = await parseTranscript(req.client, path);
      if (!s.turns.length) { done(); continue; }
      const r = vault.sources.ingest({
        id: s.sessionId || req.sessionId,
        client: req.client,
        channel: 'hook',
        kind: 'session',
        fidelity: 'verbatim',
        occurredAt: s.startedAt,
        updatedAt: s.updatedAt,
        cwd: s.cwd ?? req.cwd,
        space,
        ended: req.event === 'end',
      }, s.turns);
      if (r.created || r.added || r.replaced) {
        vault.activity({
          action: 'capture', actor: `capture:${req.client}`, via: 'hook',
          detail: `${req.client}:${r.source.id} ${r.created ? '新会话' : `+${r.added} 轮`}${r.redactions.length ? `，隐去 ${r.redactions.reduce((n, x) => n + x.count, 0)} 处` : ''}`,
        });
      }
      out.ingested.push(r);
      done();
    } catch (err) {
      out.skipped.push({ request: file, reason: (err as Error).message.slice(0, 200) });
    }
  }
  return out;
}
