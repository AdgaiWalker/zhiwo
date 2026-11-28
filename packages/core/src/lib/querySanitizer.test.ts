/**
 * querySanitizer (ADR-018 A12). An agent that concatenates its system prompt
 * (or a whole conversation) into the search query drowns the actual question:
 * the embedding centroid drifts to the boilerplate. MemPalace measured this
 * exact failure — R@10 collapsed from 89.8% to 1.0% — and recovered to ~70-80%
 * with a plain extraction ladder. This is that ladder:
 *
 *   short enough        -> pass through untouched
 *   contains a question -> keep the LAST question (that is what was just asked)
 *   otherwise           -> keep the trailing sentence(s)
 *   nothing parseable   -> hard-truncate the TAIL (the recent end, not the head)
 */
import { describe, it, expect } from 'vitest';
import { sanitizeQuery, MAX_RAW_QUERY_CHARS } from './querySanitizer.js';

describe('sanitizeQuery', () => {
  it('passes a normal query through untouched', () => {
    const result = sanitizeQuery('what is our deployment convention?');
    expect(result.query).toBe('what is our deployment convention?');
    expect(result.sanitized).toBe(false);
  });

  it('leaves a long-but-still-reasonable query alone (under the cap)', () => {
    const q = 'a'.repeat(MAX_RAW_QUERY_CHARS - 1);
    expect(sanitizeQuery(q).sanitized).toBe(false);
  });

  it('extracts the trailing QUESTION out of a system-prompt-polluted query', () => {
    const pollution = 'You are a helpful assistant. Always be concise. '.repeat(60);
    const raw = `${pollution}What is our deployment convention?`;
    expect(raw.length).toBeGreaterThan(MAX_RAW_QUERY_CHARS);

    const result = sanitizeQuery(raw);

    expect(result.sanitized).toBe(true);
    expect(result.query).toBe('What is our deployment convention?');
  });

  it('keeps the LAST question when several are present (that is the live one)', () => {
    const raw = `${'filler text. '.repeat(80)}Who owns billing? What is the release cadence?`;
    const result = sanitizeQuery(raw);
    expect(result.query).toBe('What is the release cadence?');
  });

  it('handles a full-width CJK question mark', () => {
    const raw = `${'背景说明。'.repeat(80)}我们的部署规范是什么？`;
    const result = sanitizeQuery(raw);
    expect(result.sanitized).toBe(true);
    expect(result.query).toBe('我们的部署规范是什么？');
  });

  it('falls back to the trailing sentence when there is no question at all', () => {
    const raw = `${'System context. '.repeat(80)}Find the deployment convention for staging.`;
    const result = sanitizeQuery(raw);
    expect(result.sanitized).toBe(true);
    expect(result.query).toBe('Find the deployment convention for staging.');
  });

  it('hard-truncates the TAIL when nothing is parseable (recent end wins)', () => {
    // One unbroken blob: no question marks, no sentence boundaries.
    const raw = `HEADHEAD${'x'.repeat(MAX_RAW_QUERY_CHARS * 2)}TAILMARKER`;
    const result = sanitizeQuery(raw);

    expect(result.sanitized).toBe(true);
    expect(result.query.length).toBeLessThanOrEqual(MAX_RAW_QUERY_CHARS);
    expect(result.query).toContain('TAILMARKER');
    expect(result.query).not.toContain('HEADHEAD');
  });

  it('never returns an empty query for non-empty input', () => {
    const result = sanitizeQuery('?'.repeat(MAX_RAW_QUERY_CHARS + 10));
    expect(result.query.length).toBeGreaterThan(0);
  });

  it('is a no-op on empty input', () => {
    expect(sanitizeQuery('')).toEqual({ query: '', sanitized: false });
    expect(sanitizeQuery('   ')).toEqual({ query: '', sanitized: false });
  });
});
