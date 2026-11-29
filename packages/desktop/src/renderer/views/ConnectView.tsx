import { useCallback, useEffect, useState } from 'react';
import { VISIBILITY_LABELS, copyText, fmtTime, rpc } from '../api';

interface ConnectViewProps {
  onRefreshPulse: () => void;
}

const STATE_PILL: Record<string, { text: string; cls: string }> = {
  connected: { text: '已接入', cls: 'ok' },
  partial: { text: '部分接入', cls: 'warn' },
  'outdated-path': { text: '路径过期', cls: 'bad' },
  'not-connected': { text: '未接入', cls: 'muted' },
};

export function ConnectView({ onRefreshPulse }: ConnectViewProps) {
  const [subTab, setSubTab] = useState<'agents' | 'connector' | 'sources'>('agents');
  const [agents, setAgents] = useState<any>(null);
  const [connector, setConnector] = useState<any>(null);
  const [sources, setSources] = useState<any>(null);

  // Single-agent drawer state
  const [drawerAgent, setDrawerAgent] = useState<any>(null);
  const [chMcp, setChMcp] = useState(true);
  const [chStart, setChStart] = useState(true);
  const [chCap, setChCap] = useState(true);
  const [diffPreview, setDiffPreview] = useState<any>(null);
  const [ctxPreview, setCtxPreview] = useState<any>(null);
  const [customSpaces, setCustomSpaces] = useState('*');
  const [customFacets, setCustomFacets] = useState('*');

  // Connector wizard state
  const [cfToken, setCfToken] = useState('');
  const [cfUrl, setCfUrl] = useState('');
  const [tokenLabel, setTokenLabel] = useState('claude-ai');
  const [newToken, setNewToken] = useState('');
  const [proxyUpstream, setProxyUpstream] = useState('https://api.openai.com/v1');
  const [proxyClient, setProxyClient] = useState('proxy-app');
  const [proxyInject, setProxyInject] = useState(false);
  const [exportKind, setExportKind] = useState<'instructions' | 'user-md' | 'soul-md'>('instructions');
  const [exportText, setExportText] = useState('');

  // Sources / backfill / import / internalize state
  const [bfDays, setBfDays] = useState('30');
  const [bfLocalOnly, setBfLocalOnly] = useState(false);
  const [bfExtract, setBfExtract] = useState(false);
  const [bfPreview, setBfPreview] = useState<any>(null);
  const [importPath, setImportPath] = useState('');
  const [importLocalOnly, setImportLocalOnly] = useState(false);
  const [importExtract, setImportExtract] = useState(false);
  const [importPreview, setImportPreview] = useState<any>(null);
  const [intBudget, setIntBudget] = useState('40000');
  const [intPreview, setIntPreview] = useState<any>(null);
  const [srcQuery, setSrcQuery] = useState('');
  const [srcHits, setSrcHits] = useState<any[] | null>(null);
  const [srcDetail, setSrcDetail] = useState<any>(null);

  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [err, setErr] = useState('');

  const loadAgents = useCallback(async () => {
    try {
      setAgents(await rpc('getAgentsOverview'));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, []);

  const loadConnector = useCallback(async () => {
    try {
      const c = await rpc<any>('getConnectorOverview');
      setConnector(c);
      if (c.proxy?.upstream) setProxyUpstream(c.proxy.upstream);
      if (c.proxy?.client) setProxyClient(c.proxy.client);
      setProxyInject(Boolean(c.proxy?.inject));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, []);

  const loadSources = useCallback(async () => {
    try {
      setSources(await rpc('listSources', { limit: 80 }));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    if (subTab === 'agents') void loadAgents();
    else if (subTab === 'connector') void loadConnector();
    else void loadSources();
  }, [subTab, loadAgents, loadConnector, loadSources]);

  const runConnAction = async (msg: string, fn: () => Promise<any>) => {
    setBusy(true);
    setErr('');
    setNotice('');
    try {
      const res = await fn();
      setNotice(msg);
      if (subTab === 'agents') await loadAgents();
      else if (subTab === 'connector') await loadConnector();
      else await loadSources();
      onRefreshPulse();
      return res;
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      return null;
    } finally {
      setBusy(false);
    }
  };

  const openAgentDrawer = async (agent: any) => {
    setDrawerAgent(agent);
    setChMcp(agent.connection?.mcp ?? Boolean(agent.supports?.mcp));
    setChStart(agent.connection?.sessionStart ?? Boolean(agent.supports?.sessionStart));
    setChCap(!agent.connection?.capturePaused && Boolean(agent.supports?.capture));
    setCustomSpaces((agent.policy?.spaces ?? ['*']).join(', '));
    setCustomFacets((agent.policy?.facets ?? ['*']).join(', '));
    setCtxPreview(null);
    try {
      const prev = await rpc('previewAgentConnect', { target: agent.target });
      setDiffPreview(prev);
    } catch {
      setDiffPreview(null);
    }
  };

  return (
    <div className="content-scroll">
      <div className="page-wrap">
        <div className="between">
          <div>
            <h2 className="title-lg">连接 · AI 工具、网页端 Connector 与来源</h2>
            <div className="muted">一键检测本机 AI 工具并管理通道与权限；将本机记忆安全提供给 Claude / ChatGPT 网页端。</div>
          </div>
          <div className="tabs">
            <button className={`tab-btn ${subTab === 'agents' ? 'active' : ''}`} onClick={() => setSubTab('agents')}>本机工具与远程权限</button>
            <button className={`tab-btn ${subTab === 'connector' ? 'active' : ''}`} onClick={() => setSubTab('connector')}>网页端 Connector 向导</button>
            <button className={`tab-btn ${subTab === 'sources' ? 'active' : ''}`} onClick={() => setSubTab('sources')}>来源存档与导入回填</button>
          </div>
        </div>

        {notice && <div className="pill ok">{notice}</div>}
        {err && <div className="pill bad">{err}</div>}

        {subTab === 'agents' && agents && (
          <>
            <div className="card between">
              <div>
                <strong>全局会话采集</strong>
                <div className="muted">开启后，已接入的编码助手会在每次对话结束写入 .zhiwo/queue 并由后台 worker 异步抽取。</div>
              </div>
              <button
                className={`btn sm ${agents.captureEnabled ? 'ok' : ''}`}
                disabled={busy}
                onClick={() => void runConnAction(agents.captureEnabled ? '已暂停全局采集' : '已开启全局采集', () => rpc('toggleGlobalCapture', { enabled: !agents.captureEnabled }))}
              >{agents.captureEnabled ? '● 全局采集中（点击暂停）' : '○ 全局采集已暂停（点击开启）'}</button>
            </div>

            <div className="grid-2">
              {(agents.local ?? []).map((a: any) => {
                const st = STATE_PILL[a.connection?.state] ?? STATE_PILL['not-connected']!;
                return (
                  <div key={a.target} className="card col">
                    <div className="between">
                      <div className="row">
                        <strong>{a.label}</strong>
                        <span className={`pill ${st.cls}`}>{st.text}</span>
                        {a.installed ? <span className="pill ok">本机已安装</span> : <span className="pill muted">未检测到</span>}
                      </div>
                      <span className="muted">{a.target}</span>
                    </div>
                    <div className="muted">
                      检测依据：{a.evidence || '未发现配置文件或命令'} · 信任：{a.policy?.trust} · 已读取 {a.reads?.reads ?? 0} 次
                      {a.lastCapturedAt ? ` · 最近采集 ${fmtTime(a.lastCapturedAt)}` : ''}
                    </div>
                    <div className="row">
                      {a.supports?.mcp && <span className={`pill ${a.connection?.mcp ? 'ok' : 'muted'}`}>MCP {a.connection?.mcp ? '✓' : '—'}</span>}
                      {a.supports?.sessionStart && <span className={`pill ${a.connection?.sessionStart ? 'ok' : 'muted'}`}>启动注入 {a.connection?.sessionStart ? '✓' : '—'}</span>}
                      {a.supports?.capture && <span className={`pill ${a.connection?.effectiveCapture ? 'ok' : 'muted'}`}>会话采集 {a.connection?.effectiveCapture ? '✓' : '—'}</span>}
                    </div>
                    <div className="row">
                      <button
                        className="btn pri sm"
                        disabled={busy}
                        onClick={() => void runConnAction(`已完成 ${a.label} 一键接入`, () => rpc('applyAgentConnect', { target: a.target }))}
                      >{a.connection?.state === 'outdated-path' ? '修复路径' : a.connection?.state === 'connected' ? '刷新接入' : '一键接入'}</button>
                      <button className="btn sm" onClick={() => void openAgentDrawer(a)}>通道与权限 →</button>
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="card col">
              <strong>远程 / 网页客户端权限策略（Remote Clients）</strong>
              <div className="muted">Claude.ai、ChatGPT 等远程客户端默认不受信任（untrusted），写入会先进入收件箱等你确认。</div>
              <div className="col">
                {(agents.remote ?? []).map((r: any) => (
                  <div key={r.name} className="card-flat between">
                    <div>
                      <strong>{r.name}</strong>
                      <span className={`pill ${r.policy?.trust === 'trusted' ? 'ok' : 'warn'}`} style={{ marginLeft: 8 }}>{r.policy?.trust}</span>
                      <span className="muted" style={{ marginLeft: 8 }}>
                        空间: {(r.policy?.spaces ?? ['*']).join(', ')} · 权限: {(r.policy?.permissions ?? []).join('/')} · 读取 {r.reads?.reads ?? 0} 次
                      </span>
                    </div>
                    <div className="row">
                      <button className="btn sm" onClick={() => void runConnAction(`${r.name} 已设为编程搭档`, () => rpc('updateAgentPolicy', { client: r.name, patch: { preset: 'coding-partner' } }))}>编程搭档</button>
                      <button className="btn sm" onClick={() => void runConnAction(`${r.name} 已设为严格只读`, () => rpc('updateAgentPolicy', { client: r.name, patch: { preset: 'strict-readonly' } }))}>严格只读</button>
                      <button
                        className="btn sm"
                        onClick={() => void rpc('previewAgentContext', { client: r.name }).then((pv) => setCtxPreview({ ...pv, title: `${r.name} 上下文预览` }))}
                      >预览视角</button>
                    </div>
                  </div>
                ))}
              </div>
              {ctxPreview && (
                <div className="card-flat col">
                  <div className="between">
                    <strong>{ctxPreview.title || ctxPreview.client} · 约 {ctxPreview.tokens} tokens · 交付 {ctxPreview.ids?.length ?? 0} 条</strong>
                    <button className="btn sm" onClick={() => setCtxPreview(null)}>关闭</button>
                  </div>
                  <pre className="code">{ctxPreview.text || '（该客户端视角下暂无可交付记忆）'}</pre>
                </div>
              )}
            </div>
          </>
        )}

        {subTab === 'connector' && connector && (
          <>
            {connector.pendingRequests?.length > 0 && (
              <div className="card col" style={{ borderColor: 'var(--brand)' }}>
                <strong>等待你授权连接的外部网页客户端（OAuth PKCE）</strong>
                {connector.pendingRequests.map((req: any) => (
                  <div key={req.id} className="card-flat between">
                    <div>
                      <strong>{req.clientName}</strong>
                      <div className="muted">回调：{req.redirectUri} · 发起时间 {fmtTime(new Date(req.createdAt).toISOString())}</div>
                    </div>
                    <div className="row">
                      <button className="btn pri sm" onClick={() => void runConnAction(`已批准 ${req.clientName} 连接`, () => rpc('resolveConnectorAuth', { id: req.id, decision: 'approve' }))}>批准接入</button>
                      <button className="btn danger sm" onClick={() => void runConnAction(`已拒绝 ${req.clientName}`, () => rpc('resolveConnectorAuth', { id: req.id, decision: 'deny' }))}>拒绝</button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div className="card col">
              <strong>第 1 步 · 选择让外网访问本机 Zhiwo 的方式（方式 A 零服务器 vs 方式 B 自托管云端）</strong>
              <div className="grid-2">
                <div className="card-flat col">
                  <strong>方式 A：零服务器直连（桌面托管隧道）</strong>
                  <div className="muted">
                    当前状态：{connector.tunnel?.status} ({connector.tunnel?.mode})
                    {connector.tunnel?.publicUrl ? ` · ${connector.tunnel.publicUrl}` : ''}
                  </div>
                  {connector.tunnel?.error && <div className="pill bad">{connector.tunnel.error}</div>}
                  <div className="row">
                    <button className="btn sm" disabled={busy} onClick={() => void runConnAction('已关闭内网穿透隧道', () => rpc('configureTunnel', { mode: 'off' }))}>关闭穿透</button>
                    <button
                      className="btn sm"
                      disabled={busy || !connector.tunnel?.tailscaleAvailable}
                      onClick={() => void runConnAction('已开启 Tailscale Funnel', () => rpc('configureTunnel', { mode: 'tailscale' }))}
                    >Tailscale Funnel {!connector.tunnel?.tailscaleAvailable ? '(未检测到)' : ''}</button>
                    <button
                      className="btn pri sm"
                      disabled={busy || !connector.tunnel?.cloudflaredAvailable}
                      onClick={() => void runConnAction('已启动 Cloudflare Quick Tunnel', () => rpc('configureTunnel', { mode: 'cloudflare-quick' }))}
                    >Cloudflare Quick {!connector.tunnel?.cloudflaredAvailable ? '(未装 cloudflared)' : ''}</button>
                  </div>
                  <div className="row">
                    <input className="input" style={{ flex: 1 }} placeholder="Cloudflare Named Tunnel Token" value={cfToken} onChange={(e) => setCfToken(e.target.value)} />
                    <input className="input" style={{ flex: 1 }} placeholder="固定公网域名 https://..." value={cfUrl} onChange={(e) => setCfUrl(e.target.value)} />
                    <button
                      className="btn sm"
                      disabled={busy || !cfToken.trim()}
                      onClick={() => void runConnAction('已配置 Cloudflare Named Tunnel', () => rpc('configureTunnel', { mode: 'cloudflare-token', token: cfToken, publicUrl: cfUrl }))}
                    >启动命名隧道</button>
                  </div>
                </div>

                <div className="card-flat col">
                  <strong>方式 B：自托管云端 zhiwo serve 同步节点</strong>
                  <div className="muted">
                    {connector.hasCloudSyncNode
                      ? `已绑定云端节点：${connector.syncUrl}（合盖离线后 Claude/ChatGPT 仍可全天候接入）`
                      : '尚未绑定云端节点，可在右下角「设置 → 云端同步与自托管节点」填写服务器地址与 Token。'}
                  </div>
                  {connector.hasCloudSyncNode && (
                    <div>
                      <button
                        className="btn pri sm"
                        disabled={busy}
                        onClick={() => void runConnAction('已启动与云端节点的双向同步', () => rpc('runVaultSync', {}))}
                      >立即同步记忆到云端节点</button>
                    </div>
                  )}
                </div>
              </div>
            </div>

            <div className="card col">
              <strong>第 2 步 · 复制 Connector 地址与授权码</strong>
              <div className="muted">支持 Anthropic Claude（Custom Connector）与 OpenAI ChatGPT（Developer Mode 填完整 /mcp，深度研究填 /mcp/readonly）。</div>
              <div className="col">
                {[
                  ['完整可读可写 MCP 地址（Claude / ChatGPT Dev）', connector.mcpUrl],
                  ['只读 MCP 地址（ChatGPT 深度研究 search/fetch）', connector.readonlyMcpUrl],
                  ['浏览器油猴 / 对话归档接口 (/v1/ingest)', connector.ingestUrl],
                  ['自定义指令 / 上下文拉取接口 (/v1/context)', connector.contextUrl],
                ].map(([label, val]) => (
                  <div key={String(label)} className="card-flat between">
                    <div className="col" style={{ gap: 2 }}>
                      <span className="muted">{label}</span>
                      <code>{val}</code>
                    </div>
                    <button className="btn sm" onClick={() => void copyText(String(val)).then(() => setNotice(`已复制 ${label}`))}>复制</button>
                  </div>
                ))}
                {connector.approvalCode && (
                  <div className="card-flat between">
                    <div className="col" style={{ gap: 2 }}>
                      <span className="muted">本机服务 OAuth 网页授权批准码（如在外部浏览器手动完成授权）</span>
                      <code style={{ fontSize: 16, fontWeight: 700 }}>{connector.approvalCode}</code>
                    </div>
                    <button className="btn sm" onClick={() => void copyText(String(connector.approvalCode)).then(() => setNotice('已复制批准码'))}>复制</button>
                  </div>
                )}
              </div>
            </div>

            <div className="card col">
              <strong>第 3 步 · 个人访问 Token、API 日志代理与静态导出兜底</strong>
              <div className="row">
                <input className="input" placeholder="客户端名称（如 custom-agent）" value={tokenLabel} onChange={(e) => setTokenLabel(e.target.value)} />
                <button
                  className="btn pri sm"
                  disabled={busy || !tokenLabel.trim()}
                  onClick={() => void runConnAction('已生成个人 Bearer Token', async () => {
                    const res = await rpc<any>('createConnectorToken', tokenLabel.trim());
                    setNewToken(res.token);
                    return res;
                  })}
                >签发 Token</button>
              </div>
              {newToken && (
                <div className="card-flat between">
                  <div className="col" style={{ gap: 2 }}>
                    <span className="pill warn">请立即复制（只完整显示这一次）</span>
                    <code>{newToken}</code>
                  </div>
                  <button className="btn sm" onClick={() => void copyText(newToken).then(() => setNotice('已复制新 Token'))}>复制 Token</button>
                </div>
              )}
              {(connector.tokens ?? []).length > 0 && (
                <div className="col">
                  {connector.tokens.map((t: any) => (
                    <div key={t.id} className="card-flat between">
                      <span className="muted">{t.id} · {t.label} · {t.kind} · {fmtTime(t.createdAt)}</span>
                      <button className="btn danger sm" onClick={() => void runConnAction(`已吊销 ${t.label}`, () => rpc('revokeConnectorToken', t.id))}>吊销</button>
                    </div>
                  ))}
                </div>
              )}

              <div className="card-flat col">
                <div className="between">
                  <strong>本地 API 日志代理（Proxy）</strong>
                  <span className={`pill ${connector.proxy?.running ? 'ok' : 'muted'}`}>
                    {connector.proxy?.running ? `运行中 ${connector.proxy.url}` : '未运行'}
                  </span>
                </div>
                <div className="row">
                  <input className="input" style={{ flex: 1 }} placeholder="上游 API 地址" value={proxyUpstream} onChange={(e) => setProxyUpstream(e.target.value)} />
                  <input className="input" style={{ width: 140 }} placeholder="客户端标记" value={proxyClient} onChange={(e) => setProxyClient(e.target.value)} />
                  <label className="row">
                    <input type="checkbox" checked={proxyInject} onChange={(e) => setProxyInject(e.target.checked)} />
                    <span className="muted">自动注入我的上下文</span>
                  </label>
                  <button
                    className="btn sm"
                    disabled={busy}
                    onClick={() => void runConnAction(connector.proxy?.running ? '已停止代理' : '已启动代理', () => rpc('configureProxy', {
                      running: !connector.proxy?.running,
                      upstream: proxyUpstream,
                      client: proxyClient,
                      inject: proxyInject,
                    }))}
                  >{connector.proxy?.running ? '停止代理' : '启动代理'}</button>
                </div>
              </div>

              <div className="card-flat col">
                <div className="between">
                  <strong>无法连 MCP 时：静态导出给自定义指令 / USER.md / SOUL.md</strong>
                  <div className="row">
                    <select className="input" value={exportKind} onChange={(e) => setExportKind(e.target.value as any)}>
                      <option value="instructions">自定义指令短版 (&lt;1500 字)</option>
                      <option value="user-md">USER.md 关于我</option>
                      <option value="soul-md">SOUL.md 和我相处</option>
                    </select>
                    <button
                      className="btn sm"
                      onClick={() => void rpc<string>('getStaticExportText', { kind: exportKind }).then(setExportText)}
                    >生成导出文本</button>
                    {exportText && <button className="btn sm" onClick={() => void copyText(exportText).then(() => setNotice('已复制导出文本'))}>复制文本</button>}
                  </div>
                </div>
                {exportText && <pre className="code">{exportText}</pre>}
              </div>
            </div>
          </>
        )}

        {subTab === 'sources' && (
          <>
            <div className="grid-3">
              <div className="card col">
                <strong>本机历史会话回填</strong>
                <div className="row">
                  <span className="muted">最近</span>
                  <input className="input" style={{ width: 70 }} value={bfDays} onChange={(e) => setBfDays(e.target.value)} />
                  <span className="muted">天</span>
                </div>
                <label className="row"><input type="checkbox" checked={bfLocalOnly} onChange={(e) => setBfLocalOnly(e.target.checked)} /><span className="muted">标为仅本地模型抽取</span></label>
                <label className="row"><input type="checkbox" checked={bfExtract} onChange={(e) => setBfExtract(e.target.checked)} /><span className="muted">入库后立即参与抽取</span></label>
                <div className="row">
                  <button
                    className="btn sm"
                    disabled={busy}
                    onClick={() => void rpc('previewBackfill', { days: Number(bfDays) || 30 }).then(setBfPreview)}
                  >预览范围</button>
                  <button
                    className="btn pri sm"
                    disabled={busy}
                    onClick={() => void runConnAction('后台历史回填任务已启动', () => rpc('runBackfillNow', { days: Number(bfDays) || 30, localOnly: bfLocalOnly, extract: bfExtract }))}
                  >立即回填</button>
                </div>
                {bfPreview && <div className="muted">可回填 {bfPreview.sessionsCount} 个会话 · 预计 {bfPreview.totals?.tokens?.input ?? 0} 输入 tokens</div>}
              </div>

              <div className="card col">
                <strong>导入 ChatGPT / Claude / Gemini 导出包</strong>
                <div className="row">
                  <input className="input" style={{ flex: 1 }} placeholder="导出 zip / folder / json 路径" value={importPath} onChange={(e) => setImportPath(e.target.value)} />
                  <button
                    className="btn sm"
                    onClick={() => void window.zhiwo?.pickPath('file').then((p) => { if (p) setImportPath(p); })}
                  >选择文件</button>
                </div>
                <label className="row"><input type="checkbox" checked={importLocalOnly} onChange={(e) => setImportLocalOnly(e.target.checked)} /><span className="muted">仅允许本地模型读取</span></label>
                <label className="row"><input type="checkbox" checked={importExtract} onChange={(e) => setImportExtract(e.target.checked)} /><span className="muted">立即参与抽取</span></label>
                <div className="row">
                  <button
                    className="btn sm"
                    disabled={busy || !importPath.trim()}
                    onClick={() => void rpc('previewChatImport', { filePath: importPath.trim() }).then(setImportPreview).catch((e) => setErr(String(e)))}
                  >预览导出</button>
                  <button
                    className="btn pri sm"
                    disabled={busy || !importPath.trim()}
                    onClick={() => void runConnAction('后台导入任务已启动', () => rpc('runChatImportNow', { filePath: importPath.trim(), localOnly: importLocalOnly, extract: importExtract }))}
                  >开始导入</button>
                </div>
                {importPreview && <div className="muted">格式：{importPreview.formats?.join(', ')} · {importPreview.conversations} 段对话 · {importPreview.turns} 轮</div>}
              </div>

              <div className="card col">
                <strong>高价值会话深度内化（Internalize）</strong>
                <div className="row">
                  <span className="muted">输入 Token 预算</span>
                  <input className="input" style={{ width: 95 }} value={intBudget} onChange={(e) => setIntBudget(e.target.value)} />
                </div>
                <div className="muted">自动评分挑出自我陈述与纠正最密集的对话，优先抽取并跨对话归纳。</div>
                <div className="row">
                  <button
                    className="btn sm"
                    disabled={busy}
                    onClick={() => void rpc('previewInternalizeNow', { budgetTokens: Number(intBudget) || 40000 }).then(setIntPreview)}
                  >预览计划</button>
                  <button
                    className="btn pri sm"
                    disabled={busy}
                    onClick={() => void runConnAction('深度内化后台任务已启动', () => rpc('runInternalizeNow', { budgetTokens: Number(intBudget) || 40000 }))}
                  >启动内化</button>
                </div>
                {intPreview && <div className="muted">选中 {intPreview.selected?.length ?? 0} 段 · 约 {intPreview.tokens ?? 0} tokens</div>}
              </div>
            </div>

            <div className="card col">
              <div className="between">
                <strong>来源层对话存档（Sources · {sources?.items?.length ?? 0} 份）</strong>
                <div className="row">
                  <input
                    className="input"
                    placeholder="检索原始对话原文…"
                    value={srcQuery}
                    onChange={(e) => setSrcQuery(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter' && srcQuery.trim()) void rpc<any[]>('searchSourceTurns', { query: srcQuery.trim() }).then(setSrcHits); }}
                  />
                  <button className="btn sm" onClick={() => { if (srcQuery.trim()) void rpc<any[]>('searchSourceTurns', { query: srcQuery.trim() }).then(setSrcHits); }}>搜原文</button>
                  {srcHits && <button className="btn sm" onClick={() => setSrcHits(null)}>返回列表</button>}
                </div>
              </div>

              {srcHits ? (
                <div className="col">
                  {srcHits.length === 0 ? <div className="muted">原文中未搜到匹配内容。</div> : srcHits.map((h: any, idx: number) => (
                    <div key={idx} className="card-flat col">
                      <div className="between">
                        <strong>{h.source?.client}:{h.source?.id}</strong>
                        <span className="muted">{h.source?.title || ''}</span>
                      </div>
                      <pre className="code">{h.excerpt}</pre>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="col">
                  {(sources?.items ?? []).map((env: any) => {
                    const ref = `${env.client}:${env.id}`;
                    return (
                      <div key={ref} className="card-flat between">
                        <div className="col" style={{ gap: 3 }}>
                          <div className="row">
                            <span className="pill">{env.client}</span>
                            <strong>{env.title || env.id}</strong>
                            <span className="pill muted">{env.channel}</span>
                            <span className="pill muted">{env.space}</span>
                            <span className={`pill ${env.localOnly ? 'warn' : 'muted'}`}>{env.localOnly ? '仅本地模型' : '允许云端'}</span>
                            <span className="pill muted">{VISIBILITY_LABELS[env.visibility] ?? env.visibility}</span>
                          </div>
                          <span className="muted">{ref} · {fmtTime(env.updatedAt)}</span>
                        </div>
                        <div className="row">
                          <button className="btn sm" onClick={() => void rpc('getSourceDetail', ref).then(setSrcDetail)}>看原文</button>
                          <button
                            className="btn sm"
                            onClick={() => void runConnAction('已切换本地/云端处理限制', () => rpc('updateSourceFlags', { ref, localOnly: !env.localOnly }))}
                          >{env.localOnly ? '允许云端' : '限本地'}</button>
                          <button
                            className="btn sm"
                            onClick={() => void runConnAction('已切换原文分享状态', () => rpc('updateSourceFlags', { ref, share: env.visibility !== 'agents' && env.visibility !== 'public' }))}
                          >{env.visibility === 'agents' || env.visibility === 'public' ? '取消分享' : '分享原文'}</button>
                          <button
                            className="btn sm"
                            onClick={() => void runConnAction('已切换抽取开关', () => rpc('updateSourceFlags', { ref, extract: !env.extract }))}
                          >{env.extract ? '暂停抽取' : '参与抽取'}</button>
                          <button
                            className="btn danger sm"
                            onClick={() => void runConnAction(`已移除来源 ${ref}`, () => rpc('removeSource', ref))}
                          >删除</button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {drawerAgent && (
        <div className="overlay" onClick={() => setDrawerAgent(null)}>
          <div className="drawer" onClick={(e) => e.stopPropagation()}>
            <div className="between">
              <div>
                <h3 className="title-md">{drawerAgent.label} · 接入与权限控制台</h3>
                <div className="muted">{drawerAgent.evidence || drawerAgent.target}</div>
              </div>
              <button className="btn sm" onClick={() => setDrawerAgent(null)}>关闭</button>
            </div>

            <div className="card-flat col">
              <strong>1. 独立通道开关</strong>
              {drawerAgent.supports?.mcp && (
                <label className="switch-row">
                  <span>写入 MCP 配置</span>
                  <input
                    type="checkbox"
                    checked={chMcp}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setChMcp(next);
                      void rpc('previewAgentConnect', { target: drawerAgent.target, channels: { mcp: next, sessionStart: chStart, capture: chCap } }).then(setDiffPreview);
                    }}
                  />
                </label>
              )}
              {drawerAgent.supports?.sessionStart && (
                <label className="switch-row">
                  <span>会话启动上下文注入（SessionStart）</span>
                  <input
                    type="checkbox"
                    checked={chStart}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setChStart(next);
                      void rpc('previewAgentConnect', { target: drawerAgent.target, channels: { mcp: chMcp, sessionStart: next, capture: chCap } }).then(setDiffPreview);
                    }}
                  />
                </label>
              )}
              {drawerAgent.supports?.capture && (
                <label className="switch-row">
                  <span>会话自动采集（Stop / SessionEnd）</span>
                  <input
                    type="checkbox"
                    checked={chCap}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setChCap(next);
                      void rpc('previewAgentConnect', { target: drawerAgent.target, channels: { mcp: chMcp, sessionStart: chStart, capture: next } }).then(setDiffPreview);
                    }}
                  />
                </label>
              )}
              <div className="row">
                <button
                  className="btn pri sm"
                  disabled={busy}
                  onClick={() => void runConnAction(`已应用 ${drawerAgent.label} 接入配置`, async () => {
                    await rpc('applyAgentConnect', { target: drawerAgent.target, channels: { mcp: chMcp, sessionStart: chStart, capture: chCap } });
                    const prev = await rpc('previewAgentConnect', { target: drawerAgent.target, channels: { mcp: chMcp, sessionStart: chStart, capture: chCap } });
                    setDiffPreview(prev);
                  })}
                >应用接入配置</button>
                <button
                  className="btn danger sm"
                  disabled={busy}
                  onClick={() => void runConnAction(`已断开 ${drawerAgent.label}`, async () => {
                    await rpc('disconnectAgent', drawerAgent.target);
                    setDrawerAgent(null);
                  })}
                >断开移除配置</button>
              </div>
              {diffPreview?.changes?.length > 0 && (
                <div className="col">
                  <span className="muted">即将写入/修改的本机配置文件 Diff：</span>
                  {diffPreview.changes.map((c: any) => (
                    <div key={c.path} className="col" style={{ gap: 2 }}>
                      <span className="muted">{c.path}</span>
                      <pre className="code">{c.after || '（移除条目）'}</pre>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="card-flat col">
              <strong>2. 最小授权策略（Presets + 矩阵）</strong>
              <div className="row">
                <button className="btn sm" onClick={() => void runConnAction('已套用「编程搭档」策略', () => rpc('updateAgentPolicy', { client: drawerAgent.target, patch: { preset: 'coding-partner' } }))}>编程搭档</button>
                <button className="btn sm" onClick={() => void runConnAction('已套用「全量个人助手」策略', () => rpc('updateAgentPolicy', { client: drawerAgent.target, patch: { preset: 'full' } }))}>全量个人助手</button>
                <button className="btn sm" onClick={() => void runConnAction('已套用「严格只读」策略', () => rpc('updateAgentPolicy', { client: drawerAgent.target, patch: { preset: 'strict-readonly' } }))}>严格只读</button>
              </div>
              <div className="grid-2">
                <label className="col">
                  <span className="muted">可见空间（逗号分隔，* 或 projects/*）</span>
                  <input className="input" value={customSpaces} onChange={(e) => setCustomSpaces(e.target.value)} />
                </label>
                <label className="col">
                  <span className="muted">可见维度（逗号分隔，或 *）</span>
                  <input className="input" value={customFacets} onChange={(e) => setCustomFacets(e.target.value)} />
                </label>
              </div>
              <div className="row">
                <button
                  className="btn sm"
                  onClick={() => void runConnAction('已更新空间与维度矩阵', () => rpc('updateAgentPolicy', {
                    client: drawerAgent.target,
                    patch: {
                      spaces: customSpaces.split(',').map((s) => s.trim()).filter(Boolean),
                      facets: customFacets.split(',').map((s) => s.trim()).filter(Boolean),
                    },
                  }))}
                >保存自定义矩阵</button>
                <button
                  className="btn sm"
                  onClick={() => void rpc('previewAgentContext', { client: drawerAgent.target }).then(setCtxPreview)}
                >实时预览它能看到的上下文</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {srcDetail && (
        <div className="overlay" onClick={() => setSrcDetail(null)}>
          <div className="drawer" onClick={(e) => e.stopPropagation()}>
            <div className="between">
              <div>
                <h3 className="title-md">{srcDetail.title || srcDetail.id}</h3>
                <div className="muted">{srcDetail.client}:{srcDetail.id} · {srcDetail.space}</div>
              </div>
              <button className="btn sm" onClick={() => setSrcDetail(null)}>关闭</button>
            </div>
            <div className="col">
              {(srcDetail.turns ?? []).map((t: any, idx: number) => (
                <div key={idx} className="card-flat col">
                  <div className="between">
                    <strong>{t.role}</strong>
                    <span className="muted">{fmtTime(t.at)}</span>
                  </div>
                  <div style={{ whiteSpace: 'pre-wrap' }}>{t.text}</div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
