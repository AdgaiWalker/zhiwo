import { useCallback, useEffect, useState } from 'react';
import { rpc } from './api';
import { ChatView } from './views/ChatView';
import { ConnectView } from './views/ConnectView';
import { GovernanceView } from './views/GovernanceView';
import { MemoryView } from './views/MemoryView';
import { SettingsModal } from './views/SettingsModal';

type Tab = 'chat' | 'governance' | 'memories' | 'connect';

export default function App() {
  const [tab, setTab] = useState<Tab>('chat');
  const [govSub, setGovSub] = useState<string>('inbox');
  const [pulse, setPulse] = useState<any>(null);
  const [oauthRequests, setOauthRequests] = useState<any[]>([]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [busyInit, setBusyInit] = useState(false);
  const [err, setErr] = useState('');

  const refreshPulse = useCallback(async () => {
    try {
      const p = await rpc<any>('getPulse');
      setPulse(p);
      if (p?.pendingOAuthCount > 0) {
        const c = await rpc<any>('getConnectorOverview');
        setOauthRequests(c.pendingRequests ?? []);
      } else {
        setOauthRequests([]);
      }
      setErr('');
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void refreshPulse();
    if (!window.zhiwo?.onEvent) return;
    return window.zhiwo.onEvent((ev) => {
      if (ev.type === 'pulse' || ev.type === 'worker' || ev.type === 'oauth-request' || ev.type === 'tunnel' || ev.type === 'proxy') {
        void refreshPulse();
      }
    });
  }, [refreshPulse]);

  const navigate = (nextTab: Tab, sub?: string) => {
    setTab(nextTab);
    if (nextTab === 'governance' && sub) setGovSub(sub);
  };

  const resolveOAuth = async (id: string, decision: 'approve' | 'deny') => {
    try {
      await rpc('resolveConnectorAuth', { id, decision });
      await refreshPulse();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  const dotClass = !pulse?.vaultExists
    ? 'warn'
    : pulse?.worker?.busy
      ? 'busy'
      : (pulse?.securityAlertsRecent > 0 || pulse?.queueFailed > 0 || pulse?.pipelineFailed > 0)
        ? 'bad'
        : (pulse?.pendingCount > 0 || pulse?.queuePending > 0 || pulse?.pipelinePending > 0)
          ? 'warn'
          : '';

  const heartbeatText = !pulse
    ? '连接中…'
    : !pulse.vaultExists
      ? '待创建资料库'
      : pulse.worker?.busy
        ? `正在运行：${pulse.worker.currentJob || '后台任务'}`
        : `空闲 · 新增 ${pulse.capturedToday} / 读取 ${pulse.readsToday}`;

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <h1>知我 Zhiwo</h1>
          <span className="pill muted">本机</span>
        </div>

        <nav className="nav-list">
          <button className={`nav-btn ${tab === 'chat' ? 'active' : ''}`} onClick={() => navigate('chat')}>
            <span>💬 对话</span>
          </button>
          <button className={`nav-btn ${tab === 'governance' ? 'active' : ''}`} onClick={() => navigate('governance', 'inbox')}>
            <span>🧭 治理与观测</span>
            {(pulse?.pendingCount ?? 0) > 0 && <span className="badge">{pulse.pendingCount}</span>}
          </button>
          <button className={`nav-btn ${tab === 'memories' ? 'active' : ''}`} onClick={() => navigate('memories')}>
            <span>🧠 记忆</span>
          </button>
          <button className={`nav-btn ${tab === 'connect' ? 'active' : ''}`} onClick={() => navigate('connect')}>
            <span>🔌 连接</span>
            {(pulse?.unconnectedTools?.length ?? 0) > 0 && <span className="badge">{pulse.unconnectedTools.length}</span>}
          </button>
        </nav>

        <div className="sidebar-foot">
          <button className="heartbeat" title="点击打开运行与审计日志" onClick={() => navigate('governance', 'obs')}>
            <span className={`dot ${dotClass}`} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{heartbeatText}</span>
          </button>
          <button className="nav-btn" onClick={() => setSettingsOpen(true)}>
            <span>⚙️ 设置</span>
          </button>
        </div>
      </aside>

      <main className="main-area">
        {oauthRequests.length > 0 && (
          <div className="oauth-banner">
            <div>
              <strong>{oauthRequests[0].clientName}</strong> 请求接入你的 Zhiwo 资料库
              <span className="muted" style={{ marginLeft: 8 }}>{oauthRequests[0].redirectUri}</span>
            </div>
            <div className="row">
              <button className="btn pri sm" onClick={() => void resolveOAuth(oauthRequests[0].id, 'approve')}>批准并连接</button>
              <button className="btn danger sm" onClick={() => void resolveOAuth(oauthRequests[0].id, 'deny')}>拒绝</button>
            </div>
          </div>
        )}

        {err && <div style={{ padding: '8px 18px' }}><span className="pill bad">{err}</span></div>}

        {pulse && !pulse.vaultExists ? (
          <div className="content-scroll">
            <div className="page-wrap" style={{ maxWidth: 640, marginTop: 40 }}>
              <div className="card col">
                <h2 className="title-lg">欢迎使用知我 Zhiwo 桌面端</h2>
                <div className="muted">
                  你的记忆、对话原文与规则完全保存在本机纯文本资料库中，不锁定厂商，由你掌控每一次被 AI 读取的权限。
                </div>
                <div className="card-flat col">
                  <strong>当前资料库路径</strong>
                  <code>{pulse.vaultRoot}</code>
                  <span className="muted">点击下方按钮即可初始化并自动开启本机 MCP / Connector 服务。</span>
                </div>
                <div className="row">
                  <button
                    className="btn pri"
                    disabled={busyInit}
                    onClick={() => void (async () => {
                      setBusyInit(true);
                      try {
                        await rpc('switchVaultRoot', { root: pulse.vaultRoot, createIfMissing: true });
                        await refreshPulse();
                      } catch (e) {
                        setErr(e instanceof Error ? e.message : String(e));
                      } finally {
                        setBusyInit(false);
                      }
                    })()}
                  >{busyInit ? '正在初始化…' : '创建并启用资料库'}</button>
                  <button
                    className="btn"
                    disabled={busyInit}
                    onClick={() => void (async () => {
                      const picked = await window.zhiwo?.pickPath('dir');
                      if (!picked) return;
                      setBusyInit(true);
                      try {
                        await rpc('switchVaultRoot', { root: picked, createIfMissing: true });
                        await refreshPulse();
                      } catch (e) {
                        setErr(e instanceof Error ? e.message : String(e));
                      } finally {
                        setBusyInit(false);
                      }
                    })()}
                  >选择其他目录…</button>
                </div>
              </div>
            </div>
          </div>
        ) : (
          <>
            {tab === 'chat' && <ChatView pulse={pulse} onRefreshPulse={() => void refreshPulse()} onNavigate={navigate} />}
            {tab === 'governance' && <GovernanceView initialSub={govSub} onRefreshPulse={() => void refreshPulse()} />}
            {tab === 'memories' && <MemoryView onRefreshPulse={() => void refreshPulse()} />}
            {tab === 'connect' && <ConnectView onRefreshPulse={() => void refreshPulse()} />}
          </>
        )}
      </main>

      {settingsOpen && <SettingsModal onClose={() => setSettingsOpen(false)} onRefreshPulse={() => void refreshPulse()} />}
    </div>
  );
}
