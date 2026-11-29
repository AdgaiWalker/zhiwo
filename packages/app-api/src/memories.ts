import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  BASES, FACETS, KINDS, PROFICIENCIES, SELF_FACETS, SkillStore, EntityStore, VISIBILITIES,
  acceptVoiceSamples, analyzeVoice, compileJournalDay, compileSessionOrPack, consolidateEntities, defaultSpaceFor,
  embedderFromEnv, entityPage, listJournalDays, listVoiceContexts, parseAsOf, readProposedNow, readReceipts, recall, recallAsOf,
  resolveProject, statePath, suggestEntities, timeline, writeEntityPage, writeJournalViews, writeVoiceCard, writeVoicePage,
  type Basis, type EntityKind, type Facet, type Item, type Kind, type Proficiency, type Status, type Visibility,
  type VoiceSample,
} from '@zhiwo/core';
import { readRawDoc, withVault } from './context.js';
import { resolveDocPath } from './governance.js';
import type { AppRuntimeHooks } from './types.js';

export async function listSpaces(hooks: AppRuntimeHooks): Promise<string[]> {
  return withVault(hooks, (vault) => {
    const set = new Set<string>(['personal', 'work']);
    for (const h of vault.list({ statuses: ['active', 'hypothesis', 'superseded', 'retracted', 'forgotten'], limit: 100_000 })) {
      set.add(h.item.space);
    }
    return [...set].sort();
  });
}

export interface MemoryQueryInput {
  query?: string;
  space?: string;
  facet?: Facet;
  status?: Status;
  context?: string;
  asOf?: string;
  limit?: number;
}

export async function queryMemories(hooks: AppRuntimeHooks, input: MemoryQueryInput = {}) {
  return withVault(hooks, async (vault) => {
    const policy = vault.policy('cli');
    const q = (input.query ?? '').trim();
    const limit = input.limit ?? 80;
    const spaces = input.space ? [input.space] : undefined;
    const facets = input.facet ? [input.facet] : undefined;

    if (input.asOf?.trim()) {
      const asOf = parseAsOf(input.asOf.trim());
      if (!asOf) throw new Error('历史日期格式应为 YYYY-MM-DD');
      if (q) {
        const res = await recallAsOf(vault, policy, q, asOf, {
          spaces, facets, context: input.context, limit, receipt: false, embedder: embedderFromEnv(),
        });
        return { items: res.items, degraded: res.degraded, asOf: asOf.toISOString(), pins: vault.config().contextPacks?.pins ?? {} };
      }
      const hits = vault.list({ spaces, facets, statuses: ['active', 'superseded'], limit: 500 });
      const ts = asOf.toISOString();
      const items: Item[] = [];
      for (const h of hits) {
        const snap = vault.snapshotAt(h.item, asOf);
        const start = snap.validFrom ?? snap.created;
        const end = snap.validTo;
        if (start <= ts && (!end || end > ts)) items.push(snap);
        if (items.length >= limit) break;
      }
      return { items, asOf: ts, pins: vault.config().contextPacks?.pins ?? {} };
    }

    if (q) {
      const res = await recall(vault, policy, q, {
        spaces, facets, context: input.context, limit, receipt: false, embedder: embedderFromEnv(),
      });
      return { items: res.items, degraded: res.degraded, pins: vault.config().contextPacks?.pins ?? {} };
    }

    const statuses: Status[] = input.status ? [input.status] : ['active', 'hypothesis'];
    const items = vault.list({ spaces, facets, statuses, limit }).map((h) => h.item);
    return { items, pins: vault.config().contextPacks?.pins ?? {} };
  });
}

export async function getMemoryDetail(hooks: AppRuntimeHooks, id: string) {
  return withVault(hooks, async (vault) => {
    const found = vault.get(id);
    if (!found) throw new Error(`没有找到记录 ${id}`);
    const revisions = vault.revisions(id);
    const receipts = readReceipts(vault, { id, limit: 30 });
    const tl = await timeline(vault, vault.policy('cli'), found.item.title || found.item.body.slice(0, 40), {
      spaces: [found.item.space], facets: [found.item.facet], receipt: false, limit: 20,
    });

    const sourceQuotes: { ref: string; quote?: string; excerpt?: string; source?: string }[] = [];
    for (const ev of found.item.evidence) {
      if (!ev.ref.startsWith('source:')) {
        sourceQuotes.push({ ref: ev.ref, quote: ev.quote });
        continue;
      }
      const rest = ev.ref.slice('source:'.length);
      const colon = rest.indexOf(':');
      if (colon > 0) {
        const client = rest.slice(0, colon);
        const sid = rest.slice(colon + 1);
        const src = vault.sources.find(`${client}:${sid}`);
        let excerpt: string | undefined;
        if (src && ev.quote) {
          const hit = src.turns.find((t) => t.text.includes(ev.quote!));
          excerpt = hit?.text.slice(0, 400);
        } else if (src) {
          excerpt = src.turns.slice(0, 3).map((t) => `[${t.role}] ${t.text}`).join('\n').slice(0, 400);
        }
        sourceQuotes.push({ ref: ev.ref, quote: ev.quote, excerpt, source: src ? `${src.client}:${src.id}` : undefined });
      }
    }

    return {
      item: found.item,
      path: found.path,
      revisions,
      receipts,
      timeline: tl.items,
      sourceQuotes,
    };
  });
}

export async function createMemory(
  hooks: AppRuntimeHooks,
  input: {
    body: string;
    title?: string;
    facet: Facet;
    space?: string;
    kind?: Kind;
    basis?: Basis;
    visibility?: Visibility;
    tags?: string[];
    appliesTo?: string[];
    proficiency?: Proficiency;
    supersedes?: string;
    cwd?: string;
  },
) {
  return withVault(hooks, (vault) => {
    const space = input.space || defaultSpaceFor(input.facet, input.cwd ? resolveProject(input.cwd) : null);
    const res = vault.remember({
      body: input.body,
      title: input.title,
      facet: input.facet,
      space,
      kind: input.kind,
      basis: input.basis ?? 'stated',
      visibility: input.visibility ?? 'agents',
      tags: input.tags,
      appliesTo: input.appliesTo,
      proficiency: input.proficiency,
      supersedes: input.supersedes,
      source: 'user',
      scan: false,
    });
    return res;
  });
}

export async function updateMemory(
  hooks: AppRuntimeHooks,
  id: string,
  patch: { body?: string; title?: string; visibility?: Visibility; facet?: Facet; tags?: string[]; appliesTo?: string[]; proficiency?: Proficiency | null },
) {
  return withVault(hooks, (vault) => vault.updateItem(id, patch));
}

export async function pinMemory(hooks: AppRuntimeHooks, opts: { id?: string; scope?: string; unpin?: boolean; contextPacksEnabled?: boolean }) {
  return withVault(hooks, (vault) => {
    if (opts.contextPacksEnabled !== undefined) {
      vault.setContextPacks(opts.contextPacksEnabled);
    }
    if (opts.id) {
      if (opts.unpin) vault.unpin(opts.id, opts.scope);
      else vault.pin(opts.id, opts.scope ?? '*');
    }
    return vault.config().contextPacks ?? {};
  });
}

export async function undoMemory(hooks: AppRuntimeHooks, opts: { id: string; toRev?: number }) {
  return withVault(hooks, (vault) => vault.undo(opts.id, new Date(), { toRev: opts.toRev }));
}

export async function forgetMemory(hooks: AppRuntimeHooks, opts: { id: string; hard?: boolean }) {
  return withVault(hooks, (vault) => vault.forget(opts.id, { hard: opts.hard }));
}

export async function getPortrait(hooks: AppRuntimeHooks, opts: { context?: string; client?: string; voiceContext?: string } = {}) {
  return withVault(hooks, async (vault) => {
    const policy = vault.policy(opts.client ?? 'cli');
    const preview = compileSessionOrPack(vault, policy, { context: opts.context, receipt: false });
    const me = readRawDoc(vault.root, 'me');
    const now = readRawDoc(vault.root, 'now');
    const glossary = readRawDoc(vault.root, 'glossary');
    const proposedNow = readProposedNow(vault);

    const byFacet: Record<string, Item[]> = {};
    for (const f of SELF_FACETS) {
      byFacet[f] = vault.list({ spaces: ['personal', 'work'], facets: [f], statuses: ['active', 'hypothesis'], limit: 100 }).map((h) => h.item);
    }

    const cfg = vault.config();
    const voiceContexts = listVoiceContexts(vault);
    const voice = analyzeVoice(vault, { context: opts.voiceContext });
    const entities = new EntityStore(vault).list();
    const entitySuggestions = (await suggestEntities(vault, { llm: null })).slice(0, 20);
    const skills = new SkillStore(vault).list('all');

    return {
      docs: { me, now, glossary, proposedNow },
      preview,
      byFacet,
      pins: cfg.contextPacks?.pins ?? {},
      contextPacksEnabled: Boolean(cfg.contextPacks?.enabled),
      voice: {
        context: voice.context,
        messages: voice.messages,
        conversations: voice.conversations,
        text: voice.text,
        samples: voice.samples,
      },
      voiceContexts,
      entities,
      entitySuggestions,
      skills,
      facets: FACETS,
      selfFacets: SELF_FACETS,
      proficiencies: PROFICIENCIES,
      visibilities: VISIBILITIES,
      bases: BASES,
      kinds: KINDS,
    };
  });
}

export async function saveDoc(hooks: AppRuntimeHooks, opts: { name: 'me' | 'now' | 'glossary'; content: string }) {
  return withVault(hooks, (vault) => {
    const target = resolveDocPath(vault.root, opts.name);
    if (existsSync(target)) {
      writeFileSync(statePath(vault.root, `${opts.name}.bak.md`), readRawDoc(vault.root, opts.name), 'utf8');
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, opts.content, 'utf8');
    vault.activity({ action: 'doc-edit', detail: `${opts.name}.md` });
    return { ok: true, name: opts.name, content: opts.content };
  });
}

export async function getEntityDetail(hooks: AppRuntimeHooks, name: string) {
  return withVault(hooks, (vault) => {
    const store = new EntityStore(vault);
    const entity = store.find(name);
    const target = entity ?? { slug: '', name, kind: 'topic' as const, aliases: [], notes: '' };
    const page = entityPage(vault, vault.policy('cli'), target, { receipt: false });
    return { entity, page };
  });
}

export async function saveEntity(hooks: AppRuntimeHooks, input: { name: string; kind?: EntityKind; aliases?: string[]; notes?: string; writePage?: boolean }) {
  return withVault(hooks, (vault) => {
    const entity = new EntityStore(vault).save(input);
    vault.activity({ action: 'entity-save', detail: entity.name });
    let pagePath: string | undefined;
    if (input.writePage) {
      const page = entityPage(vault, vault.policy('cli'), entity, { receipt: false });
      pagePath = writeEntityPage(vault, entity, page.text);
    }
    return { entity, pagePath };
  });
}

export async function runConsolidateEntities(hooks: AppRuntimeHooks, opts: { name?: string; force?: boolean } = {}) {
  return withVault(hooks, async (vault) => consolidateEntities(vault, { entity: opts.name, force: opts.force }));
}

export async function generateVoiceCard(hooks: AppRuntimeHooks, opts: { context?: string } = {}) {
  return withVault(hooks, (vault) => {
    const card = analyzeVoice(vault, { context: opts.context });
    if (!card.messages) return { card, item: null, pagePath: null };
    const item = writeVoiceCard(vault, card);
    const pagePath = writeVoicePage(vault, card);
    return {
      card: { context: card.context, messages: card.messages, conversations: card.conversations, text: card.text, samples: card.samples },
      item,
      pagePath,
    };
  });
}

export async function acceptVoiceCardSamples(
  hooks: AppRuntimeHooks,
  input: VoiceSample[] | { samples: VoiceSample[]; context?: string },
) {
  const samples = Array.isArray(input) ? input : input.samples;
  const context = Array.isArray(input) ? undefined : input.context;
  return withVault(hooks, (vault) => acceptVoiceSamples(vault, samples, undefined, { context }));
}

export async function getJournalOverview(hooks: AppRuntimeHooks, opts: { date?: string; space?: string; days?: number } = {}) {
  return withVault(hooks, (vault) => {
    const policy = vault.policy('cli');
    const lookback = opts.days ?? 30;
    const since = new Date(Date.now() - lookback * 86_400_000).toISOString().slice(0, 10);
    const days = listJournalDays(vault, policy, { space: opts.space, since, limit: 60 });
    const selectedDate = opts.date ?? days[0]?.date;
    const active = selectedDate ? compileJournalDay(vault, policy, selectedDate, { space: opts.space, receipt: false }) : null;
    return { days, selectedDate, active };
  });
}

export async function exportJournalFiles(hooks: AppRuntimeHooks, opts: { date?: string; space?: string } = {}) {
  return withVault(hooks, (vault) => writeJournalViews(vault, { date: opts.date, space: opts.space }));
}

export async function saveUserSkill(hooks: AppRuntimeHooks, markdown: string) {
  return withVault(hooks, (vault) => new SkillStore(vault).save(markdown, 'user'));
}

export async function removeUserSkill(hooks: AppRuntimeHooks, slug: string) {
  return withVault(hooks, (vault) => {
    new SkillStore(vault).remove(slug, 'active');
    return { ok: true };
  });
}
