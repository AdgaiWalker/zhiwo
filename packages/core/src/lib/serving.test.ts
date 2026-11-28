/**
 * The serving contract (docs/design/SERVING_CONTRACT.md, plan Phase 2).
 *
 * search_memory served `hit.snippet` — the single best-MATCHING chunk. A short curated memory IS
 * one chunk, so this was invisible. A long one (an imported document, a captured session) was
 * served through a ~400-word keyhole with no sign anything was missing.
 *
 * Measured on LongMemEval-S (bench/results/2026-07-14): of 470 answerable questions, 144 (30.6%)
 * were answered wrongly with ALL the evidence already retrieved. 82 of those are aggregation
 * questions and every one UNDERCOUNTS — "at least two model kits" when there were five. Seven
 * answers hedge explicitly: the model can tell it is holding a fragment and has no way to ask
 * for the rest.
 *
 * The first draft of this contract would have made things WORSE: it required truncation to be
 * LABELLED but never CENTRED ON THE MATCH, so `content.slice(0, budget)` would have passed while
 * dropping a hit at character 4000. These tests pin the thing that actually matters.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { buildServedBody, serveHits } from './serving.js';

type Kind = 'atomic' | 'source';

const hit = (over: Partial<{
  memoryId: string; title: string; snippet: string; content: string; score: number;
  assetKind: Kind; charStart: number; charEnd: number; totalChars: number;
}> = {}) => ({
  memoryId: over.memoryId ?? 'm1',
  title: over.title ?? 'A memory',
  snippet: over.snippet ?? 'a matching fragment',
  content: over.content ?? 'full content',
  score: over.score ?? 0.7,
  assetKind: (over.assetKind ?? 'atomic') as Kind,
  charStart: over.charStart ?? 0,
  charEnd: over.charEnd ?? (over.content ?? 'full content').length,
  totalChars: over.totalChars ?? (over.content ?? 'full content').length,
});

describe('serving: an ATOMIC memory is served whole', () => {
  it('serves the full fact, not the chunk that happened to match', () => {
    const body = buildServedBody(hit({
      assetKind: 'atomic',
      content: 'I bought a Revell F-15, a Tamiya Spitfire and an Airfix Lancaster.',
      snippet: 'a Tamiya Spitfire',
    }), 500);

    expect(body!.text).toContain('Revell F-15');
    expect(body!.text).toContain('Airfix Lancaster');   // the part the matching chunk missed
    expect(body!.truncated).toBe(false);
  });

  it('is served WHOLE OR DROPPED — never a partial fact', () => {
    // "Whole even when ranked last" was unsatisfiable against a hard budget with many atomic
    // candidates. The guarantee is about HOW a selected atomic is served, not WHICH get selected:
    // if it does not fit, it is dropped, because half a fact served as a whole fact is a lie.
    const tooBig = buildServedBody(hit({ assetKind: 'atomic', content: 'x'.repeat(4000) }), 50);
    expect(tooBig).toBeNull();
  });
});

describe('serving: a SOURCE document is served AROUND THE MATCH', () => {
  it('CENTRES the window on the match — a prefix would drop the hit entirely', () => {
    // The hit is deep in the document. `content.slice(0, budget)` loses it, which is how a "fix"
    // ends up worse than the keyhole it replaced.
    const content = `${'A'.repeat(4000)}THE-ANSWER-IS-FIVE${'B'.repeat(4000)}`;
    const body = buildServedBody(hit({
      assetKind: 'source', content, snippet: 'THE-ANSWER-IS-FIVE',
      charStart: 4000, charEnd: 4018, totalChars: content.length,
    }), 200);

    expect(body!.text).toContain('THE-ANSWER-IS-FIVE');
    expect(body!.truncated).toBe(true);
  });

  it('includes context on BOTH sides of the match, not only after it', () => {
    const content = `${'A'.repeat(3000)}LEFT-EDGE MATCH RIGHT-EDGE${'B'.repeat(3000)}`;
    const body = buildServedBody(hit({
      assetKind: 'source', content, snippet: 'MATCH',
      charStart: 3010, charEnd: 3015, totalChars: content.length,
    }), 200);

    expect(body!.text).toContain('LEFT-EDGE');
    expect(body!.text).toContain('RIGHT-EDGE');
  });

  it('states WHERE the window sits and how much it is NOT showing', () => {
    // A silent fragment produced the confident undercounts. A LOCATED fragment can be answered
    // as a fragment — or followed up with get_source_window.
    const body = buildServedBody(hit({
      assetKind: 'source', content: 'q '.repeat(4000), charStart: 4000, charEnd: 4100,
      totalChars: 8000,
    }), 100);

    expect(body!.truncated).toBe(true);
    expect(body!.text).toMatch(/showing characters .* of 8000/i);
    expect(body!.charStart).toBeGreaterThan(0);        // a window, not a prefix
  });

  it('serves a SHORT source document whole — windowing is for what does not fit', () => {
    const body = buildServedBody(hit({
      assetKind: 'source', content: 'A short note.', charStart: 0, charEnd: 13, totalChars: 13,
    }), 500);
    expect(body!.truncated).toBe(false);
    expect(body!.text).toContain('A short note.');
  });
});

describe('serving: the budget is a hard ceiling on what is actually delivered', () => {
  it('never exceeds the budget across the whole result set', () => {
    const hits = Array.from({ length: 10 }, (_, i) => hit({
      memoryId: `m${i}`, assetKind: 'source', content: 'z '.repeat(5000), score: 1 - i / 10,
      charStart: 0, charEnd: 100, totalChars: 10000,
    }));

    const served = serveHits(hits, { budgetTokens: 600 });

    expect(served.totalTokens).toBeLessThanOrEqual(600);
  });

  it('spends the budget on the highest-ranked memories first', () => {
    const hits = Array.from({ length: 6 }, (_, i) => hit({
      memoryId: `m${i}`, assetKind: 'source', content: 'z '.repeat(3000), score: 1 - i / 10,
      charStart: 0, charEnd: 100, totalChars: 6000,
    }));

    const served = serveHits(hits, { budgetTokens: 400 });

    expect(served.served[0].memoryId).toBe('m0');
  });

  it('DROPS what it cannot serve viably and records it — no content-free cards', () => {
    // Requiring every candidate to appear manufactures cards carrying a truncation notice and no
    // evidence: tokens spent to teach the model nothing.
    const hits = Array.from({ length: 10 }, (_, i) => hit({
      memoryId: `m${i}`, assetKind: 'source', content: 'z '.repeat(5000), score: 1 - i / 10,
      charStart: 0, charEnd: 100, totalChars: 10000,
    }));

    const served = serveHits(hits, { budgetTokens: 300 });

    expect(served.served.length).toBeLessThan(10);
    // Retrieved, not served — the difference is recorded, not silently forgotten.
    expect(served.retrievedNotServed.length).toBe(10 - served.served.length);
    expect(served.retrievedNotServed).toContain('m9');
  });

  /**
   * The page must be able to CARRY what retrieval found.
   *
   * The allowance rule was "a source document may take at most half of what is LEFT, so one long
   * document cannot eat the page". Against a homogeneous corpus it does the exact opposite of
   * what it says: with ten same-sized sessions the halving is a geometric decay — rank 1 takes
   * 50% of the page, rank 2 25%, rank 3 12.5%, rank 4 6% — so the rule that was meant to stop
   * rank 1 eating the page is what GUARANTEES it.
   *
   * Measured (LoCoMo, 199 questions, round 1): search returned 10 hits on 100% of questions, the
   * model saw a median of 6, and every single row carried a "further memories did not fit" line.
   * Multi-hop accuracy then tracks the number of documents a question needs almost perfectly —
   * 1 doc: 80%, 2 docs: 43%, 3 docs: 13%, 4+ docs: 0/14. The retrieval layer had found the
   * evidence. The page threw it away before the model could read it.
   *
   * The fix is max-min fairness: raise a level L until the budget is spent, give every card
   * min(what it needs, L). Short cards take only what they need and hand the rest back; long
   * cards share the remainder equally. It maximises the WORST-served card, which is precisely
   * the card a multi-document question dies on.
   */
  it('splits the page across the documents instead of halving it away', () => {
    const hits = Array.from({ length: 10 }, (_, i) => hit({
      memoryId: `m${i}`, assetKind: 'source', content: 'z '.repeat(1500), score: 1 - i / 100,
      charStart: 1000, charEnd: 1100, totalChars: 3000,
    }));

    const served = serveHits(hits, { budgetTokens: 4000 });

    // Every document reaches the model. None is a crumb, and none is dropped.
    expect(served.served.length).toBe(10);
    expect(served.retrievedNotServed).toEqual([]);

    const tokens = served.served.map((s) => s.tokens);
    const smallest = Math.min(...tokens);
    const largest = Math.max(...tokens);
    // No geometric decay: the last card is within a whisker of the first, not 1/32 of it.
    expect(smallest).toBeGreaterThan(largest * 0.8);
    // And every card carries a real window, not a 40-token MIN_VIABLE crumb.
    expect(smallest).toBeGreaterThan(200);
    expect(served.totalTokens).toBeLessThanOrEqual(4000);
  });

  it('a card that needs less than its share hands the surplus back to the others', () => {
    const served = serveHits([
      hit({ memoryId: 'short', assetKind: 'source', content: 'z '.repeat(20), score: 0.9, charStart: 0, charEnd: 40, totalChars: 40 }),
      hit({ memoryId: 'long1', assetKind: 'source', content: 'z '.repeat(4000), score: 0.8, charStart: 0, charEnd: 100, totalChars: 8000 }),
      hit({ memoryId: 'long2', assetKind: 'source', content: 'z '.repeat(4000), score: 0.8, charStart: 0, charEnd: 100, totalChars: 8000 }),
    ], { budgetTokens: 1200 });

    const byId = new Map(served.served.map((s) => [s.memoryId, s.tokens]));
    // The short document is served whole and cheaply…
    expect(byId.get('short')).toBeLessThan(50);
    // …and the two long ones split what it did not need — equally, because the retriever rates
    // them equally.
    const a = byId.get('long1') ?? 0;
    const b = byId.get('long2') ?? 0;
    expect(Math.abs(a - b)).toBeLessThanOrEqual(2);
    expect(a).toBeGreaterThan(400);
  });

  /**
   * One allocator, two opposite questions — and it does not have to guess which one it is holding,
   * because the retriever already said so in the scores.
   *
   * A single-document question (LongMemEval: one relevant session in fifty) produces a steep score
   * curve; measured last/top ratio, median 0.64. A union question (LoCoMo: "what books has Tim
   * read") matches every session that mentions books about equally; measured median 0.80, p90 0.90.
   * Uniform splitting served the first kind 14% of the document it needed — the keyhole this file
   * exists to prevent, reintroduced from the other side.
   */
  /**
   * A card far below the best one is not evidence, and the page should not pay for it.
   *
   * This is the RELATIVE floor, and it does two jobs at once. It is what makes "retrieve wide"
   * safe — width 30 handed the page thirty candidates and the only thing rationing them was a
   * 220-token crumb floor, so LongMemEval served THIRTY cards at 15% of each document and lost 14
   * points (82% -> 68%) to the keyhole it had just climbed out of. A floor on crumbs stops
   * crumbs; it does not stop MEDIOCRITY.
   *
   * And it is scale-free, which the absolute cosine floor (SEARCH_MIN_SIMILARITY) is not: a
   * hand-tuned constant in a model-private score scale silently guts retrieval on every embedding
   * swap, and has twice. A ratio to the best hit in THIS result set has no such constant to get
   * wrong.
   *
   * Measured on the two benchmarks' real score distributions, one rule gives them opposite pages,
   * because their retrievers believe different things:
   *
   *     floor=0.7   LongMemEval:  5 cards, ~2160 tokens each — whole documents
   *                 LoCoMo:      23 cards, ~470 tokens each — every session, windowed on its match
   */
  it('drops a card the retriever rates far below the best — mediocrity is not evidence', () => {
    const doc = (id: string, score: number) => hit({
      memoryId: id, assetKind: 'source', content: 'z '.repeat(3000), score,
      charStart: 3000, charEnd: 3100, totalChars: 6000,
    });

    const served = serveHits(
      [doc('strong', 0.9), doc('close', 0.75), doc('weak', 0.5), doc('weaker', 0.3)],
      { budgetTokens: 8000 },
    );
    const ids = served.served.map((s) => s.memoryId);
    expect(ids).toContain('strong');
    expect(ids).toContain('close');      // 0.83 of the best — still in the conversation
    expect(ids).not.toContain('weak');   // 0.56 — not evidence, and it would cost half a document
    expect(ids).not.toContain('weaker');
    // Dropped, not forgotten: the caller still learns what retrieval found and the page refused.
    expect(served.retrievedNotServed).toEqual(expect.arrayContaining(['weak', 'weaker']));
    // And what survived is served WHOLE, because it no longer shares the page with noise.
    expect(served.served.every((s) => !s.truncated)).toBe(true);
  });

  it('rations documents, not curated facts — a cheap atomic memory is never mediocre', () => {
    const served = serveHits([
      hit({
        memoryId: 'session', assetKind: 'source', content: 'z '.repeat(3000), score: 0.9,
        charStart: 0, charEnd: 100, totalChars: 6000,
      }),
      // Well below the floor, and it does not matter: it competes for nothing. An atomic memory is
      // one self-contained fact, served whole or not at all, for a handful of tokens — and it is
      // the thing this product most wants the model to see.
      hit({ memoryId: 'fact', assetKind: 'atomic', content: 'We ship on Fridays.', score: 0.2 }),
    ], { budgetTokens: 8000 });

    expect(served.served.map((s) => s.memoryId)).toEqual(expect.arrayContaining(['session', 'fact']));
  });

  it('keeps a flat field whole — nothing is far below the best', () => {
    const doc = (id: string, score: number) => hit({
      memoryId: id, assetKind: 'source', content: 'z '.repeat(3000), score,
      charStart: 3000, charEnd: 3100, totalChars: 6000,
    });

    const served = serveHits(
      [doc('a', 0.50), doc('b', 0.48), doc('c', 0.46), doc('d', 0.44), doc('e', 0.42)],
      { budgetTokens: 8000 },
    );
    // A union question's evidence is spread across all of them and they all say so.
    expect(served.served).toHaveLength(5);
    expect(served.retrievedNotServed).toEqual([]);
  });

  it('gives depth to a dominant hit and breadth to a flat field', () => {
    const doc = (id: string, score: number) => hit({
      memoryId: id, assetKind: 'source', content: 'z '.repeat(3000), score,
      charStart: 3000, charEnd: 3100, totalChars: 6000,
    });

    const steep = serveHits(
      [doc('a', 0.9), doc('b', 0.3), doc('c', 0.28), doc('d', 0.26)],
      { budgetTokens: 4000 },
    );
    const steepTokens = new Map(steep.served.map((s) => [s.memoryId, s.tokens]));
    // The card the retriever is confident about gets read properly, not rationed into a keyhole.
    expect(steepTokens.get('a')).toBeGreaterThan((steepTokens.get('d') ?? 0) * 2.5);

    const flat = serveHits(
      [doc('a', 0.5), doc('b', 0.48), doc('c', 0.47), doc('d', 0.45)],
      { budgetTokens: 4000 },
    );
    const flatTokens = [...flat.served.map((s) => s.tokens)];
    // Nothing to be confident about: spread the page, which is what a union answer needs.
    expect(Math.min(...flatTokens)).toBeGreaterThan(Math.max(...flatTokens) * 0.85);
  });

  it('a short atomic fact still gets served when a long document exhausted the budget', () => {
    const served = serveHits([
      hit({ memoryId: 'doc', assetKind: 'source', content: 'z '.repeat(5000), score: 0.9, charStart: 0, charEnd: 50, totalChars: 10000 }),
      hit({ memoryId: 'fact', assetKind: 'atomic', content: 'We ship on Fridays.', score: 0.4 }),
    ], { budgetTokens: 200 });

    expect(served.served.map((s) => s.memoryId)).toContain('fact');
  });
});

/**
 * SERVE_MIN_REGION_CHARS is the readable-window floor that stopped multi-region serving from
 * shredding small cards (the 79.4% -> 62.8% LoCoMo night). An unvalidated parse silently DISABLES
 * that protection: NaN makes the shed-loop condition (`usable / windows < MIN_WINDOW`) false
 * forever, and a negative or tiny value approves any sliver. Garbage config must mean the DEFAULT,
 * not "protection off".
 */
describe('SERVE_MIN_REGION_CHARS is validated, garbage means default', () => {
  afterEach(() => { delete process.env.SERVE_MIN_REGION_CHARS; });

  const content = 'q '.repeat(4000); // 8000 chars, far larger than any budget below
  const multiRegionHit = () => ({
    ...hit({
      assetKind: 'source', content, score: 0.9,
      charStart: 500, charEnd: 520, totalChars: content.length,
    }),
    matchPositions: [
      { start: 500, end: 520 },
      { start: 4000, end: 4020 },
      { start: 7500, end: 7520 },
    ],
  });
  const showingOf = (text: string): number => (
    Number(/showing (\d+)\]/.exec(text)?.[1] ?? -1)
  );

  it('NaN and negative values behave exactly like the unset default', () => {
    const budget = 450;
    const byDefault = buildServedBody(multiRegionHit(), budget)!;

    process.env.SERVE_MIN_REGION_CHARS = 'banana';
    const withNaN = buildServedBody(multiRegionHit(), budget)!;
    process.env.SERVE_MIN_REGION_CHARS = '-50';
    const withNegative = buildServedBody(multiRegionHit(), budget)!;

    // The default sheds to fewer, readable windows on this budget — the protection is ACTIVE…
    expect(showingOf(byDefault.text)).toBeLessThan(3);
    expect(showingOf(byDefault.text)).toBeGreaterThan(0);
    // …and a garbage value must not quietly switch it off.
    expect(showingOf(withNaN.text)).toBe(showingOf(byDefault.text));
    expect(showingOf(withNegative.text)).toBe(showingOf(byDefault.text));
  });

  it('a sane override still works', () => {
    process.env.SERVE_MIN_REGION_CHARS = '300';
    const body = buildServedBody(multiRegionHit(), 450)!;
    // At a 300-char floor the same budget can afford all three regions.
    expect(showingOf(body.text)).toBe(3);
  });
});
