import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { estimateTokens } from './delivery.js';
import { buildExtractionPrompt, extract, type LlmCall } from './extract.js';
import { contentHash } from './history.js';
import type { Embedder } from './lib/embedClient.js';
import { completeJSON, isLlmConfigured, LlmNotConfiguredError } from './lib/llmClient.js';
import { renderForExtraction, windowsOf, type Source, type Window } from './sources.js';
import type { Vault } from './vault.js';

/**
 * The processing pipeline (plan step 1, M3).
 *
 * Each source is cut into windows (sources.ts); each closed window is one
 * unit of work for the extractor. Progress lives in `.zhiwo/ops.sqlite`, one
 * row per (source, window): killing the process loses at most the window in
 * flight, and re-running it is harmless because extraction de-duplicates
 * (identical records are skipped, identical evidence is not added twice).
 *
 * Every row carries the STAGE VERSION it was produced with — a hash of the
 * extraction prompt and window size — so a prompt change shows up as
 * "outdated" work instead of silently mixing old and new extractions.
 */

/** Characters per extraction window. */
export const WINDOW_CHARS = 24_000;
/** After this many failures a window waits for `--retry`. */
export const MAX_ATTEMPTS = 3;

/** Changes whenever the extraction prompt or windowing changes. */
export const EXTRACT_VERSION = contentHash(
  `${buildExtractionPrompt('', [], '', 'N', new Date(0))}|${WINDOW_CHARS}`,
).slice(0, 8);

/**
 * Tokens one window is expected to cost, for previews and budgets. Calibrated
 * on a real reasoning model (2026-11-29): the prompt scaffold plus 24 existing
 * records is ~1,400 tokens; output (thinking included) ran 470–4,100. Over the six
 * eval conversations the real total (16k) fell inside the estimated range (11k–32k).
 */
export const PROMPT_OVERHEAD_TOKENS = 1_400;
export const OUTPUT_TOKENS_LOW = 600;
export const OUTPUT_TOKENS_HIGH = 4_000;

export function estimateWindowTokens(text: string): { input: number; low: number; high: number } {
  const input = estimateTokens(text) + PROMPT_OVERHEAD_TOKENS;
  return { input, low: input + OUTPUT_TOKENS_LOW, high: input + OUTPUT_TOKENS_HIGH };
}

export type WindowStatus = 'done' | 'failed' | 'pending';

interface Row {
  source: string; window: string; version: string; status: WindowStatus; attempts: number;
  error: string | null; tokens: number; created: number; updated: string;
}

export class OpsStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS windows (
        source TEXT NOT NULL, window TEXT NOT NULL, version TEXT NOT NULL, status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, error TEXT, tokens INTEGER NOT NULL DEFAULT 0,
        created INTEGER NOT NULL DEFAULT 0, updated TEXT NOT NULL,
        PRIMARY KEY (source, window)
      );`);
  }

  static for(vault: Vault): OpsStore { return new OpsStore(join(vault.root, '.zhiwo', 'ops.sqlite')); }

  close(): void { this.db.close(); }

  get(source: string, window: string): Row | null {
    return (this.db.prepare('SELECT * FROM windows WHERE source = ? AND window = ?').get(source, window) as Row | undefined) ?? null;
  }

  put(row: Omit<Row, 'updated'>): void {
    this.db.prepare(`INSERT INTO windows (source, window, version, status, attempts, error, tokens, created, updated)
      VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT (source, window) DO UPDATE SET version=excluded.version, status=excluded.status,
        attempts=excluded.attempts, error=excluded.error, tokens=excluded.tokens, created=excluded.created, updated=excluded.updated`)
      .run(row.source, row.window, row.version, row.status, row.attempts, row.error, row.tokens, row.created, new Date().toISOString());
  }

  forSource(source: string): Row[] {
    return this.db.prepare('SELECT * FROM windows WHERE source = ?').all(source) as unknown as Row[];
  }

  resetFailed(): number {
    return Number(this.db.prepare("UPDATE windows SET status = 'pending', attempts = 0 WHERE status = 'failed'").run().changes);
  }
}

export const sourceKey = (s: Pick<Source, 'client' | 'id'>): string => `${s.client}:${s.id}`;

/** What a window needs, given its row. */
function needs(w: Window, row: Row | null): 'run' | 'skip-done' | 'skip-failed' | 'outdated' | 'open' {
  if (!w.closed) return 'open';
  if (!row) return 'run';
  if (row.status === 'done') return row.version === EXTRACT_VERSION ? 'skip-done' : 'outdated';
  if (row.status === 'failed' && row.attempts >= MAX_ATTEMPTS) return 'skip-failed';
  return 'run';
}

export interface PipelineStatus {
  sources: number;
  /** Sources marked not to extract (backfill without --extract). */
  parked: number;
  windows: { done: number; pending: number; open: number; failed: number; outdated: number };
  /** Rough input tokens of the pending work. */
  pendingTokens: number;
  version: string;
}

export function pipelineStatus(vault: Vault, opts: { includeParked?: boolean; now?: number } = {}): PipelineStatus {
  const ops = OpsStore.for(vault);
  const st: PipelineStatus = {
    sources: 0, parked: 0, windows: { done: 0, pending: 0, open: 0, failed: 0, outdated: 0 }, pendingTokens: 0, version: EXTRACT_VERSION,
  };
  try {
    for (const env of vault.sources.list()) {
      st.sources += 1;
      if (!env.extract && !opts.includeParked) { st.parked += 1; continue; }
      const s = vault.sources.get(env.client, env.id);
      if (!s) continue;
      for (const w of windowsOf(s, WINDOW_CHARS, opts.now)) {
        const n = needs(w, ops.get(sourceKey(s), w.key));
        if (n === 'skip-done') st.windows.done += 1;
        else if (n === 'open') st.windows.open += 1;
        else if (n === 'skip-failed') st.windows.failed += 1;
        else if (n === 'outdated') st.windows.outdated += 1;
        else {
          st.windows.pending += 1;
          st.pendingTokens += estimateWindowTokens(renderForExtraction(s.turns.slice(w.start, w.end)).text).input;
        }
      }
    }
  } finally {
    ops.close();
  }
  return st;
}

export interface ProcessOptions {
  llm?: LlmCall;
  embedder?: Embedder | null;
  /** Also process sources parked by backfill. */
  includeParked?: boolean;
  /** Re-run windows done with an older prompt version. */
  rerunOutdated?: boolean;
  /** Only this source (`client:id`). */
  only?: string;
  /** Stop after this many windows. */
  limit?: number;
  /** Stop once the estimated input tokens spent reach this. No limit by default. */
  maxTokens?: number;
  now?: number;
  onWindow?: (info: { source: Source; window: Window; created: number; error?: string }) => void;
}

export interface ProcessResult {
  windows: number;
  failed: number;
  created: number;
  reinforced: number;
  held: number;
  estimatedTokens: number;
  stoppedBy?: 'limit' | 'budget' | 'no-llm';
}

/**
 * Extract from every closed, not-yet-done window, oldest source first. Needs a
 * configured LLM (or `opts.llm`); without one it does nothing and says so.
 */
export async function processSources(vault: Vault, opts: ProcessOptions = {}): Promise<ProcessResult> {
  const result: ProcessResult = { windows: 0, failed: 0, created: 0, reinforced: 0, held: 0, estimatedTokens: 0 };
  const llm = opts.llm ?? (isLlmConfigured() ? completeJSON : null);
  if (!llm) return { ...result, stoppedBy: 'no-llm' };
  const ops = OpsStore.for(vault);
  const prev = { actor: vault.actor, via: vault.via };
  try {
    const envelopes = vault.sources.list().reverse() // oldest first: records keep their time order
      .filter((e) => (e.extract || opts.includeParked) && (!opts.only || sourceKey(e) === opts.only || e.id === opts.only));
    for (const env of envelopes) {
      const source = vault.sources.get(env.client, env.id);
      if (!source) continue;
      const key = sourceKey(source);
      const policy = vault.policy(source.client);
      const heldFor = policy.can?.write === false ? `untrusted-client:${source.client}` : undefined;
      for (const w of windowsOf(source, WINDOW_CHARS, opts.now)) {
        if (opts.limit !== undefined && result.windows >= opts.limit) return { ...result, stoppedBy: 'limit' };
        if (opts.maxTokens !== undefined && result.estimatedTokens >= opts.maxTokens) return { ...result, stoppedBy: 'budget' };
        const row = ops.get(key, w.key);
        const need = needs(w, row);
        if (need !== 'run' && !(need === 'outdated' && opts.rerunOutdated)) continue;
        const { text, ownWords } = renderForExtraction(source.turns.slice(w.start, w.end));
        const tokens = estimateWindowTokens(text).input;
        vault.actor = `capture:${source.client}`;
        vault.via = 'process';
        try {
          // eslint-disable-next-line no-await-in-loop
          const r = await extract(vault, text, {
            space: source.space,
            sourceRef: `source:${key}`,
            source: `capture:${source.client}`,
            referenceDate: new Date(w.at ?? source.occurredAt),
            guide: vault.readGuide(source.space),
            ownWords,
            embedder: opts.embedder ?? null,
            llm,
            heldFor,
          });
          ops.put({ source: key, window: w.key, version: EXTRACT_VERSION, status: 'done', attempts: (row?.attempts ?? 0) + 1, error: null, tokens, created: r.created });
          result.created += r.created;
          result.reinforced += r.reinforced;
          result.held += r.held;
          vault.activity({ action: 'extract', detail: `${key} 窗口 ${w.key}：新增 ${r.created}，加依据 ${r.reinforced}${r.held ? `，扣住 ${r.held}` : ''}` });
          opts.onWindow?.({ source, window: w, created: r.created });
        } catch (err) {
          if (err instanceof LlmNotConfiguredError) return { ...result, stoppedBy: 'no-llm' };
          const attempts = (row?.attempts ?? 0) + 1;
          const message = (err as Error).message.slice(0, 300);
          ops.put({ source: key, window: w.key, version: EXTRACT_VERSION, status: attempts >= MAX_ATTEMPTS ? 'failed' : 'pending', attempts, error: message, tokens, created: 0 });
          result.failed += 1;
          opts.onWindow?.({ source, window: w, created: 0, error: message });
        } finally {
          vault.actor = prev.actor;
          vault.via = prev.via;
        }
        result.windows += 1;
        result.estimatedTokens += tokens;
      }
    }
    return result;
  } finally {
    ops.close();
  }
}
