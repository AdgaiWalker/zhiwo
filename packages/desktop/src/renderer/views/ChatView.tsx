import { useEffect, useRef, useState } from 'react';
import { FACET_LABELS, VISIBILITY_LABELS, fmtTime, rpc } from '../api';

interface ChatTurn {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  usedMemories?: any[];
  savedCards?: any[];
  hypothesisCards?: any[];
  cardActions?: Record<string, string>;
  degraded?: string;
}

interface ChatViewProps {
  pulse: any;
  onRefreshPulse: () => void;
  onNavigate: (tab: 'chat' | 'governance' | 'memories' | 'connect', sub?: string) => void;
}

export function ChatView({ pulse, onRefreshPulse, onNavigate }: ChatViewProps) {
  const [conversationId, setConversationId] = useState<string | undefined>(undefined);
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [input, setInput] = useState('');
  const [incognito, setIncognito] = useState(false);
  const [contextFilter, setContextFilter] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [streamText, setStreamText] = useState('');
  const [expandedMemTurn, setExpandedMemTurn] = useState<Record<string, boolean>>({});
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyList, setHistoryList] = useState<any[]>([]);
  const [connectBusy, setConnectBusy] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const bodyRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bodyRef.current?.scrollTo({ top: bodyRef.current.scrollHeight, behavior: 'smooth' });
  }, [turns, streamText]);

  const loadHistory = async () => {
    try {
      const list = await rpc<any[]>('listAppChats');
      setHistoryList(list);
    } catch { /* ignore */ }
  };

  const openChatSession = async (id: string) => {
    try {
      const src = await rpc<any>('getAppChat', id);
      if (!src) return;
      setConversationId(id);
      setTurns(
        (src.turns ?? []).map((t: any, idx: number) => ({
          id: `${id}-${idx}`,
          role: t.role === 'assistant' ? 'assistant' : 'user',
          content: t.text,
        })),
      );
      setHistoryOpen(false);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  const handleNewChat = () => {
    setConversationId(undefined);
    setTurns([]);
    setStreamText('');
    setErr('');
    setHistoryOpen(false);
  };

  const sendMessage = async (overrideText?: string) => {
    const text = (overrideText ?? input).trim();
    if (!text || streaming) return;
    if (!window.zhiwo) {
      setErr('桌面通信桥接未就绪');
      return;
    }

    setErr('');
    if (!overrideText) setInput('');
    const userTurn: ChatTurn = { id: `u-${Date.now()}`, role: 'user', content: text };
    const nextTurns = [...turns, userTurn];
    setTurns(nextTurns);
    setStreaming(true);
    setStreamText('');

    try {
      const payload = {
        conversationId,
        messages: nextTurns.map((t) => ({ role: t.role, content: t.content })),
        incognito,
        context: contextFilter.trim() || undefined,
      };
      const res = await window.zhiwo.streamChat<any>(payload, (delta) => {
        setStreamText((prev) => prev + delta);
      });
      setConversationId(res.conversationId);
      setTurns((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: 'assistant',
          content: res.reply || streamText,
          usedMemories: res.usedMemories ?? [],
          savedCards: res.savedCards ?? [],
          hypothesisCards: res.hypothesisCards ?? [],
          degraded: res.degraded,
        },
      ]);
      onRefreshPulse();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setStreaming(false);
      setStreamText('');
    }
  };

  const quickSaveNote = async () => {
    const body = input.trim();
    if (!body || streaming) return;
    setErr('');
    try {
      const res = await rpc<any>('createMemory', {
        body,
        facet: 'note',
        visibility: incognito ? 'vault' : 'agents',
      });
      setInput('');
      setTurns((prev) => [
        ...prev,
        {
          id: `note-${Date.now()}`,
          role: 'assistant',
          content: `已保存笔记到 ${res.item.space}：${res.item.title}`,
          savedCards: [res.item],
        },
      ]);
      onRefreshPulse();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  const actCard = async (turnId: string, itemId: string, action: 'confirm' | 'retract' | 'forget' | 'vault' | 'pin') => {
    try {
      if (action === 'vault') await rpc('updateMemory', { id: itemId, visibility: 'vault' });
      else if (action === 'pin') await rpc('pinMemory', { id: itemId });
      else if (action === 'forget') await rpc('forgetMemory', { id: itemId });
      else await rpc('actGovernance', { action, id: itemId });
      const labels: Record<string, string> = {
        confirm: '已确认',
        retract: '已撤回',
        forget: '已撤销并遗忘',
        vault: '已转为仅归档',
        pin: '已置顶',
      };
      setTurns((prev) => prev.map((t) => (
        t.id === turnId
          ? { ...t, cardActions: { ...(t.cardActions ?? {}), [itemId]: labels[action]! } }
          : t
      )));
      onRefreshPulse();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  const quickConnect = async (target: string) => {
    setConnectBusy(target);
    try {
      await rpc('applyAgentConnect', { target });
      onRefreshPulse();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setConnectBusy(null);
    }
  };

  const llmConfigured = Boolean(pulse?.llmConfigured);

  return (
    <div className="chat-shell">
      <div className="chat-top">
        <div className="row">
          <button className="btn sm" onClick={handleNewChat}>+ 新对话</button>
          <button
            className="btn sm"
            onClick={() => {
              const next = !historyOpen;
              setHistoryOpen(next);
              if (next) void loadHistory();
            }}
          >历史会话</button>
          <input
            className="input"
            style={{ width: 150, padding: '4px 8px', fontSize: 12 }}
            placeholder="情境标签（可选）"
            value={contextFilter}
            onChange={(e) => setContextFilter(e.target.value)}
          />
        </div>
        <div className="row">
          <span className={`pill ${llmConfigured ? 'ok' : 'muted'}`}>
            {llmConfigured ? (pulse?.llmLocal ? '本地 LLM' : '对话模式') : '无 LLM 笔记/检索模式'}
          </span>
          <label className="row" style={{ cursor: 'pointer' }}>
            <input type="checkbox" checked={incognito} onChange={(e) => setIncognito(e.target.checked)} />
            <span className="muted" style={{ fontWeight: incognito ? 700 : 400, color: incognito ? 'var(--warn)' : undefined }}>
              {incognito ? '无痕开启（不落盘不读记录）' : '无痕'}
            </span>
          </label>
        </div>
      </div>

      {historyOpen && (
        <div className="overlay" onClick={() => setHistoryOpen(false)}>
          <div className="drawer" onClick={(e) => e.stopPropagation()}>
            <div className="between">
              <h3 className="title-md">桌面端历史对话（app）</h3>
              <button className="btn sm" onClick={() => setHistoryOpen(false)}>关闭</button>
            </div>
            {historyList.length === 0 ? (
              <div className="muted">还没有保存过桌面对话。</div>
            ) : (
              <div className="col">
                {historyList.map((s) => (
                  <button
                    key={s.id}
                    className="card-flat col"
                    style={{ textAlign: 'left', cursor: 'pointer' }}
                    onClick={() => void openChatSession(s.id)}
                  >
                    <div className="between">
                      <strong>{s.title || s.id}</strong>
                      <span className="muted">{fmtTime(s.updatedAt)}</span>
                    </div>
                    <div className="muted">{s.id} · {s.space ?? 'personal'}</div>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      <div className="chat-body" ref={bodyRef}>
        <div className="chat-center">
          {turns.length === 0 && !streaming && (
            <>
              <div className="col" style={{ marginTop: 10 }}>
                <h2 className="title-lg">你好，我是知我 Zhiwo</h2>
                <div className="muted">基于你本机的记忆、自传画像与个人规则直接对话；你随时能查看用到哪条记忆、纠正或设为私密。</div>
              </div>

              <div className="grid-3">
                <div className="card col" style={{ cursor: 'pointer' }} onClick={() => onNavigate('governance', 'inbox')}>
                  <div className="muted">今日采集</div>
                  <div style={{ fontSize: 22, fontWeight: 700 }}>{pulse?.capturedToday ?? 0} 段对话</div>
                  <div className="muted">{pulse?.pendingCount ?? 0} 条待确认 / 待治理 →</div>
                </div>
                <div className="card col" style={{ cursor: 'pointer' }} onClick={() => onNavigate('governance', 'obs')}>
                  <div className="muted">今日被读取</div>
                  <div style={{ fontSize: 22, fontWeight: 700 }}>{pulse?.readsToday ?? 0} 次</div>
                  <div className="muted">来自 {pulse?.clientsToday ?? 0} 个 AI 客户端 · 查看审计 →</div>
                </div>
                <div className="card col" style={{ cursor: 'pointer' }} onClick={() => onNavigate('memories')}>
                  <div className="muted">状态与队列</div>
                  <div style={{ fontSize: 22, fontWeight: 700 }}>
                    {pulse?.queuePending || pulse?.pipelinePending ? `${(pulse?.queuePending ?? 0) + (pulse?.pipelinePending ?? 0)} 待抽` : '全部就绪'}
                  </div>
                  <div className="muted">
                    {pulse?.proposedNow ? '有一份 now.md 更新建议' : pulse?.nowStale ? 'now.md 已超过 7 天未更新' : '资料库运转正常'}
                  </div>
                </div>
              </div>

              {(pulse?.unconnectedTools?.length > 0 || pulse?.outdatedTools?.length > 0) && (
                <div className="card col" style={{ borderColor: 'var(--brand)' }}>
                  <div className="between">
                    <div>
                      <strong>发现本机已安装的 AI 工具尚未接入 Zhiwo</strong>
                      <div className="muted">点击一下即可写入 MCP / 上下文注入与采集配置，无需手动编辑 JSON。</div>
                    </div>
                    <button className="btn sm" onClick={() => onNavigate('connect')}>前往连接中心</button>
                  </div>
                  <div className="row">
                    {(pulse.unconnectedTools ?? []).map((t: any) => (
                      <button
                        key={t.target}
                        className="btn pri sm"
                        disabled={connectBusy === t.target}
                        onClick={() => void quickConnect(t.target)}
                      >{connectBusy === t.target ? '接入中…' : `一键接入 ${t.label}`}</button>
                    ))}
                    {(pulse.outdatedTools ?? []).map((label: string) => (
                      <span key={label} className="pill warn">{label} 路径过期</span>
                    ))}
                  </div>
                </div>
              )}

              <div className="row">
                <button className="btn sm" onClick={() => void sendMessage('回顾一下我最近在推进的项目决定与偏好')}>回顾最近推进与偏好</button>
                <button className="btn sm" onClick={() => void sendMessage('你现在了解我的哪些工作习惯与代码风格？')}>我有哪些写作/代码习惯</button>
                <button className="btn sm" onClick={() => void sendMessage('? 决定')}>? 检索最近决定</button>
              </div>
            </>
          )}

          {turns.map((turn) => (
            <div key={turn.id} className="col" style={{ gap: 6 }}>
              <div className={turn.role === 'user' ? 'msg-user' : 'msg-assistant'}>{turn.content}</div>

              {turn.role === 'assistant' && turn.degraded && (
                <div className="muted">检索降级提示：{turn.degraded}</div>
              )}

              {turn.role === 'assistant' && turn.usedMemories && turn.usedMemories.length > 0 && (
                <div>
                  <button
                    className="btn sm"
                    onClick={() => setExpandedMemTurn((p) => ({ ...p, [turn.id]: !p[turn.id] }))}
                  >
                    {expandedMemTurn[turn.id] ? '⌃' : '⌄'} 用到了 {turn.usedMemories.length} 条记忆
                  </button>
                  {expandedMemTurn[turn.id] && (
                    <div className="col" style={{ marginTop: 6 }}>
                      {turn.usedMemories.map((m) => (
                        <div key={m.id} className="card-flat col">
                          <div className="between">
                            <div className="row">
                              <strong>{m.title}</strong>
                              <span className="pill muted">{FACET_LABELS[m.facet] ?? m.facet}</span>
                              <span className="pill muted">{m.space}</span>
                              <span className="pill muted">{VISIBILITY_LABELS[m.visibility] ?? m.visibility}</span>
                            </div>
                            <div className="row">
                              {turn.cardActions?.[`used-${m.id}`] ? (
                                <span className="pill ok">{turn.cardActions[`used-${m.id}`]}</span>
                              ) : (
                                <>
                                  <button
                                    className="btn sm"
                                    onClick={() => void rpc('pinMemory', { id: m.id }).then(() => {
                                      setTurns((prev) => prev.map((t) => (t.id === turn.id ? { ...t, cardActions: { ...(t.cardActions ?? {}), [`used-${m.id}`]: '已置顶' } } : t)));
                                      onRefreshPulse();
                                    })}
                                  >置顶</button>
                                  <button
                                    className="btn sm"
                                    onClick={() => void rpc('updateMemory', { id: m.id, visibility: 'vault' }).then(() => {
                                      setTurns((prev) => prev.map((t) => (t.id === turn.id ? { ...t, cardActions: { ...(t.cardActions ?? {}), [`used-${m.id}`]: '已设为仅归档' } } : t)));
                                      onRefreshPulse();
                                    })}
                                  >仅归档 vault</button>
                                </>
                              )}
                            </div>
                          </div>
                          <div>{m.body}</div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {turn.savedCards?.map((item) => {
                const done = turn.cardActions?.[item.id];
                return (
                  <div key={item.id} className="inline-card">
                    <div className="between">
                      <div className="row">
                        <span className="pill ok">已记下</span>
                        <strong>{item.title}</strong>
                        <span className="muted">{item.space} · {FACET_LABELS[item.facet] ?? item.facet}</span>
                      </div>
                      {done ? <span className="pill muted">{done}</span> : (
                        <div className="row">
                          <button className="btn sm" onClick={() => void actCard(turn.id, item.id, 'vault')}>仅自己看</button>
                          <button className="btn danger sm" onClick={() => void actCard(turn.id, item.id, 'forget')}>撤销</button>
                        </div>
                      )}
                    </div>
                    <div className="muted">{item.body}</div>
                  </div>
                );
              })}

              {turn.hypothesisCards?.map((item) => {
                const done = turn.cardActions?.[item.id];
                return (
                  <div key={item.id} className="inline-card">
                    <div className="between">
                      <div className="row">
                        <span className="pill warn">我注意到…</span>
                        <strong>{item.title}</strong>
                        <span className="muted">{item.space} · {FACET_LABELS[item.facet] ?? item.facet}</span>
                      </div>
                      {done ? <span className="pill muted">{done}</span> : (
                        <div className="row">
                          <button className="btn ok sm" onClick={() => void actCard(turn.id, item.id, 'confirm')}>是这样</button>
                          <button className="btn danger sm" onClick={() => void actCard(turn.id, item.id, 'retract')}>不是</button>
                        </div>
                      )}
                    </div>
                    <div>{item.body}</div>
                  </div>
                );
              })}
            </div>
          ))}

          {streaming && (
            <div className="msg-assistant">{streamText || '正在检索资料库并生成回答…'}</div>
          )}
          {err && <div className="pill bad">{err}</div>}
        </div>
      </div>

      <div className="chat-compose">
        <div className="chat-compose-inner">
          <textarea
            className="input"
            rows={2}
            placeholder={llmConfigured ? '提问你的过往经验、直接告诉我一条新事实，或「? 关键词」只检不答（Enter 发送，Shift+Enter 换行）' : '未配置 LLM：输入内容点击发送将直接记为笔记；「? 关键词」直接检索本地资料库'}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void sendMessage();
              }
            }}
          />
          <div className="between">
            <span className="muted">
              {incognito ? '当前为无痕对话：不写入资料库、不记录读取收据' : '对话完成后会自动抽取长期偏好并更新历史档案'}
            </span>
            <div className="row">
              <button className="btn sm" disabled={!input.trim() || streaming} onClick={() => void quickSaveNote()}>直接存为笔记</button>
              <button className="btn pri" disabled={!input.trim() || streaming} onClick={() => void sendMessage()}>
                {streaming ? '生成中…' : '发送'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
