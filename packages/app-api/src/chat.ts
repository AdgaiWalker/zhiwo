import { randomUUID } from 'node:crypto';
import {
  compileSessionOrPack, completeJSON, defaultSpaceFor, embedderFromEnv, extract, isLlmConfigured,
  recall, renderItem, resolveProject, streamChat, type Item,
} from '@zhiwo/core';
import { withVault } from './context.js';
import type { AppRuntimeHooks, ChatMessageInput, ChatTurnResult } from './types.js';

export async function listAppChats(hooks: AppRuntimeHooks) {
  return withVault(hooks, (vault) => vault.sources.list({ client: 'app' }));
}

export async function getAppChat(hooks: AppRuntimeHooks, id: string) {
  return withVault(hooks, (vault) => vault.sources.get('app', id));
}

export async function streamAppChat(
  hooks: AppRuntimeHooks,
  opts: {
    conversationId?: string;
    messages: ChatMessageInput[];
    incognito?: boolean;
    context?: string;
    cwd?: string;
  },
  onDelta: (delta: string) => void = () => {},
): Promise<ChatTurnResult> {
  const conversationId = opts.conversationId?.trim() || `chat-${new Date().toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}`;
  const incognito = Boolean(opts.incognito);
  const lastUser = [...opts.messages].reverse().find((m) => m.role === 'user')?.content.trim() ?? '';
  if (!lastUser) throw new Error('消息内容不能为空');

  return withVault(hooks, async (vault) => {
    const policy = vault.policy('app');
    const isQueryOnly = /^[?？]/.test(lastUser) || /^\/(?:找|recall|search)\s+/i.test(lastUser);
    const cleanedQuery = lastUser.replace(/^[?？]|^\/(?:找|recall|search)\s+/i, '').trim();

    if (!isLlmConfigured()) {
      if (isQueryOnly) {
        const query = cleanedQuery || lastUser;
        const found = await recall(vault, policy, query, {
          context: opts.context,
          limit: 8,
          receipt: !incognito,
          embedder: embedderFromEnv(),
        });
        const lines = found.items.length
          ? [`找到 ${found.items.length} 条相关记忆：`, '', ...found.items.map((i) => `- **${i.title}**（${i.space} · ${i.facet}）：${i.body}`)]
          : [`没有找到和「${query}」相关的记忆。`];
        const reply = lines.join('\n');
        onDelta(reply);
        return {
          conversationId,
          reply,
          usedMemories: found.items,
          savedCards: [],
          hypothesisCards: [],
          offlineMode: true,
          incognito,
          degraded: found.degraded,
        };
      }

      if (incognito) {
        const reply = '无痕模式下未配置 LLM，因此本次未回答也未写入资料库。配置 LLM 或退出无痕后发送即可快速记入记忆。';
        onDelta(reply);
        return {
          conversationId,
          reply,
          usedMemories: [],
          savedCards: [],
          hypothesisCards: [],
          offlineMode: true,
          incognito: true,
        };
      }

      const space = defaultSpaceFor('note', opts.cwd ? resolveProject(opts.cwd) : null);
      const saved = vault.remember({
        body: lastUser,
        facet: 'note',
        space,
        basis: 'stated',
        source: 'user',
        scan: false,
      });
      const reply = `未配置 LLM，已直接记为你的笔记（${saved.item.space} · ${saved.item.id}）。输入「? 关键词」可直接检索。`;
      onDelta(reply);
      return {
        conversationId,
        reply,
        usedMemories: [],
        savedCards: [saved.item],
        hypothesisCards: [],
        offlineMode: true,
        incognito: false,
      };
    }

    const now = new Date();
    const compiled = compileSessionOrPack(vault, policy, {
      cwd: opts.cwd,
      context: opts.context,
      receipt: false,
      now,
    });
    const recalled = await recall(vault, policy, cleanedQuery || lastUser, {
      context: opts.context,
      limit: 8,
      receipt: !incognito,
      embedder: embedderFromEnv(),
    });

    const compiledIds = new Set(compiled.ids);
    const extraHits = recalled.items.filter((i) => !compiledIds.has(i.id));
    const usedMap = new Map<string, Item>();
    for (const id of compiled.ids) {
      const hit = vault.get(id)?.item;
      if (hit) usedMap.set(hit.id, hit);
    }
    for (const i of recalled.items) usedMap.set(i.id, i);

    const sysParts = [
      '你是知我 Zhiwo 个人上下文助手。所有回答严格基于下面提供给你的用户档案与记忆，不得编造不存在的个人事实；回答简洁直接、符合用户的表达偏好。',
      `### 已编译的自我模型与工作集\n${compiled.text || '（暂无）'}`,
      ...(extraHits.length
        ? [`### 本轮问题召回的相关记忆\n${extraHits.map((i) => `- [${i.id}] ${renderItem(i, { now })}`).join('\n')}`]
        : []),
    ];

    const res = await streamChat(
      [{ role: 'system', content: sysParts.join('\n\n') }, ...opts.messages],
      onDelta,
      { fetchImpl: hooks.fetchImpl },
    );

    const savedCards: Item[] = [];
    const hypothesisCards: Item[] = [];
    if (!incognito) {
      const nowIso = new Date().toISOString();
      const proj = opts.cwd ? resolveProject(opts.cwd) : null;
      const ingestRes = vault.sources.ingest({
        id: conversationId,
        client: 'app',
        channel: 'api',
        kind: 'chat',
        fidelity: 'verbatim',
        occurredAt: nowIso,
        updatedAt: nowIso,
        cwd: opts.cwd,
        space: defaultSpaceFor('note', proj),
        conversation: conversationId,
        ended: false,
      }, [
        ...opts.messages.map((m) => ({ role: m.role, text: m.content, at: nowIso })),
        ...(res.text.trim() ? [{ role: 'assistant' as const, text: res.text.trim(), at: nowIso }] : []),
      ]);

      try {
        const turnTranscript = `用户：${lastUser}\n助手：${res.text}`;
        const ext = await extract(vault, turnTranscript, {
          space: defaultSpaceFor('note', proj),
          source: 'agent:app',
          sourceRef: `source:app:${ingestRes.source.id}`,
          ownWords: lastUser,
          embedder: embedderFromEnv(),
          llm: hooks.fetchImpl ? (prompt, o) => completeJSON(prompt, { ...o, fetchImpl: hooks.fetchImpl }) : undefined,
        });
        for (const o of ext.outcomes) {
          if (!o.item) continue;
          if (o.action === 'created' && o.item.status === 'active') savedCards.push(o.item);
          else if (o.item.status === 'hypothesis') hypothesisCards.push(o.item);
        }
      } catch {
        /* extraction failure never aborts a chat turn */
      }
    }

    return {
      conversationId,
      reply: res.text,
      usedMemories: [...usedMap.values()],
      savedCards,
      hypothesisCards,
      offlineMode: false,
      incognito,
      degraded: recalled.degraded,
    };
  });
}
