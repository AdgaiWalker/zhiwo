/**
 * Deterministic contradiction guards (plan E2). Pure string math — no LLM, no
 * embedding-space thresholds (a fused search score is NOT a cosine; no absolute
 * similarity constant may appear here — the score-space lesson).
 */
import { describe, it, expect } from 'vitest';
import {
  contentJaccard, divergentNumbers, hasUpdateMarkers, judgeAgainstNeighbour,
} from './contradictionGuards.js';

describe('hasUpdateMarkers', () => {
  it.each([
    'She no longer works at Acme.',
    'The port changed to 8443.',
    'We switched from npm to pnpm.',
    'Correction: the meeting is Tuesday.',
    'Actually, it ships Friday.',
    'Latency went from 120ms -> 45ms.',
    'The price went from $5 to $8.',
    '价格改成 99 元了',
    '他不再负责这个项目',
    '其实是上周五发布的',
  ])('detects %j', (text) => expect(hasUpdateMarkers(text)).toBe(true));

  it.each([
    'She works at Acme.',                       // plain statement
    'The updated docs are helpful.',            // bare "updated" must NOT trip (TrueMemory over-match)
    'He was tired but now happy we met.',       // bare was…now must NOT trip
    'Previously unreleased tracks are great.',  // bare "previously" must NOT trip
    'Error correction code is enabled on the array.',  // domain term — "correction" needs a :/- anchor
    'Made a course correction after the retro.',       // idiom — not a fact correction
    'She works 9 to 5 on weekdays.',                   // bare digit range — "to" needs unit/currency context
  ])('stays quiet on %j', (text) => expect(hasUpdateMarkers(text)).toBe(false));
});

describe('divergentNumbers', () => {
  it('fires when digit-run multisets differ', () => {
    expect(divergentNumbers('Rachel has led 2 projects.', 'Rachel has led 3 projects.')).toBe(true);
    expect(divergentNumbers('Budget is $185.', 'Budget is $160.')).toBe(true);
  });
  it('stays quiet on identical numbers or when either side has none', () => {
    expect(divergentNumbers('led 2 projects', 'has led 2 projects so far')).toBe(false);
    expect(divergentNumbers('loves pizza', 'likes pizza')).toBe(false);
  });
  it('thousands separators are not a divergence', () => {
    expect(divergentNumbers('Budget is $2,000.', 'Budget is $2000.')).toBe(false);
  });
  it('fullwidth digits fold to ASCII', () => {
    expect(divergentNumbers('价格２０００元', '价格2000元')).toBe(false);
    expect(divergentNumbers('价格２０００元', '价格３０００元')).toBe(true);
  });
});

describe('contentJaccard', () => {
  it('is high for the same fact reworded, low for unrelated facts', () => {
    const a = 'Rachel has led 2 projects at Acme.';
    expect(contentJaccard(a, 'Rachel has led 3 projects at Acme.')).toBeGreaterThan(0.5);
    expect(contentJaccard(a, 'The deploy window is Friday afternoon.')).toBeLessThan(0.2);
  });
  it('handles CJK via bigrams', () => {
    expect(contentJaccard('小明在北京工作', '小明在上海工作')).toBeGreaterThan(0.3);
  });
});

describe('judgeAgainstNeighbour', () => {
  const old = 'Rachel lives in Chicago.';
  it('supersede: correction marker + same fact shape', () => {
    expect(judgeAgainstNeighbour('Rachel no longer lives in Chicago.', old)).toBe('supersede');
  });
  it('conflict: numbers diverge on the same fact shape with NO marker — surfaced, never auto-resolved', () => {
    expect(judgeAgainstNeighbour('Rachel has led 3 projects.', 'Rachel has led 2 projects.')).toBe('conflict');
  });
  it('none: unrelated content, marker or not', () => {
    expect(judgeAgainstNeighbour('Actually, the deploy window moved to Friday.', old)).toBe('none');
  });
  it('marker in an unrelated clause does not attach to a low-overlap neighbour', () => {
    // "changed to Friday" is about the DEPLOY; the editor memory must stay 'none'.
    expect(judgeAgainstNeighbour(
      'Actually the deploy changed to Friday.',
      'User prefers the vim editor for daily work.',
    )).toBe('none');
  });
  it('supersede: CJK correction clears the per-script floor (价格 pair, Jaccard 1/8 = 0.125)', () => {
    expect(judgeAgainstNeighbour('价格改成 99 元了', '价格是 88 元')).toBe('supersede');
  });
  it('supersede: CJK handoff clears the per-script floor (负责人 pair, Jaccard 4/12 ≈ 0.333)', () => {
    expect(judgeAgainstNeighbour('项目负责人换成了小王', '项目负责人是小李')).toBe('supersede');
  });
  it('conflict: a bare digit range is not a correction — surfaced, never supersede', () => {
    expect(judgeAgainstNeighbour('Store hours are 9 to 5.', 'Store hours are 9 to 6.')).toBe('conflict');
  });
  it('precedence: marker outranks divergent numbers at exactly the floor (Jaccard 4/8 = 0.5)', () => {
    expect(judgeAgainstNeighbour('Rachel now has 3 kids, no longer 2.', 'Rachel has 2 kids.')).toBe('supersede');
  });

  it('honors ZHIWO_GUARD_MIN_JACCARD and ZHIWO_GUARD_MIN_JACCARD_CJK overrides', () => {
    const prev = process.env.ZHIWO_GUARD_MIN_JACCARD;
    const prevCjk = process.env.ZHIWO_GUARD_MIN_JACCARD_CJK;
    process.env.ZHIWO_GUARD_MIN_JACCARD = '0.99';
    process.env.ZHIWO_GUARD_MIN_JACCARD_CJK = '0.99';
    try {
      expect(judgeAgainstNeighbour('Rachel has led 3 projects.', 'Rachel has led 2 projects.')).toBe('none');
      expect(judgeAgainstNeighbour('价格改成 99 元了', '价格是 88 元')).toBe('none');
    } finally {
      if (prev === undefined) delete process.env.ZHIWO_GUARD_MIN_JACCARD;
      else process.env.ZHIWO_GUARD_MIN_JACCARD = prev;
      if (prevCjk === undefined) delete process.env.ZHIWO_GUARD_MIN_JACCARD_CJK;
      else process.env.ZHIWO_GUARD_MIN_JACCARD_CJK = prevCjk;
    }
  });
});
