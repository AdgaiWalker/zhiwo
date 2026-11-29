import { spaceForCwd } from './capture.js';
import { WINDOW_CHARS, estimateWindowTokens } from './pipeline.js';
import { redact } from './redact.js';
import { IDLE_CLOSE_MS, renderForExtraction, windowsOf, type IngestResult } from './sources.js';
import {
  findTranscripts, parseTranscript, type ParsedSession, type TranscriptClient,
} from './transcripts.js';
import type { Vault } from './vault.js';

/**
 * Backfill (plan step 1, M5): bring the session history already on disk into
 * the sources layer. Two separate decisions, on purpose:
 *
 *  1. Storing is cheap and local. `planBackfill` parses everything in range
 *     and reports what it found; `runBackfill` stores it.
 *  2. Extracting costs LLM tokens. Backfilled sources are PARKED (`extract:
 *     false`) unless asked otherwise, and the plan estimates the cost first.
 *
 * Default range: the last 30 days.
 */

export const DEFAULT_BACKFILL_DAYS = 30;

export interface BackfillOptions {
  clients: TranscriptClient[];
  /** Only sessions whose file changed after this time (ms). Default: 30 days ago. */
  since?: number;
  /** Only sessions whose working directory contains this text. */
  project?: string;
  /** Where `.claude` / `.codex` live (tests). */
  home?: string;
}

export interface PlannedSession {
  client: TranscriptClient;
  path: string;
  session: ParsedSession;
  space: string;
  windows: number;
  chars: number;
  redactions: number;
  tokens: { input: number; low: number; high: number };
}

export interface BackfillPlan {
  sessions: PlannedSession[];
  /** Session files in range that had nothing to keep. */
  empty: number;
  totals: { sessions: number; turns: number; chars: number; windows: number; redactions: number; bytesRead: number;
    tokens: { input: number; low: number; high: number } };
}

export async function planBackfill(opts: BackfillOptions): Promise<BackfillPlan> {
  const since = opts.since ?? Date.now() - DEFAULT_BACKFILL_DAYS * 86_400_000;
  const plan: BackfillPlan = {
    sessions: [], empty: 0,
    totals: { sessions: 0, turns: 0, chars: 0, windows: 0, redactions: 0, bytesRead: 0, tokens: { input: 0, low: 0, high: 0 } },
  };
  for (const client of opts.clients) {
    for (const f of findTranscripts(client, { since, home: opts.home })) {
      // eslint-disable-next-line no-await-in-loop
      const session = await parseTranscript(client, f.path);
      plan.totals.bytesRead += f.bytes;
      if (opts.project && !(session.cwd ?? '').includes(opts.project)) continue;
      if (!session.turns.length) { plan.empty += 1; continue; }
      const redactions = session.turns.reduce((n, t) => n + redact(t.text).redactions.reduce((a, r) => a + r.count, 0), 0);
      const ws = windowsOf({ turns: session.turns, ended: true, updatedAt: session.updatedAt }, WINDOW_CHARS);
      const tokens = { input: 0, low: 0, high: 0 };
      for (const w of ws) {
        const t = estimateWindowTokens(renderForExtraction(session.turns.slice(w.start, w.end)).text);
        tokens.input += t.input; tokens.low += t.low; tokens.high += t.high;
      }
      const chars = session.turns.reduce((n, t) => n + t.text.length, 0);
      plan.sessions.push({ client, path: f.path, session, space: spaceForCwd(session.cwd, session.remote), windows: ws.length, chars, redactions, tokens });
      plan.totals.sessions += 1;
      plan.totals.turns += session.turns.length;
      plan.totals.chars += chars;
      plan.totals.windows += ws.length;
      plan.totals.redactions += redactions;
      plan.totals.tokens.input += tokens.input;
      plan.totals.tokens.low += tokens.low;
      plan.totals.tokens.high += tokens.high;
    }
  }
  return plan;
}

/**
 * Store planned sessions. `extract: false` (the default) parks them: they are
 * kept but the pipeline skips them until `zhiwo process --include-backfill`
 * or `zhiwo sources extract`. Sessions idle for longer than the capture idle
 * window are marked ended.
 */
export function runBackfill(vault: Vault, plan: BackfillPlan, opts: { extract?: boolean; localOnly?: boolean } = {}): { results: IngestResult[] } {
  const results: IngestResult[] = [];
  const now = Date.now();
  vault.batch(() => {
    for (const p of plan.sessions) {
      results.push(vault.sources.ingest({
        id: p.session.sessionId,
        client: p.client,
        channel: 'backfill',
        kind: 'session',
        fidelity: 'verbatim',
        occurredAt: p.session.startedAt,
        updatedAt: p.session.updatedAt,
        cwd: p.session.cwd,
        space: p.space,
        conversation: p.session.innerId,
        ended: now - Date.parse(p.session.updatedAt) > IDLE_CLOSE_MS,
        extract: opts.extract === true,
        ...(opts.localOnly ? { localOnly: true } : {}),
      }, p.session.turns));
    }
  });
  const created = results.filter((r) => r.created).length;
  vault.activity({
    action: 'backfill',
    detail: `${plan.sessions.length} 个会话（新增 ${created}），${opts.extract ? '会抽取' : '只存不抽取'}`,
  });
  return { results };
}
