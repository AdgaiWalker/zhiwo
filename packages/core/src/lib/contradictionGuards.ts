/**
 * contradictionGuards — deterministic write-time guards for extraction (plan E2).
 *
 * Design informed by publicly documented correction-marker / divergent-number /
 * score-space patterns (TrueMemory, AGPL-3.0). Implemented CLEAN-ROOM: no source
 * was copied — upstream's license forbids it, and upstream's failure modes are
 * deliberately not reproduced (its bare "updated"/"was…now" markers over-match,
 * and its no-LLM correction path overwrites in place; here a correction only
 * ever produces a SUPERSEDE — history is end-dated, never destroyed).
 *
 * Everything here is pure string math. Deliberately NO similarity threshold on
 * search scores: the fused score is not a cosine, and an absolute
 * constant in a score space it doesn't own fails silently on every embedding
 * swap (the score-space lesson).
 *
 * KNOWN LIMITS (accepted, v2): the multiset compare is order-insensitive
 * ("version 2 / 3 fixes" vs "version 3 / 2 fixes" reads as identical); a
 * digit-superset reads as a divergence ("led 2 projects in 2025" vs "led 2
 * projects" → conflict noise); decimal commas fold as thousands separators
 * ("3,5 kg" → "35"); the marker scan is bounded to the first 2000 chars; and
 * no typing of percents/dates/ids is attempted. Acceptable BECAUSE verdicts
 * carry no destructive authority — they only produce suggestions and durable
 * conflict rows for a human.
 */

/** Correction/update phrasing — ANCHORED forms only; bare ambiguous words stay out. */
const UPDATE_MARKERS: RegExp[] = [
  /\bno longer\b/i,
  /\bnot anymore\b/i,
  /\bchanged (?:to|from)\b/i,
  /\bswitched (?:to|from)\b/i,
  /\bmoved (?:to|from)\b/i,
  /\binstead of\b/i,
  /\bcorrection\s*[:-]/i, // punctuation REQUIRED — "error correction code" / "course correction" stay out
  /\bactually\s*[,:]/i,
  /\bused to\s+\w+.*\bnow\b/i,
  // "120ms -> 45ms": digits, optional unit letters, an arrow, digits — arrows are unconditional.
  /\d[\d.,]*\s*(?:[a-z%°]+\s*)?(?:->|-->|=>|→)\s*\$?\d/i,
  // "$5 to $8", "120ms to 45ms": "to" ONLY with unit/currency context — bare "9 to 5" is a range, not a correction.
  /(?:[$¥€£]\s?\d[\d.,]*|\d[\d.,]*\s*[a-z%°]+)\s*to\s*[$¥€£]?\s?\d/i,
  // 中文纠正标记（语料中英混合）
  /不再/, /改成|改为|换成|变成了/, /搬到|搬去/, /其实是|实际上是/, /更正/, /已经?换/,
];

export function hasUpdateMarkers(text: string): boolean {
  // The used-to pattern's `\w+.*` is O(n²); inputs are candidate-sized, the slice hardens the export surface.
  const t = String(text ?? '').slice(0, 2000);
  return UPDATE_MARKERS.some((re) => re.test(t));
}

/**
 * Digit runs with fullwidth digits normalised ("２０００" ≡ "2000") and thousands
 * separators folded ("2,000" ≡ "2000"); sorted multiset.
 */
export function digitRuns(text: string): string[] {
  const folded = String(text ?? '').replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0));
  return (folded.match(/\d[\d,，]*(?:\.\d+)?/g) ?? [])
    .map((n) => n.replace(/[,，]/g, ''))
    .sort();
}

export function divergentNumbers(a: string, b: string): boolean {
  const [x, y] = [digitRuns(a), digitRuns(b)];
  return x.length > 0 && y.length > 0 && x.join(',') !== y.join(',');
}

/** Word tokens; CJK runs contribute character bigrams so 中文 overlaps meaningfully. */
function tokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of String(text ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (!w) continue;
    if (/[一-鿿]/.test(w)) {
      if (w.length === 1) out.add(w);
      for (let i = 0; i < w.length - 1; i += 1) out.add(w.slice(i, i + 2));
    } else {
      out.add(w);
    }
  }
  return out;
}

export function contentJaccard(a: string, b: string): number {
  const [ta, tb] = [tokens(a), tokens(b)];
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter += 1;
  return inter / (ta.size + tb.size - inter);
}

/** Han characters ≥ 1/3 of the string's letter+digit characters → the CJK floor applies. */
export function isCjkDominant(text: string): boolean {
  const letters = String(text ?? '').match(/[\p{L}\p{N}]/gu) ?? [];
  if (letters.length === 0) return false;
  let han = 0;
  for (const ch of letters) if (/[一-鿿]/.test(ch)) han += 1;
  return han * 3 >= letters.length;
}

/**
 * Same-fact-shape floor for both verdicts. Env-tunable; measured, not taste:
 * English same-fact rewrites sit well above 0.5 word-Jaccard (0.667–0.75 in the
 * fixtures) while unrelated pairs sit under 0.2 — floor 0.5. CJK bigrams shred
 * a changed span ~4x harder than English words, so same-fact Chinese
 * corrections land at 0.125 (价格 pair) / 0.333 (负责人 pair) with unrelated
 * CJK ≈ 0 — floor 0.1. Valid values are the OPEN interval (0,1): to
 * effectively disable the guards set 0.99, not 0 (out-of-range falls back to
 * the default).
 */
const guardMinJaccard = (): number => {
  const raw = Number(process.env.EXTRACTION_GUARD_MIN_JACCARD);
  return Number.isFinite(raw) && raw > 0 && raw < 1 ? raw : 0.5;
};

const guardMinJaccardCjk = (): number => {
  const raw = Number(process.env.EXTRACTION_GUARD_MIN_JACCARD_CJK);
  return Number.isFinite(raw) && raw > 0 && raw < 1 ? raw : 0.1;
};

export type GuardVerdict = 'supersede' | 'conflict' | 'none';

/**
 * Judge a new candidate against one existing neighbour.
 *  - supersede: correction phrasing + same fact shape → the new truth replaces the old
 *    (execution still goes through the kernel's gates — see extractionService).
 *  - conflict: numbers diverge on the same fact shape with NO correction phrasing —
 *    kept DISTINCT and surfaced; destructive action requires marker evidence.
 */
export function judgeAgainstNeighbour(candidate: string, neighbour: string): GuardVerdict {
  const floor = isCjkDominant(candidate) || isCjkDominant(neighbour) ? guardMinJaccardCjk() : guardMinJaccard();
  if (contentJaccard(candidate, neighbour) < floor) return 'none';
  if (hasUpdateMarkers(candidate)) return 'supersede';
  if (divergentNumbers(candidate, neighbour)) return 'conflict';
  return 'none';
}
