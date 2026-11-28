/**
 * servingService — how much of a memory the model actually gets to see.
 *
 * `search_memory` used to hand back `hit.snippet`: the single best-MATCHING chunk. For a short
 * curated memory that IS the memory, so nothing looked wrong. For a long one — an imported
 * document, a captured session — the agent got a ~400-word keyhole onto up to 8000 characters,
 * with no indication that anything was missing.
 *
 * Measured on LongMemEval-S (500/500, bench/results/2026-07-14): 144 of 470 answerable questions
 * (30.6%) were answered WRONGLY WITH ALL THE EVIDENCE ALREADY RETRIEVED. 82 of those are
 * aggregation questions, and every single one undercounts — "at least two model kits" when there
 * were five, "5 days" when the answer was 8. The evidence sessions had all come back. Each
 * contributed one fragment, so the model counted what it could see. Seven answers hedge out loud
 * ("at least N"): it could tell it was holding a fragment and had no way to ask for the rest.
 *
 * Two kinds, two strategies:
 *   ATOMIC — one self-contained fact, one chunk by construction. Served WHOLE, or dropped. Never
 *            partial: half a fact delivered as a whole fact is a fabrication, and nothing
 *            downstream could detect it.
 *   SOURCE — a document. Served as a window CENTRED ON THE MATCH, with both sides of context and
 *            an explicit statement of where the window sits. Never a prefix: `content.slice(0, N)`
 *            drops a hit at character 4000 entirely, which is worse than the keyhole it replaces.
 */

/**
 * Token estimate. Deliberately an ESTIMATE, and the contract says so rather than promising a
 * "hard token ceiling" it cannot keep: estimators under-count CJK, code and structured ids —
 * exactly our content. The budget therefore carries headroom, and the benchmark records the
 * provider's real usage so this error is measured rather than assumed.
 */
export const estimateTokens = (text: string): number => Math.ceil((text ?? '').length / 3.5);

/** Headroom for estimator error. A ceiling enforced by a guess needs slack, or it is not a ceiling. */
const BUDGET_HEADROOM = 0.9;

/**
 * A bound that CANNOT be wrong.
 *
 * `estimateTokens` divides by a constant, which under-counts CJK, code and structured ids —
 * exactly our content. So the token ceiling is an estimate with headroom, and this sits behind it:
 * a hard cap on the bytes actually delivered. If the estimator is badly wrong for some corpus, the
 * context still cannot blow up, because bytes are not a guess.
 */
export const servingByteCeiling = (): number => {
  const raw = Number(process.env.MCP_SERVE_BYTE_CEILING);
  return Number.isFinite(raw) && raw > 0 ? raw : 64_000;
};

/** Below this a window carries no usable evidence — better to drop the card than spend tokens on it. */
const MIN_VIABLE_TOKENS = 40;

/** Chars below which a region window shows the match with no context at all — not evidence. */
const MIN_VIABLE_WINDOW = 140;

/**
 * What a page of `k` memories costs.
 *
 * k and this budget are ONE decision, and for a long time they disagreed. `search_memory` returns
 * 10 memories; the corpus it returns them from has a median SOURCE document of ~6,650 characters
 * (~1,900 tokens), so ten of them served whole is ~19,000 tokens. The budget was 4,000. The page
 * therefore could not carry what the tool promised, and the shortfall did not surface as an error
 * — it surfaced as evidence silently missing from the model's context, which reads exactly like a
 * memory system that failed to remember. Measured: the median served document showed 14% of
 * itself, and LongMemEval questions whose evidence was retrieved IN FULL were still answered
 * wrongly 18 times in 20.
 *
 * 12,000 tokens is the honest floor for k=10 on documents this size: enough that the strong card
 * of a single-document question is served nearly whole, and that ten comparable cards of a union
 * question each keep a real window. It is not free, and it is not meant to look free — serving
 * cost is REPORTED (bench `contextTokens`, A19) rather than traded silently against accuracy. An
 * instance that wants a cheaper page should lower k, which is the same decision said honestly.
 */
export const servingBudgetTokens = (): number => {
  const raw = Number(process.env.MCP_SERVE_BUDGET_TOKENS);
  return Number.isFinite(raw) && raw > 0 ? raw : 12_000;
};

export interface ServableHit {
  memoryId: string;
  title: string;
  snippet: string;
  /** Decrypted content. Loaded ONLY after the access policy has passed — see searchMemories. */
  content?: string;
  score: number;
  assetKind: 'atomic' | 'source';
  /** Character span of the matching chunk, into `content`. */
  charStart?: number;
  charEnd?: number;
  totalChars?: number;
  /**
   * EVERY matched region in this document, strongest first (charStart/charEnd is [0]).
   * When more than one chunk of a source matched, serving must either show them all or
   * say how many it is not showing — a COUNT/SUM answered from the best match alone is
   * the measured signature failure ("$65 of $185", asserted confidently).
   */
  matchPositions?: Array<{ start: number; end: number }>;
  /**
   * Pulled in by the entity-expansion lane rather than by the query. It is scored below every
   * organic hit ON PURPOSE, so the relative floor does not judge it.
   */
  viaExpansion?: boolean;
}

export interface ServedBody {
  memoryId: string;
  text: string;
  truncated: boolean;
  charStart: number;
  charEnd: number;
  totalChars: number;
  tokens: number;
}

const tokensToChars = (tokens: number): number => Math.floor(tokens * 3.5);

/**
 * The cursor a truncation notice hands the model, so it can continue from exactly where the window
 * stopped. Opaque and versioned for the same reason get_source_window's is: a bare offset makes
 * the model responsible for a coordinate system it does not own, and we have already changed that
 * system once.
 */
const CURSOR_VERSION = 1;
export const cursorFor = (memoryId: string, offset: number): string => (
  Buffer.from(JSON.stringify({ v: CURSOR_VERSION, id: memoryId, o: offset })).toString('base64url')
);

/**
 * Render one memory into the body the model will see, within `budgetTokens`.
 * Returns null when it cannot be served viably — the caller drops it and records it, rather than
 * emitting a card with a truncation notice and no evidence.
 */
export function buildServedBody(hit: ServableHit, budgetTokens: number): ServedBody | null {
  const content = hit.content ?? hit.snippet ?? '';
  const totalChars = hit.totalChars ?? content.length;
  const budgetChars = tokensToChars(budgetTokens);

  if (budgetTokens < MIN_VIABLE_TOKENS && content.length > budgetChars) return null;

  // ATOMIC: whole or nothing. There is no honest partial rendering of a fact.
  if (hit.assetKind === 'atomic') {
    if (content.length > budgetChars) return null;
    return {
      memoryId: hit.memoryId,
      text: content,
      truncated: false,
      charStart: 0,
      charEnd: content.length,
      totalChars,
      tokens: estimateTokens(content),
    };
  }

  // SOURCE: it fits, serve it whole.
  if (content.length <= budgetChars) {
    return {
      memoryId: hit.memoryId,
      text: content,
      truncated: false,
      charStart: 0,
      charEnd: content.length,
      totalChars,
      tokens: estimateTokens(content),
    };
  }

  // SOURCE, too long, MULTIPLE matched regions: serve them all, or say what is missing.
  // The single-window path below fixed "serve the memory, not the chunk"; this is the same
  // contract one level up — serve the MATCHES, not the best match. An aggregation question
  // whose evidence sits in three regions of one document must never receive one region
  // with no marker that two more matched.
  const distinctRegions = (hit.matchPositions ?? [])
    .filter((p) => Number.isFinite(p.start) && Number.isFinite(p.end) && p.end > p.start);
  if (distinctRegions.length > 1) {
    const multi = buildMultiRegionBody(hit, content, totalChars, distinctRegions, budgetTokens);
    if (multi) return multi;
  }

  // SOURCE, too long: a window CENTRED ON THE MATCH, with context on both sides.
  //
  // This is the line the whole file exists for. A prefix (`content.slice(0, budgetChars)`) would
  // satisfy every "is it truncated / is it labelled" check and still lose a hit at character
  // 4000 — a fix strictly worse than the keyhole. The first draft of the contract permitted
  // exactly that.
  const matchStart = Math.max(0, Math.min(hit.charStart ?? 0, content.length));
  const matchEnd = Math.max(matchStart, Math.min(hit.charEnd ?? matchStart, content.length));
  const matchMid = Math.floor((matchStart + matchEnd) / 2);

  const notice = (from: number, to: number): string => (
    `\n[showing characters ${from}-${to} of ${totalChars}; call get_source_window with `
    + `id=${hit.memoryId} and cursor=${cursorFor(hit.memoryId, to)} to read on]`
  );
  // The notice is part of what the model pays for, so it comes out of the budget, not on top.
  const reserve = estimateTokens(notice(totalChars, totalChars));
  const windowChars = Math.max(0, tokensToChars(Math.max(0, budgetTokens - reserve)));
  if (windowChars < 40) return null;

  let from = Math.max(0, matchMid - Math.floor(windowChars / 2));
  let to = Math.min(content.length, from + windowChars);
  from = Math.max(0, to - windowChars);          // re-centre if we clamped at the end

  // Never cut the match itself out of its own window.
  if (matchStart < from || matchEnd > to) {
    from = Math.max(0, Math.min(matchStart, content.length - windowChars));
    to = Math.min(content.length, from + windowChars);
  }

  const text = content.slice(from, to) + notice(from, to);
  return {
    memoryId: hit.memoryId,
    text,
    truncated: true,
    charStart: from,
    charEnd: to,
    totalChars,
    tokens: estimateTokens(text),
  };
}

/**
 * Windows centred on each matched region, merged where they overlap, budget split evenly.
 * Falls back to the strongest region alone — WITH an honest count — when the budget cannot
 * cover them all. Returns null only when not even one region fits; the caller then uses the
 * single-window path, which may still fail viability on its own terms.
 */
function buildMultiRegionBody(
  hit: ServableHit,
  content: string,
  totalChars: number,
  regions: Array<{ start: number; end: number }>,
  budgetTokens: number,
): ServedBody | null {
  const matchCount = regions.length;
  const header = (showing: number): string => (
    `[${matchCount} matched regions in this document; showing ${showing}]\n`
  );
  const notice = (to: number): string => (
    `\n[call get_source_window with id=${hit.memoryId} and cursor=${cursorFor(hit.memoryId, to)} to read on]`
  );
  const reserve = estimateTokens(header(matchCount)) + estimateTokens(notice(totalChars))
    + matchCount * estimateTokens(`\n[characters ${totalChars}-${totalChars} of ${totalChars}]\n`);
  const usableChars = Math.max(0, tokensToChars(Math.max(0, budgetTokens - reserve)));

  // How many regions can each get a viable window? Prefer covering ALL matches; shed from
  // the weakest end when the budget cannot, and say so in the header.
  //
  // MIN_WINDOW is what a region needs to be READ, not merely to be non-empty. It was 140 chars,
  // which is a bound against a window of zero context rather than against an unreadable one — a
  // chunk is ~645 chars, so 140 cannot hold the matched sentence, let alone the context that makes
  // it mean anything. The check therefore never fired: a card with 1,600 usable chars and six
  // matched regions passed it six times over, at 266 chars each, and served six shards.
  //
  // That is not hypothetical. The night multi-region serving came alive, LoCoMo fell from 79.4% to
  // 62.8% — single-hop 83%->64%, temporal 69%->47%, multi-hop 54%->29% — with the marker firing on
  // 164 of 199 pages. Its cards are small (24 share a page), so "show every matched region"
  // shredded every one of them. LongMemEval, whose cards are large (5 share a page), went UP:
  // 76% -> 80%. Same rule, opposite outcomes, and the difference was whether the card could afford
  // what the rule was spending.
  //
  // So: show as many regions as this card can afford at a readable size, and say honestly how many
  // it is not showing. A page that shows one region well beats a page that shows six illegibly.
  // 1,200 chars, not 600, and the number comes from the chunker rather than from taste: a chunk is
  // ~645 characters, so a region that is READ — the matched sentence plus enough either side to
  // mean something — is a chunk with context, roughly double. At 600 a 1,600-char card still split
  // itself in two and lost 3 points of LoCoMo to the halves; at 1,200 it keeps one coherent window,
  // while a 7,000-char card still shows five regions at 1,400 each and keeps its aggregation
  // answer. Same rule, and now the card can actually afford what the rule spends.
  // Validated, not merely parsed: NaN would make the shed-loop condition below false forever and
  // a negative/tiny value approves any sliver — either way the readable-window protection is
  // silently OFF, which is the exact 79.4%->62.8% failure this floor exists to prevent. Garbage
  // config means the default; the floor of MIN_VIABLE_WINDOW keeps an override from undercutting
  // the "carries any evidence at all" bound.
  const rawMinWindow = Number.parseInt(process.env.SERVE_MIN_REGION_CHARS ?? '', 10);
  const MIN_WINDOW = Number.isFinite(rawMinWindow) && rawMinWindow >= MIN_VIABLE_WINDOW
    ? rawMinWindow
    : 1200;
  // A card too small for even ONE window carries no evidence — drop it, and let the caller record
  // it as retrieved-not-served. But a card that can only afford ONE region still SHOWS that region
  // and still says how many it is hiding: telling the model it is holding a fragment is the point
  // of the header, and it matters most exactly when the fragment is all there is room for.
  if (usableChars < MIN_VIABLE_WINDOW) return null;

  const windowsFor = (count: number, per: number): Array<{ from: number; to: number }> => {
    const chosen = regions.slice(0, count).map((r) => {
      const mid = Math.floor((Math.max(0, r.start) + Math.min(r.end, content.length)) / 2);
      let from = Math.max(0, mid - Math.floor(per / 2));
      const to = Math.min(content.length, from + per);
      from = Math.max(0, to - per);
      return { from, to };
    }).sort((a, b) => a.from - b.from);

    // Merge overlapping windows rather than paying for the same characters twice.
    const out: Array<{ from: number; to: number }> = [];
    for (const w of chosen) {
      const last = out[out.length - 1];
      if (last && w.from <= last.to) last.to = Math.max(last.to, w.to);
      else out.push({ ...w });
    }
    return out;
  };

  // Viability is judged AFTER the merge, not before it. Two regions 30 characters apart cost ONE
  // window, so shedding one of them on the pre-merge arithmetic gives up a region that was free —
  // which is exactly what a card with three matches, two of them adjacent, lost.
  let take = matchCount;
  let merged = windowsFor(take, Math.floor(usableChars / take));
  while (take > 1 && usableChars / merged.length < MIN_WINDOW) {
    take -= 1;
    merged = windowsFor(take, Math.floor(usableChars / take));
  }
  // Spend the budget the merge freed: the surviving windows grow into it rather than leaving the
  // page half empty.
  const per = Math.floor(usableChars / Math.max(1, merged.length));
  merged = windowsFor(take, per);

  const segments = merged.map((w) => (
    `[characters ${w.from}-${w.to} of ${totalChars}]\n${content.slice(w.from, w.to)}`
  ));
  const lastEnd = merged[merged.length - 1].to;
  const text = header(take) + segments.join('\n') + (lastEnd < content.length ? notice(lastEnd) : '');
  return {
    memoryId: hit.memoryId,
    text,
    truncated: true,
    charStart: merged[0].from,
    charEnd: lastEnd,
    totalChars,
    tokens: estimateTokens(text),
  };
}

export interface ServeResult {
  served: ServedBody[];
  /** Retrieved, but the budget could not carry it. Recorded, never silently forgotten. */
  retrievedNotServed: string[];
  /** Machine-readable reason per dropped candidate for Retrieval Trace. */
  selectionOutcomes: Record<string, 'below_floor' | 'budget_cut'>;
  totalTokens: number;
}

/**
 * The smallest window worth a card. Below this a "served" memory is a label and a truncation
 * notice — tokens spent to teach the model nothing — so we serve FEWER memories properly rather
 * than more of them uselessly, and say which ones we dropped.
 */
const MIN_CARD_TOKENS = 220;

/**
 * How far below the BEST hit a card may score and still earn a place on the page.
 *
 * The crumb floor above stops crumbs; it does not stop mediocrity. When retrieval widened to 30
 * candidates, nothing rationed them but that floor, so LongMemEval served thirty cards at 15% of
 * each document and gave back 14 points (82% -> 68%) to the very keyhole the serving contract
 * exists to prevent. A card the retriever rates half as well as its best is not evidence, and
 * paying half a document for it costs the evidence that IS there.
 *
 * Relative, not absolute — this is the same lesson SEARCH_MIN_SIMILARITY taught twice. A constant
 * in a model-private score scale has to be re-tuned for every embedding model, and when it is
 * wrong it is wrong SILENTLY, by returning less. A ratio to the best hit in this result set has no
 * such constant, so it cannot be mis-set by a model swap.
 *
 * Measured on the two benchmarks' real distributions, 0.7 hands them opposite pages from one rule:
 * LongMemEval (one relevant session in fifty) keeps ~5 cards and serves them WHOLE; LoCoMo (a
 * union spread across a dialogue) keeps ~23 and windows each on its own match.
 */
const relativeFloor = (): number => {
  const raw = Number(process.env.SERVE_RELATIVE_FLOOR);
  return Number.isFinite(raw) && raw >= 0 && raw < 1 ? raw : 0.7;
};

/**
 * How many tokens each hit would need to be served in full.
 */
const demandOf = (hit: ServableHit): number => estimateTokens(hit.content ?? '');

/**
 * Split the page across the hits by WATER-FILLING, weighted by what the retriever believes.
 *
 * Raise a level until the budget is spent; each hit takes min(what it needs, its share of the
 * level). A hit that needs less takes only that and its surplus flows to the others. The share is
 * proportional to the hit's score, so this is one allocator that handles two opposite shapes of
 * question WITHOUT having to guess which one it is looking at — because the retriever has already
 * said, in the scores:
 *
 *   - A question whose answer lives in ONE document (LongMemEval: 50 sessions of history, one of
 *     them relevant) produces a steep score curve — measured last/top ratio, median 0.64. The
 *     strong card gets the depth it needs.
 *   - A question whose answer is the UNION of many documents (LoCoMo: "what books has Tim read")
 *     matches every session that mentions books about equally — measured ratio median 0.80, p90
 *     0.90. A flat curve spreads the page evenly, which is what a union needs.
 *
 * Equal scores reduce this exactly to max-min fairness, which maximises the worst-served card.
 *
 * The rule this replaces was "a source document may take at most half of what is LEFT", written
 * to stop one long document eating the page. Against a homogeneous corpus it did the opposite of
 * what it says. Halving what remains, over ten same-sized sessions, is a geometric decay: rank 1
 * takes 50% of the page, rank 2 25%, rank 3 12.5%, rank 4 6%. The rule meant to stop rank 1
 * eating the page is what guaranteed it — measured on LoCoMo, search returned 10 hits on 100% of
 * questions and the model saw a median of 6, with multi-hop accuracy collapsing exactly as the
 * number of documents a question needs rises (1 doc 80%, 2 docs 43%, 3 docs 13%, 4+ docs 0/14).
 * Retrieval had the evidence; the page threw it away before the model could read it.
 */
const fairAllowances = (hits: ServableHit[], budget: number): number[] => {
  const demands = hits.map(demandOf);
  // A non-positive score carries no belief; it still gets a share, just the smallest one.
  const weights = hits.map((h) => Math.max(h.score, 1e-6));
  const allowances = new Array<number>(hits.length).fill(0);
  const unsettled = new Set(hits.map((_, i) => i));
  let pot = budget;

  while (unsettled.size > 0) {
    const weightLeft = [...unsettled].reduce((sum, i) => sum + weights[i], 0);
    const level = pot / weightLeft;
    const shareOf = (i: number) => Math.floor(level * weights[i]);
    // Everyone still in the pool wants at least its share: hand out the shares and stop.
    const satisfied = [...unsettled].filter((i) => demands[i] <= shareOf(i));
    if (satisfied.length === 0) {
      for (const i of unsettled) allowances[i] = shareOf(i);
      break;
    }
    // Someone needs less than its share — settle it at cost, return the surplus to the pot.
    for (const i of satisfied) {
      allowances[i] = demands[i];
      pot -= demands[i];
      unsettled.delete(i);
    }
  }
  return allowances;
};

/**
 * Fill the page under a token budget.
 *
 * Highest-ranked first; whatever cannot be served viably is DROPPED and recorded as
 * `retrievedNotServed`. Requiring every candidate to appear — as the first draft did — produces
 * cards carrying a truncation notice and no evidence: tokens spent to teach the model nothing.
 */
export function serveHits(
  hits: ServableHit[],
  options: { budgetTokens?: number } = {},
): ServeResult {
  const budget = Math.floor((options.budgetTokens ?? servingBudgetTokens()) * BUDGET_HEADROOM);
  const ordered = [...hits].sort((a, b) => b.score - a.score);

  // The RELATIVE floor: a card the retriever rates far below its best is not evidence, and the
  // half-document it would cost belongs to the evidence that is. An expansion sibling is exempt,
  // and must be: it enters BELOW every organic hit by construction (it did not match the query —
  // that is the whole point of it), so judging it by the cosine it was never selected on would
  // delete the one candidate the lane exists to add. It earns its slot on a rare shared entity
  // instead, and a reserved quota already caps how many can.
  //
  // It rations SOURCE documents, which are what compete for the page. An atomic fact does not
  // compete: it is one self-contained memory, it is served whole or not at all, and it costs a
  // handful of tokens — dropping it saves nothing and loses a curated fact, which is the thing
  // this product most wants the model to see. That distinction is the whole shape of this file,
  // and the floor keeps it.
  const best = ordered[0]?.score ?? 0;
  const cutoff = best * relativeFloor();
  const rationed = (h: ServableHit) => h.assetKind === 'source' && !h.viaExpansion;
  const mediocre = ordered.filter((h) => rationed(h) && h.score < cutoff);
  const kept = ordered.filter((h) => !rationed(h) || h.score >= cutoff);

  // Trim by RANK until every card that must be WINDOWED gets a window worth reading. Only
  // truncated cards are rationed: a memory small enough to be served whole costs what it costs
  // and starves nobody, so it is never what we drop — that was the bug in the first draft of
  // this trim, which counted an atomic fact against the page's capacity and evicted it to make
  // room for a document that did not need the space.
  //
  // When even a single card cannot reach the floor, we serve it anyway: at that point the budget
  // is simply too small, and the honest move is one truncated card plus a truthful record of
  // everything we could not show — not an empty page.
  const candidates = [...kept];
  let allowances = fairAllowances(candidates, budget);
  const retrievedNotServed: string[] = mediocre.map((h) => h.memoryId);
  const selectionOutcomes: Record<string, 'below_floor' | 'budget_cut'> = Object.fromEntries(
    mediocre.map((hit) => [hit.memoryId, 'below_floor' as const]),
  );
  const isStarved = (i: number) => (
    allowances[i] < demandOf(candidates[i]) && allowances[i] < MIN_CARD_TOKENS
  );
  while (candidates.length > 1 && candidates.some((_, i) => isStarved(i))) {
    const truncated = candidates
      .map((_, i) => i)
      .filter((i) => allowances[i] < demandOf(candidates[i]));
    if (truncated.length <= 1) break;
    const [evicted] = candidates.splice(truncated[truncated.length - 1], 1);
    retrievedNotServed.push(evicted.memoryId);
    selectionOutcomes[evicted.memoryId] = 'budget_cut';
    allowances = fairAllowances(candidates, budget);
  }

  const byteCeiling = servingByteCeiling();
  const served: ServedBody[] = [];
  let spent = 0;
  let bytes = 0;

  candidates.forEach((hit, i) => {
    const remaining = budget - spent;
    if (remaining <= 0 || bytes >= byteCeiling) {
      retrievedNotServed.push(hit.memoryId);
      selectionOutcomes[hit.memoryId] = 'budget_cut';
      return;
    }

    const body = buildServedBody(hit, Math.min(allowances[i], remaining));
    if (!body) {
      retrievedNotServed.push(hit.memoryId);
      selectionOutcomes[hit.memoryId] = 'budget_cut';
      return;
    }

    // The byte bound is checked against what would ACTUALLY be delivered, not against the estimate
    // that produced it. That is the entire reason it exists.
    const bodyBytes = Buffer.byteLength(body.text, 'utf8');
    if (bytes + bodyBytes > byteCeiling) {
      retrievedNotServed.push(hit.memoryId);
      selectionOutcomes[hit.memoryId] = 'budget_cut';
      return;
    }

    served.push(body);
    spent += body.tokens;
    bytes += bodyBytes;
  });

  return { served, retrievedNotServed, selectionOutcomes, totalTokens: spent };
}
