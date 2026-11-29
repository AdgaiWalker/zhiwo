/// <reference types="vitest" />
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Vault, acceptVoiceSamples, analyzeVoice, compileMe, compileWriteLikeMe, listVoiceContexts, writeVoiceCard, writeVoicePage, type Turn } from './index.js';
import { inferVoiceContext } from './voice.js';

let root: string;
let vault: Vault;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'zhiwo-voice-')); Vault.init(root); vault = Vault.open(root); });
afterEach(() => { vault.close(); rmSync(root, { recursive: true, force: true }); });

const all = { name: 't', spaces: ['*'], facets: ['*'], write: true };
const conv = (id: string, month: string, user: string[], fidelity: 'verbatim' | 'reported' = 'verbatim') => {
  const turns: Turn[] = user.flatMap((u, i) => [
    { role: 'user' as const, text: u, at: `${month}-0${(i % 8) + 1}T10:00:00Z` },
    { role: 'assistant' as const, text: '好的呀！！🎉 请问还有什么需要帮忙的吗？谢谢您吧', at: `${month}-0${(i % 8) + 1}T10:00:05Z` },
  ]);
  vault.sources.ingest({ id, client: 'chatgpt', channel: 'import', kind: 'chat', fidelity, occurredAt: `${month}-01T00:00:00Z`,
    space: 'personal', conversation: id, ended: true, extract: false }, turns);
};

describe('voice card', () => {
  beforeEach(() => {
    for (let i = 0; i < 6; i += 1) {
      conv(`c${i}`, `2025-0${i + 1}`, ['帮我看下这个方案靠不靠谱', '说重点 别铺垫', '行 那就这么定吧', '再短一点吧', `第${i}版改好了 你看看靠不靠谱`]);
    }
    conv('r', '2025-07', ['这是模型的转述，不是用户的话吧'.repeat(3)], 'reported');
  });

  it('excludes archival-only conversations even when the client is explicitly selected', () => {
    vault.sources.ingest({ id: 'archive', client: 'chatgpt', channel: 'import', kind: 'chat', fidelity: 'verbatim',
      occurredAt: '2025-08-01T00:00:00Z', space: 'personal', visibility: 'vault', ended: true, extract: false },
      [{ role: 'user', text: 'ARCHIVE_PRIVATE_VOICE_MARKER' }]);
    const c = analyzeVoice(vault, { clients: ['chatgpt'] });
    expect(c.messages).toBe(30);
    expect(c.refs.has('source:chatgpt:archive')).toBe(false);
    expect(c.samples.some((s) => s.text.includes('ARCHIVE_PRIVATE_VOICE_MARKER'))).toBe(false);
  });

  it('measures only the user’s own verbatim words', () => {
    const c = analyzeVoice(vault);
    expect(c.messages).toBe(30); // the reported source and every assistant turn are left out
    expect(c.conversations).toBe(6);
    expect(c.emojiPer100).toBe(0); // the assistant's emoji are not the user's
    expect(c.particles[0]!.word).toBe('吧');
    expect(c.phrases).toContain('靠不靠谱');
    expect(c.text).toContain('很短');
    expect(c.text).toContain('不用表情符号');
    expect(c.text).toContain('很少客套');
  });

  it('the card stands on spread; samples reach an AI only once accepted', () => {
    const c = analyzeVoice(vault);
    const card = writeVoiceCard(vault, c);
    expect(card).toMatchObject({ kind: 'trait', basis: 'observed', status: 'active', facet: 'voice' });
    expect(writeVoiceCard(vault, analyzeVoice(vault)).id).toBe(card.id); // unchanged: no new version
    expect(c.samples.length).toBeGreaterThan(3);
    expect(compileMe(vault, all).text).not.toContain('原句样本');
    acceptVoiceSamples(vault, [c.samples[0]!]);
    expect(compileMe(vault, all).text).toContain(`原句样本：「${c.samples[0]!.text}」`);
  });

  it('a new card too narrow to stand does not knock out the active one', () => {
    const first = writeVoiceCard(vault, analyzeVoice(vault));
    expect(first.status).toBe('active');
    // Measured on one conversation only: not enough spread to stand.
    const narrow = writeVoiceCard(vault, { ...analyzeVoice(vault), text: '用户的语言风格（只量了一段对话）：很短。', refs: new Map([['source:chatgpt:c0', '2025-08-01T00:00:00Z']]) });
    expect(narrow.status).toBe('hypothesis');
    expect(vault.get(first.id)!.item.status).toBe('active');
  });

  it('at most one pending card, and the active one stays in force until a better one stands', () => {
    const narrow = (text: string) => ({ ...analyzeVoice(vault), text, refs: new Map([['source:chatgpt:c0', '2025-08-01T00:00:00Z']]) });
    const a = writeVoiceCard(vault, analyzeVoice(vault));
    const b = writeVoiceCard(vault, narrow('卡 B'));
    const c = writeVoiceCard(vault, narrow('卡 C'));
    expect(vault.get(b.id)!.item.status).toBe('superseded'); // the older proposal retired
    expect(vault.get(c.id)!.item.status).toBe('hypothesis');
    expect(vault.get(a.id)!.item.status).toBe('active');
  });

  it('a new card replaces the old one as its past version', () => {
    const first = writeVoiceCard(vault, analyzeVoice(vault));
    for (let i = 0; i < 6; i += 1) conv(`d${i}`, `2025-0${i + 1}`, ['Please check this design, thanks!', 'Could you make it shorter please?']);
    const second = writeVoiceCard(vault, analyzeVoice(vault));
    expect(second.id).not.toBe(first.id);
    expect(vault.get(first.id)!.item).toMatchObject({ status: 'superseded', supersededBy: second.id });
  });

  it('skips non-user-initiated untrusted proxy/api verbatim sources unless explicitly listed', () => {
    vault.sources.ingest({
      id: 'bot-1', client: 'untrusted-bot', channel: 'proxy', kind: 'chat', fidelity: 'verbatim',
      occurredAt: '2025-08-01T00:00:00Z', space: 'personal', ended: true, extract: false,
    }, [{ role: 'user', text: '不应该被混进用户原话的机器人消息喵喵喵' }]);
    expect(analyzeVoice(vault).text).not.toContain('喵喵喵');
    expect(analyzeVoice(vault, { clients: ['untrusted-bot'] }).messages).toBe(1);
  });

  it('compiles write_like_me with voice card, accepted samples, glossary and receipt, respecting read policy', () => {
    const c = analyzeVoice(vault);
    const card = writeVoiceCard(vault, c);
    const sample = acceptVoiceSamples(vault, [c.samples[0]!])[0]!;
    vault.remember({ body: '先给结论', facet: 'preference', space: 'personal', source: 'user', appliesTo: ['writing/twitter'] });
    vault.remember({ body: '代码注释用英文', facet: 'voice', space: 'personal', source: 'user', appliesTo: ['coding'] });
    writeFileSync(join(root, 'glossary.md'), '# 个人词汇表\n\n- 极简流：不啰嗦、不套模板的写法\n');

    const prompt = compileWriteLikeMe(vault, all, { context: 'writing/twitter', topic: '发布新版本', receipt: true });
    expect(prompt.ids).toContain(card.id);
    expect(prompt.ids).toContain(sample.id);
    expect(prompt.text).toContain('语言风格与表达偏好');
    expect(prompt.text).toContain('原句样本');
    expect(prompt.text).toContain('极简流');
    expect(prompt.text).toContain('发布新版本');
    expect(prompt.text).not.toContain('代码注释用英文');

    const blocked = compileWriteLikeMe(vault, { name: 'no-read', spaces: ['*'], facets: ['*'], write: false, can: { read: false, propose: false, write: false, delete: false } }, { receipt: false });
    expect(blocked.ids).toEqual([]);
    expect(blocked.text).not.toContain('极简流');
  });

  it('infers voice contexts, maintains independent per-context cards & pages, and prioritizes matching context in write_like_me', () => {
    expect(inferVoiceContext({ client: 'twitter', id: 'tw-1', kind: 'chat', space: 'personal' })).toBe('writing/twitter');
    expect(inferVoiceContext({ client: 'wechat', id: 'wc-1', kind: 'chat', space: 'personal' })).toBe('chat/wechat');
    expect(inferVoiceContext({ client: 'feishu', id: 'minutes-standup', kind: 'doc', space: 'work' })).toBe('work/meeting');
    expect(inferVoiceContext({ client: 'feishu', id: 'spec-doc', kind: 'doc', space: 'work' })).toBe('writing/doc');
    expect(inferVoiceContext({ client: 'claude-code', id: 'cc-1', kind: 'session', space: 'projects/app' })).toBe('coding');

    // Global card from existing chatgpt fixtures
    const globalCard = analyzeVoice(vault);
    const globalItem = writeVoiceCard(vault, globalCard);
    const globalPage = writeVoicePage(vault, globalCard);
    expect(existsSync(globalPage)).toBe(true);
    expect(globalPage).toContain(join('pages', 'voice', 'general.md'));

    // Add distinct twitter and coding verbatim conversations across months
    for (let i = 0; i < 6; i += 1) {
      vault.sources.ingest({
        id: `tw-${i}`, client: 'twitter', channel: 'import', kind: 'chat', fidelity: 'verbatim',
        occurredAt: `2025-0${i + 1}-05T00:00:00Z`, space: 'personal', ended: true, extract: false,
      }, [{ role: 'user', text: `第${i}条推文！直白犀利一点吧！！ #开源 #效率`, at: `2025-0${i + 1}-05T10:00:00Z` }]);

      vault.sources.ingest({
        id: `cc-${i}`, client: 'claude-code', channel: 'backfill', kind: 'session', fidelity: 'verbatim',
        occurredAt: `2025-0${i + 1}-06T00:00:00Z`, space: 'projects/zhiwo', ended: true, extract: false,
      }, [{ role: 'user', text: `请排查第 ${i} 个模块的回归测试，只修最小边界。`, at: `2025-0${i + 1}-06T10:00:00Z` }]);
    }

    const contexts = listVoiceContexts(vault);
    expect(contexts.map((c) => c.context)).toEqual(expect.arrayContaining(['writing/twitter', 'coding', 'chat']));

    const twCard = analyzeVoice(vault, { context: 'writing/twitter' });
    expect(twCard.context).toBe('writing/twitter');
    expect(twCard.messages).toBe(6);
    expect(twCard.text).toContain('〔场合：writing/twitter〕');
    const twItem = writeVoiceCard(vault, twCard);
    expect(twItem.appliesTo).toEqual(['writing/twitter']);
    expect(twItem.status).toBe('active');
    const twPage = writeVoicePage(vault, twCard);
    expect(twPage).toContain(join('pages', 'voice', 'writing-twitter.md'));
    expect(readFileSync(twPage, 'utf8')).toContain('语言风格 · writing/twitter');

    const codeCard = analyzeVoice(vault, { context: 'coding' });
    const codeItem = writeVoiceCard(vault, codeCard);
    expect(codeItem.appliesTo).toEqual(['coding']);

    // Global card and other-context card must still be active (scoped replacement only).
    expect(vault.get(globalItem.id)!.item.status).toBe('active');
    expect(vault.get(twItem.id)!.item.status).toBe('active');

    // Re-writing twitter with updated content supersedes only the twitter card.
    const twUpdated = writeVoiceCard(vault, { ...twCard, text: `${twCard.text}\n补充特征：多用感叹号。` });
    expect(vault.get(twItem.id)!.item.status).toBe('superseded');
    expect(vault.get(twItem.id)!.item.supersededBy).toBe(twUpdated.id);
    expect(vault.get(codeItem.id)!.item.status).toBe('active');
    expect(vault.get(globalItem.id)!.item.status).toBe('active');

    const twSamples = acceptVoiceSamples(vault, [twCard.samples[0]!], new Date(), { context: 'writing/twitter' });
    expect(twSamples[0]!.appliesTo).toEqual(['writing/twitter']);

    const wlm = compileWriteLikeMe(vault, all, { context: 'writing/twitter', topic: '发版本', receipt: false });
    expect(wlm.ids).toContain(twUpdated.id);
    expect(wlm.ids).toContain(twSamples[0]!.id);
    expect(wlm.text).not.toContain(codeItem.title);
  });
});
