/**
 * querySanitizer — ADR-018 A12.
 *
 * A search query is supposed to be a question. Agents sometimes hand us a
 * question with their entire system prompt (or the whole conversation) glued
 * in front of it. The embedding of that blob is dominated by the boilerplate,
 * not by what the user actually asked, and recall collapses — MemPalace
 * measured R@10 going from 89.8% to 1.0% on exactly this, and recovered most
 * of it with a plain extraction ladder rather than anything clever.
 *
 * The ladder, in order:
 *   1. short enough                -> pass through untouched
 *   2. a question mark is present  -> keep the LAST question (the live one)
 *   3. sentence boundaries exist   -> keep the trailing sentence(s)
 *   4. nothing parseable           -> hard-truncate the TAIL
 *
 * Every step keeps the END of the input: pollution accumulates at the front
 * (system prompt, history), and the real ask is what was appended last.
 *
 * Callers surface `sanitized` to the model so a surprising result set is
 * explainable rather than mysterious.
 */

/** Above this, a query is assumed to carry pollution and enters the ladder. */
export const MAX_RAW_QUERY_CHARS = 200;

export interface SanitizedQuery {
  query: string;
  /** True when the ladder rewrote the query (surface this to the caller). */
  sanitized: boolean;
}

/** ASCII '?' and the CJK full-width '？'. */
const QUESTION_MARKS = /[?？]/;
/** Sentence terminators, ASCII + CJK. */
const SENTENCE_END = /[.!?。！？]/;

/** The last question in the text, including its mark; null when there is none. */
function lastQuestion(text: string): string | null {
  const lastMark = Math.max(text.lastIndexOf('?'), text.lastIndexOf('？'));
  if (lastMark === -1) return null;

  // Walk back to the boundary that opens this question: the previous sentence
  // terminator (of any kind), or the start of the text.
  let start = 0;
  for (let i = lastMark - 1; i >= 0; i -= 1) {
    if (SENTENCE_END.test(text[i])) {
      start = i + 1;
      break;
    }
  }
  const question = text.slice(start, lastMark + 1).trim();
  return question.length > 0 ? question : null;
}

/**
 * A query too short to stand on its own — "Ok.", "Yes." — carries no signal,
 * so the ladder walks one more sentence back rather than searching for it.
 */
const MIN_USEFUL_QUERY_CHARS = 12;

/**
 * The TRAILING sentence — the last thing said is the ask. Deliberately NOT
 * "as many trailing sentences as fit in the cap": the pollution this exists to
 * strip is usually repeated boilerplate, and packing the budget full of it
 * would defeat the point. Only extends backwards when the final sentence is
 * too short to be a query by itself.
 */
function trailingSentences(text: string): string | null {
  const pieces = text
    .split(/(?<=[.!?。！？])\s+/)
    .map((piece) => piece.trim())
    .filter(Boolean);
  if (pieces.length === 0) return null;

  const kept: string[] = [];
  let length = 0;
  for (let i = pieces.length - 1; i >= 0; i -= 1) {
    const piece = pieces[i];
    if (kept.length > 0 && length + piece.length + 1 > MAX_RAW_QUERY_CHARS) break;
    kept.unshift(piece);
    length += piece.length + (kept.length > 1 ? 1 : 0);
    if (length >= MIN_USEFUL_QUERY_CHARS) break;
  }
  const joined = kept.join(' ').trim();
  return joined.length > 0 ? joined : null;
}

export function sanitizeQuery(raw: string): SanitizedQuery {
  const text = String(raw ?? '').trim();
  if (!text) return { query: '', sanitized: false };
  if (text.length <= MAX_RAW_QUERY_CHARS) return { query: text, sanitized: false };

  if (QUESTION_MARKS.test(text)) {
    const question = lastQuestion(text);
    if (question && question.length <= MAX_RAW_QUERY_CHARS) {
      return { query: question, sanitized: true };
    }
  }

  const sentences = trailingSentences(text);
  if (sentences && sentences.length <= MAX_RAW_QUERY_CHARS) {
    return { query: sentences, sanitized: true };
  }

  // Nothing parseable: keep the tail, which is the most recent thing said.
  return { query: text.slice(-MAX_RAW_QUERY_CHARS).trim(), sanitized: true };
}
