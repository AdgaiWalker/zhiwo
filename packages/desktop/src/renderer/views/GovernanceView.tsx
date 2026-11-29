import { useCallback, useEffect, useMemo, useState } from 'react';
import { FACET_LABELS, copyText, fmtTime, rpc } from '../api';

interface GovernanceViewProps {
  initialSub?: string;
  onRefreshPulse: () => void;
}

type InboxCard =
  | { kind: 'held'; id: string; item: any }
  | { kind: 'hypothesis'; id: string; item: any }
  | { kind: 'review'; id: string; item: any };

export function GovernanceView({ initialSub, onRefreshPulse }: GovernanceViewProps) {
  const [subTab, setSubTab] = useState<'inbox' | 'obs'>(initialSub === 'obs' ? 'obs' : 'inbox');
  const [gov, setGov] = useState<any>(null);
  const [obs, setObs] = useState<any>(null);
  const [securityOnly, setSecurityOnly] = useState(false);
  const [receiptClient, setReceiptClient] = useState<string>('');
  const [skippedIds, setSkippedIds] = useState<Set<string>>(new Set());
  const [showFindings, setShowFindings] = useState(false);
  const [batchSource, setBatchSource] = useState('');
  const [batchSpace, setBatchSpace] = useState('');
  const [batchFacet, setBatchFacet] = useState('');
  const [batchQuery, setBatchQuery] = useState('');
  const [batchSince, setBatchSince] = useState('');
  const [batchUntil, setBatchUntil] = useState('');
  const [batchIncludeConfirmed, setBatchIncludeConfirmed] = useState(false);
  const [batchPlan, setBatchPlan] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [err, setErr] = useState('');

  useEffect(() => {
    if (initialSub === 'inbox' || initialSub === 'obs') setSubTab(initialSub);
  }, [initialSub]);

  const loadGov = useCallback(async () => {
    try {
      const data = await rpc('getGovernance');
      setGov(data);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, []);

  const loadObs = useCallback(async () => {
    try {
      const data = await rpc('getObservability', {
        securityOnly,
        receiptClient: receiptClient || undefined,
        limit: 120,
      });
      setObs(data);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, [securityOnly, receiptClient]);

  useEffect(() => {
    if (subTab === 'inbox') void loadGov();
    else void loadObs();
  }, [subTab, loadGov, loadObs]);

  const runGovAction = async (label: string, payload: Record<string, unknown>) => {
    setBusy(true);
    setErr('');
    setNotice('');
    try {
      await rpc('actGovernance', payload);
      setNotice(label);
      await loadGov();
      onRefreshPulse();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const batchFilterPayload = () => ({
    sourcePrefix: batchSource.trim() || undefined,
    space: batchSpace.trim() || undefined,
    facet: batchFacet.trim() || undefined,
    query: batchQuery.trim() || undefined,
    since: batchSince.trim() || undefined,
    until: batchUntil.trim() || undefined,
    includeConfirmed: batchIncludeConfirmed,
  });

  const handlePreviewBatch = async () => {
    setBusy(true);
    setErr('');
    setNotice('');
    try {
      const plan = await rpc<any>('previewBatchForget', batchFilterPayload());
      setBatchPlan(plan);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleRunBatch = async (mode: 'forget' | 'retract' | 'flag') => {
    setBusy(true);
    setErr('');
    setNotice('');
    try {
      const res = await rpc<any>('runBatchForget', { ...batchFilterPayload(), mode });
      setBatchPlan(null);
      setNotice(
        mode === 'flag'
          ? `已将 ${res.flaggedIds?.length ?? 0} 条记录标为待核实`
          : `已批量${mode === 'retract' ? '撤回' : '忘记'} ${res.removedIds?.length ?? 0} 条记录`,
      );
      await loadGov();
      onRefreshPulse();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const linearCards: InboxCard[] = useMemo(() => {
    if (!gov?.inbox) return [];
    const out: InboxCard[] = [];
    for (const i of gov.inbox.held ?? []) out.push({ kind: 'held', id: i.id, item: i });
    for (const i of gov.inbox.hypotheses ?? []) out.push({ kind: 'hypothesis', id: i.id, item: i });
    for (const i of gov.inbox.review ?? []) out.push({ kind: 'review', id: i.id, item: i });
    return out.filter((c) => !skippedIds.has(c.id));
  }, [gov, skippedIds]);

  const topCard = linearCards[0];

  useEffect(() => {
    if (subTab !== 'inbox' || !topCard) return;
    const onKey = (ev: KeyboardEvent) => {
      const tag = (ev.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || ev.metaKey || ev.ctrlKey || ev.altKey) return;
      if (busy) return;
      if (ev.key === 'c') {
        ev.preventDefault();
        void runGovAction(`已确认「${topCard.item.title}」`, { action: 'confirm', id: topCard.id });
      } else if (ev.key === 'r') {
        ev.preventDefault();
        void runGovAction(`已撤回「${topCard.item.title}」`, { action: 'retract', id: topCard.id });
      } else if (ev.key === 'f') {
        ev.preventDefault();
        void runGovAction(`已遗忘「${topCard.item.title}」`, { action: 'forget', id: topCard.id });
      } else if (ev.key === 's') {
        ev.preventDefault();
        setSkippedIds((prev) => new Set([...prev, topCard.id]));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [subTab, topCard, busy]);

  const handleExport = async (kind: 'activity' | 'receipts', format: 'jsonl' | 'csv') => {
    try {
      const text = await rpc<string>('exportObservabilityLogs', { kind, format, securityOnly });
      await copyText(text);
      const blob = new Blob([text], { type: format === 'csv' ? 'text/csv;charset=utf-8' : 'application/x-ndjson' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `zhiwo-${kind}.${format}`;
      a.click();
      URL.revokeObjectURL(url);
      setNotice(`已导出 ${kind}.${format} 并复制到剪贴板`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="content-scroll">
      <div className="page-wrap">
        <div className="between">
          <div>
            <h2 className="title-lg">治理与观测</h2>
            <div className="muted">待办裁决、知识库维护，以及读取回执与活动安全审计。</div>
          </div>
          <div className="tabs">
            <button className={`tab-btn ${subTab === 'inbox' ? 'active' : ''}`} onClick={() => setSubTab('inbox')}>
              待办与维护
            </button>
            <button className={`tab-btn ${subTab === 'obs' ? 'active' : ''}`} onClick={() => setSubTab('obs')}>
              运行与审计
            </button>
          </div>
        </div>

        {notice && <div className="pill ok">{notice}</div>}
        {err && <div className="pill bad">{err}</div>}

        {subTab === 'inbox' && (
          <>
            <div className="card col">
              <div className="between">
                <div className="col" style={{ gap: 2 }}>
                  <strong>健康巡检与维护动作</strong>
                  <span className="muted">
                    检查结果：{gov?.report?.counts?.error ?? 0} 错误 · {gov?.report?.counts?.warn ?? 0} 警告 · {gov?.report?.counts?.info ?? 0} 提示
                    {gov?.vectorCoverage?.configured
                      ? ` | 向量覆盖：${gov.vectorCoverage.indexed}/${gov.vectorCoverage.eligible}（${gov.vectorCoverage.sqliteVec ? 'sqlite-vec' : 'JS 回退'}）`
                      : ' | 未配置嵌入模型'}
                  </span>
                </div>
                <div className="row">
                  <button className="btn sm" disabled={busy} onClick={() => void runGovAction('健康问题修复完成', { action: 'doctor-fix' })}>一键修复问题</button>
                  <button className="btn sm" disabled={busy || !gov?.vectorCoverage?.configured} onClick={() => void runGovAction('已启动补建向量任务', { action: 'embed' })}>补建语义向量</button>
                  <button className="btn sm" disabled={busy} onClick={() => void runGovAction('已启动全文重建任务', { action: 'reindex' })}>重建全文索引</button>
                  <button className="btn sm" disabled={busy} onClick={() => void runGovAction('已完成指令注入扫描并扣留可疑项', { action: 'scan-hold' })}>扫描指令注入并扣留</button>
                </div>
              </div>
              {gov?.scanHits?.length > 0 && (
                <div className="pill warn">发现 {gov.scanHits.length} 条未确认但含指令特征的活跃记录，建议点击「扫描指令注入并扣留」。</div>
              )}
              {gov?.report?.findings?.length > 0 && (
                <div>
                  <button className="btn sm" onClick={() => setShowFindings((v) => !v)}>
                    {showFindings ? '收起' : '展开'} {gov.report.findings.length} 条巡检详情
                  </button>
                  {showFindings && (
                    <div className="col" style={{ marginTop: 8 }}>
                      {gov.report.findings.map((f: any, idx: number) => (
                        <div key={idx} className="card-flat row">
                          <span className={`pill ${f.level === 'error' ? 'bad' : f.level === 'warn' ? 'warn' : 'muted'}`}>{f.level}</span>
                          <span>{f.message}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="card col">
              <div className="between">
                <div>
                  <strong>now.md 工作集更新建议</strong>
                  <div className="muted">对比最近 14 天活跃记忆生成更新草案，应用时自动保留原有的 &lt;!-- private --&gt; 私有块并备份为 now.bak.md。</div>
                </div>
                <div className="row">
                  <button className="btn sm" disabled={busy} onClick={() => void runGovAction('已生成最近 14 天 now.md 更新草案', { action: 'now-propose', days: 14 })}>
                    生成最近 14 天更新建议
                  </button>
                  {gov?.proposedNow && (
                    <button className="btn pri sm" disabled={busy} onClick={() => void runGovAction('已应用 now.md 更新（私有块已保留）', { action: 'now-apply' })}>
                      应用更新建议
                    </button>
                  )}
                </div>
              </div>
              {gov?.proposedNow && (
                <div className="grid-2">
                  <div>
                    <div className="muted">当前 now.md</div>
                    <pre className="code">{gov.currentNow || '（空）'}</pre>
                  </div>
                  <div>
                    <div className="muted">建议更新 now.proposed.md（保留原私有块）</div>
                    <pre className="code">{gov.proposedNow}</pre>
                  </div>
                </div>
              )}
            </div>

            <div className="card col">
              <div className="between">
                <div>
                  <strong>6 合 1 收件箱（Inbox Zero）</strong>
                  <span className="muted" style={{ marginLeft: 8 }}>
                    快捷键：c 确认 · r 撤回 · f 遗忘 · s 跳过当前卡片
                  </span>
                </div>
                {skippedIds.size > 0 && (
                  <button className="btn sm" onClick={() => setSkippedIds(new Set())}>恢复已跳过的 {skippedIds.size} 条</button>
                )}
              </div>

              {linearCards.length === 0 && !gov?.conflicts?.length && !gov?.duplicates?.length && !gov?.proposedSkills?.length ? (
                <div className="card-flat">全部清空，没有待裁决或待归并的记录。</div>
              ) : (
                <div className="col">
                  {linearCards.map((c, idx) => (
                    <div key={c.id} className="card-flat col" style={idx === 0 ? { borderColor: 'var(--brand)' } : undefined}>
                      <div className="between">
                        <div className="row">
                          <span className={`pill ${c.kind === 'held' ? 'bad' : c.kind === 'hypothesis' ? 'warn' : ''}`}>
                            {c.kind === 'held'
                              ? `已扣留：${c.item.heldFor || '待审核'}`
                              : c.kind === 'hypothesis'
                                ? `新观察假设 · 依据 ${c.item.evidence?.length ?? 1} 条`
                                : (c.item.reviewReason ? '标为待核实' : '依据变更待复核')}
                          </span>
                          <strong>{c.item.title}</strong>
                          <span className="muted">{c.item.space} · {FACET_LABELS[c.item.facet] ?? c.item.facet}</span>
                        </div>
                        <div className="row">
                          <button className="btn ok sm" disabled={busy} onClick={() => void runGovAction('已放行确认', { action: 'confirm', id: c.id })}>
                            {c.kind === 'held' ? '放行确认 (c)' : c.kind === 'hypothesis' ? '确认成立 (c)' : '保留确认 (c)'}
                          </button>
                          {c.kind === 'review' && (
                            <button className="btn sm" disabled={busy} onClick={() => void runGovAction('已取消待核实标记', { action: 'unflag', id: c.id })}>取消标记</button>
                          )}
                          <button className="btn sm" disabled={busy} onClick={() => void runGovAction('已标为撤回', { action: 'retract', id: c.id })}>撤回 (r)</button>
                          <button className="btn danger sm" disabled={busy} onClick={() => void runGovAction('已遗忘', { action: 'forget', id: c.id })}>遗忘 (f)</button>
                          <button className="btn sm" onClick={() => setSkippedIds((p) => new Set([...p, c.id]))}>跳过 (s)</button>
                        </div>
                      </div>
                      <div>{c.item.body}</div>
                      {c.kind === 'review' && c.item.reviewReason && (
                        <div className="muted">存疑原因：{c.item.reviewReason}</div>
                      )}
                      {c.item.evidence?.length > 0 && (
                        <div className="muted">最新依据：{c.item.evidence[c.item.evidence.length - 1]?.quote || c.item.evidence[c.item.evidence.length - 1]?.ref}</div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="card col">
              <div className="between">
                <div>
                  <strong>批量治理与一键回滚</strong>
                  <div className="muted">误导入整批文档或来源时，按来源前缀、空间、维度、日期范围或关键词先预览再批量遗忘/撤回/标疑。</div>
                </div>
                {gov?.lastBatch && (
                  <button
                    className="btn sm"
                    disabled={busy}
                    onClick={() => void runGovAction(`已回滚最近批量操作（${gov.lastBatch.count} 条）`, { action: 'undo-last-batch' })}
                  >一键回滚上次批量操作 ({gov.lastBatch.count})</button>
                )}
              </div>
              <div className="grid-3">
                <input className="input" placeholder="来源前缀（如 feishu / import:rules）" value={batchSource} onChange={(e) => setBatchSource(e.target.value)} />
                <input className="input" placeholder="空间（如 work / projects/app）" value={batchSpace} onChange={(e) => setBatchSpace(e.target.value)} />
                <select className="input" value={batchFacet} onChange={(e) => setBatchFacet(e.target.value)}>
                  <option value="">全部维度</option>
                  {Object.entries(FACET_LABELS).map(([k, v]) => <option key={k} value={k}>{v} ({k})</option>)}
                </select>
              </div>
              <div className="grid-3">
                <input className="input" placeholder="关键词" value={batchQuery} onChange={(e) => setBatchQuery(e.target.value)} />
                <input className="input" placeholder="起始日期 YYYY-MM-DD" value={batchSince} onChange={(e) => setBatchSince(e.target.value)} />
                <input className="input" placeholder="截止日期 YYYY-MM-DD" value={batchUntil} onChange={(e) => setBatchUntil(e.target.value)} />
              </div>
              <div className="between">
                <label className="row" style={{ cursor: 'pointer' }}>
                  <input type="checkbox" checked={batchIncludeConfirmed} onChange={(e) => setBatchIncludeConfirmed(e.target.checked)} />
                  <span className="muted">包含用户已确认记录</span>
                </label>
                <div className="row">
                  <button className="btn sm" disabled={busy} onClick={() => void handlePreviewBatch()}>预览匹配项</button>
                  <button className="btn sm" disabled={busy || !batchPlan?.matched?.length} onClick={() => void handleRunBatch('flag')}>批量标待核实</button>
                  <button className="btn sm" disabled={busy || !batchPlan?.matched?.length} onClick={() => void handleRunBatch('retract')}>批量撤回</button>
                  <button className="btn danger sm" disabled={busy || !batchPlan?.matched?.length} onClick={() => void handleRunBatch('forget')}>批量遗忘</button>
                </div>
              </div>
              {batchPlan && (
                <div className="card-flat col">
                  <div className="muted">
                    匹配 {batchPlan.matched?.length ?? 0} 条
                    {batchPlan.skippedConfirmed ? ` · 已保护已确认 ${batchPlan.skippedConfirmed} 条` : ''}
                    {batchPlan.skippedSharedEvidence ? ` · 已跳过多来源共同佐证 ${batchPlan.skippedSharedEvidence} 条` : ''}
                  </div>
                  {(batchPlan.matched ?? []).slice(0, 12).map((m: any) => (
                    <div key={m.id} className="muted">- {m.title} ({m.id} · {m.space} · {m.source})</div>
                  ))}
                </div>
              )}
            </div>

            {gov?.conflicts?.length > 0 && (
              <div className="card col">
                <strong>数值与陈述冲突（{gov.conflicts.length} 对）</strong>
                {gov.conflicts.map((pair: any) => (
                  <div key={`${pair.newer.id}-${pair.older.id}`} className="card-flat col">
                    <div className="between">
                      <span className="pill warn">冲突对 · {pair.reason || '内容变化'}</span>
                      <div className="row">
                        <button className="btn pri sm" disabled={busy} onClick={() => void runGovAction('已保留新版替代旧版', { action: 'resolve-conflict', keepId: pair.newer.id, otherId: pair.older.id, mode: 'supersede' })}>保留新版替代旧版</button>
                        <button className="btn sm" disabled={busy} onClick={() => void runGovAction('已保留旧版替代新版', { action: 'resolve-conflict', keepId: pair.older.id, otherId: pair.newer.id, mode: 'supersede' })}>保留旧版</button>
                        <button className="btn sm" disabled={busy} onClick={() => void runGovAction('已裁决两条并存', { action: 'resolve-conflict', keepId: pair.newer.id, otherId: pair.older.id, mode: 'keep-both' })}>两条并存</button>
                      </div>
                    </div>
                    <div className="grid-2">
                      <div>
                        <div className="muted">较新：{pair.newer.title}（{pair.newer.id}）</div>
                        <div>{pair.newer.body}</div>
                      </div>
                      <div>
                        <div className="muted">较旧：{pair.older.title}（{pair.older.id}）</div>
                        <div>{pair.older.body}</div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {gov?.duplicates?.length > 0 && (
              <div className="card col">
                <div className="between">
                  <strong>重复记录建议（{gov.duplicates.length} 对）</strong>
                  <button className="btn pri sm" disabled={busy} onClick={() => void runGovAction('已一键合并全部重复记录', { action: 'compact-all' })}>一键合并全部重复</button>
                </div>
                {gov.duplicates.map((dup: any) => (
                  <div key={`${dup.keep.id}-${dup.drop.id}`} className="card-flat col">
                    <div className="between">
                      <span className="pill muted">{dup.reason} · 相似度 {Number(dup.score ?? 1).toFixed(2)}</span>
                      <button className="btn sm" disabled={busy} onClick={() => void runGovAction('已合并两条重复记录', { action: 'compact-merge', keepId: dup.keep.id, otherId: dup.drop.id })}>合并这两条</button>
                    </div>
                    <div className="grid-2">
                      <div>
                        <div className="muted">保留：{dup.keep.title}（{dup.keep.id}）</div>
                        <div>{dup.keep.body}</div>
                      </div>
                      <div>
                        <div className="muted">合入：{dup.drop.title}（{dup.drop.id}）</div>
                        <div>{dup.drop.body}</div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {gov?.proposedSkills?.length > 0 && (
              <div className="card col">
                <strong>AI 提议的新技能（{gov.proposedSkills.length} 个）</strong>
                {gov.proposedSkills.map((s: any) => (
                  <div key={s.slug} className="card-flat col">
                    <div className="between">
                      <div>
                        <strong>{s.name || s.slug}</strong>
                        <span className="muted" style={{ marginLeft: 8 }}>{s.description}</span>
                      </div>
                      <div className="row">
                        <button className="btn ok sm" disabled={busy} onClick={() => void runGovAction(`已批准启用技能 ${s.slug}`, { action: 'approve-skill', slug: s.slug })}>批准启用</button>
                        <button className="btn danger sm" disabled={busy} onClick={() => void runGovAction(`已拒绝技能 ${s.slug}`, { action: 'reject-skill', slug: s.slug })}>拒绝删除</button>
                      </div>
                    </div>
                    <pre className="code">{s.body}</pre>
                  </div>
                ))}
              </div>
            )}
          </>
        )}

        {subTab === 'obs' && (
          <>
            <div className="card col">
              <div className="between">
                <div>
                  <strong>后台流水线与采集队列</strong>
                  <div className="muted">
                    Worker：{obs?.worker?.busy ? `处理中 ${obs.worker.currentJob || ''}` : '空闲'} · 队列待抽：{obs?.queuedCaptures?.length ?? 0} · 失败采集：{obs?.failedCaptures?.length ?? 0}
                    {obs?.pipeline ? ` | 来源流水线：待抽 ${obs.pipeline.pending} · 已抽 ${obs.pipeline.done} · 失败 ${obs.pipeline.failed} · 暂存 ${obs.pipeline.parked}` : ''}
                  </div>
                </div>
                <div className="row">
                  <button
                    className="btn sm"
                    disabled={busy}
                    onClick={() => void (async () => {
                      setBusy(true);
                      try {
                        const r = await rpc<any>('retryFailedCaptures', { resetExtracts: true });
                        setNotice(`已重新入队 ${r.requeued} 条采集并重置 ${r.resetExtracts} 条抽取`);
                        await loadObs();
                        onRefreshPulse();
                      } finally {
                        setBusy(false);
                      }
                    })()}
                  >重试失败采集并重置抽取</button>
                </div>
              </div>
              {obs?.failedExtracts?.length > 0 && (
                <div className="col">
                  <div className="muted">抽取失败或重试过的来源：</div>
                  {obs.failedExtracts.slice(0, 8).map((fe: any) => (
                    <div key={fe.source} className="card-flat row">
                      <span className="pill warn">{fe.source}</span>
                      <span className="muted">尝试 {fe.attempts} 次 · {fe.error || '待重试'}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="card col">
              <div className="between">
                <strong>AI 读取回执账本（Receipts）</strong>
                <div className="row">
                  <button className={`btn sm ${!receiptClient ? 'pri' : ''}`} onClick={() => setReceiptClient('')}>全部客户端</button>
                  {(obs?.readsByClient ?? []).map((rc: any) => (
                    <button
                      key={rc.client}
                      className={`btn sm ${receiptClient === rc.client ? 'pri' : ''}`}
                      onClick={() => setReceiptClient(rc.client)}
                    >{rc.client} ({rc.reads})</button>
                  ))}
                  <button className="btn sm" onClick={() => void handleExport('receipts', 'csv')}>导出回执 CSV</button>
                </div>
              </div>
              {obs?.receipts?.length === 0 ? (
                <div className="muted">还没有 AI 读取回执。</div>
              ) : (
                <div className="col">
                  {(obs?.receipts ?? []).slice(0, 40).map((r: any, idx: number) => (
                    <div key={idx} className="card-flat col">
                      <div className="between">
                        <div className="row">
                          <span className="pill">{r.client}</span>
                          <strong>{r.tool}</strong>
                          {r.query && <span className="muted">查询「{r.query}」</span>}
                        </div>
                        <span className="muted">{fmtTime(r.ts)}</span>
                      </div>
                      <div className="row">
                        <span className="muted">交付 {r.ids?.length ?? 0} 条{r.dropped?.length ? ` · 略过 ${r.dropped.length} 条` : ''}：</span>
                        {(r.ids ?? []).slice(0, 6).map((id: string) => (
                          <button
                            key={id}
                            className="btn sm"
                            title="点击立刻设为仅归档 vault，不再提供给任何 AI"
                            onClick={() => void rpc('remediateReceipt', { mode: 'vault', itemId: id }).then(() => {
                              setNotice(`已将 ${id} 转为 vault（不再外发给 AI）`);
                              onRefreshPulse();
                            })}
                          >{id} → vault</button>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="card col">
              <div className="between">
                <strong>活动与安全事件流（Activity）</strong>
                <div className="row">
                  <label className="row">
                    <input type="checkbox" checked={securityOnly} onChange={(e) => setSecurityOnly(e.target.checked)} />
                    <span>仅看安全事件 (⚠)</span>
                  </label>
                  <button className="btn sm" onClick={() => void handleExport('activity', 'jsonl')}>导出 JSONL</button>
                  <button className="btn sm" onClick={() => void handleExport('activity', 'csv')}>导出 CSV</button>
                </div>
              </div>
              <div className="col">
                {(obs?.activity ?? []).slice(0, 60).map((a: any, idx: number) => (
                  <div key={idx} className="card-flat between">
                    <div className="row">
                      {a.security && <span className="pill bad">⚠ 安全事件</span>}
                      <span className="pill muted">{a.action}</span>
                      <span className="muted">{a.actor} · {a.via}</span>
                      <span>{a.detail || (a.ids ?? []).join(', ')}</span>
                    </div>
                    <span className="muted">{fmtTime(a.ts)}</span>
                  </div>
                ))}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
