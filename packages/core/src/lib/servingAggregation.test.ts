/**
 * Aggregation-aware serving: a document with several matched regions serves ALL of them
 * when the budget allows, and SAYS SO when it cannot.
 *
 * The measured failure this fixes: COUNT/SUM questions answered from a subset, confidently.
 * "How much did I spend on the bike?" — three expenses, three matched chunks in the same
 * document, but the window opened on the strongest match and the model summed what it could
 * see: $65 of $185. Nothing told it two more regions matched. The keyhole problem again,
 * one level up: we fixed "serve the memory, not the chunk"; this is "serve the MATCHES,
 * not the best match".
 *
 * The honesty half matters as much as the coverage half: when only one region fits, the
 * body must carry "N matched regions in this document; showing 1" — the model can then
 * hedge or page instead of asserting a total over a third of the evidence.
 */
import { describe, it, expect } from 'vitest';
import { buildServedBody } from './serving.js';

const doc = (len: number): string => {
  // Deterministic filler with recognizable landmarks planted at fixed offsets.
  const base = 'x'.repeat(len).split('');
  const plant = (at: number, text: string) => { for (let i = 0; i < text.length; i += 1) base[at + i] = text[i]; };
  plant(1000, 'SPENT_TWENTY_ON_TIRES');
  plant(6000, 'SPENT_SIXTY_ON_HELMET');
  plant(11000, 'SPENT_HUNDRED_ON_FRAME');
  return base.join('');
};

const hit = (content: string, positions: Array<{ start: number; end: number }>) => ({
  memoryId: 'm-1',
  title: 'Bike expenses',
  snippet: '',
  content,
  score: 0.9,
  assetKind: 'source' as const,
  charStart: positions[0].start,
  charEnd: positions[0].end,
  totalChars: content.length,
  matchPositions: positions,
});

/**
 * A region has to be big enough to READ, or splitting the card destroys it.
 *
 * `MIN_WINDOW` was 140 characters — a bound against a window of literally zero context, not
 * against an unreadable one. A chunk is ~645 characters, so 140 cannot hold the matched sentence,
 * never mind the context that makes it mean anything. It therefore never fired: a card with a
 * 1,600-character allowance and six matched regions passed the check six times over (266 chars
 * each) and served six fragments.
 *
 * Measured, the moment multi-region serving came alive: LoCoMo fell from 79.4% to 62.8% — single
 * hop 83%->64%, temporal 69%->47%, multi-hop 54%->29% — with the marker firing on 164 of 199
 * pages. Its cards are small (24 of them share the page), so "show every matched region" shredded
 * each one. LongMemEval, whose cards are large (5 of them), went UP: 76% -> 80%.
 *
 * The rule was right; it was spending money it did not have. Show as many regions as the card can
 * afford AT A READABLE SIZE, and say honestly how many it is not showing.
 */
describe('a card splits into regions only when it can afford them', () => {

  const sixRegions = {
    memoryId: 'm1',
    title: 'A long session',
    snippet: 'x',
    content: 'word '.repeat(3000),          // 15,000 chars
    score: 0.5,
    assetKind: 'source' as const,
    totalChars: 15000,
    charStart: 100,
    charEnd: 200,
    matchPositions: [100, 3000, 5000, 7000, 9000, 11000].map((s) => ({ start: s, end: s + 100 })),
  };

  it('sheds regions it cannot show readably, and says how many it is hiding', () => {
    // A small card — the LoCoMo shape, 24 cards sharing one page.
    const body = buildServedBody(sixRegions, 470)!;
    expect(body).not.toBeNull();
    expect(body.text).toMatch(/6 matched regions in this document; showing [12]\b/);
    // Whatever it shows is a window a human could read, not a 266-character shard.
    const windows = [...body.text.matchAll(/\[characters (\d+)-(\d+) of/g)]
      .map((m) => Number(m[2]) - Number(m[1]));
    for (const w of windows) expect(w).toBeGreaterThan(500);
  });

  it('shows them all when the card is big enough — the aggregation contract still holds', () => {
    // A large card — the LongMemEval shape, 5 cards sharing the page.
    const body = buildServedBody(sixRegions, 2400)!;
    expect(body).not.toBeNull();
    expect(body.text).toMatch(/6 matched regions in this document; showing 6\b/);
  });
});

describe('multi-region serving for source documents', () => {
  const positions = [
    { start: 1000, end: 1021 },
    { start: 6000, end: 6021 },
    { start: 11000, end: 11022 },
  ];

  it('serves every matched region when the budget allows', () => {
    const body = buildServedBody(hit(doc(12000), positions), 1200);
    expect(body).not.toBeNull();
    expect(body!.text).toContain('SPENT_TWENTY_ON_TIRES');
    expect(body!.text).toContain('SPENT_SIXTY_ON_HELMET');
    expect(body!.text).toContain('SPENT_HUNDRED_ON_FRAME');
    expect(body!.text).toMatch(/3 matched regions.*showing 3/);
  });

  it('says what it is NOT showing when only one region fits', () => {
    const body = buildServedBody(hit(doc(12000), positions), 150);
    expect(body).not.toBeNull();
    // Strongest region shown…
    expect(body!.text).toContain('SPENT_TWENTY_ON_TIRES');
    // …and the model is TOLD the evidence is incomplete.
    expect(body!.text).toMatch(/3 matched regions.*showing 1/);
  });

  it('a single-match document serves exactly as before — no phantom header', () => {
    const body = buildServedBody(hit(doc(12000), [positions[0]]), 400);
    expect(body).not.toBeNull();
    expect(body!.text).toContain('SPENT_TWENTY_ON_TIRES');
    expect(body!.text).not.toMatch(/matched regions/);
  });

  it('overlapping regions merge instead of double-spending the budget', () => {
    const near = [
      { start: 1000, end: 1021 },
      { start: 1050, end: 1070 },   // 30 chars from the first — same window
      { start: 11000, end: 11022 },
    ];
    const body = buildServedBody(hit(doc(12000), near), 900);
    expect(body).not.toBeNull();
    expect(body!.text).toContain('SPENT_TWENTY_ON_TIRES');
    expect(body!.text).toContain('SPENT_HUNDRED_ON_FRAME');
    // 3 matches, but 2 windows — the header counts matches, the segments merge.
    expect(body!.text).toMatch(/3 matched regions/);
  });
});
