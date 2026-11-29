import { useEffect, useState } from 'react';
import { rpc } from '../api';

interface SettingsModalProps {
  onClose: () => void;
  onRefreshPulse: () => void;
}

export function SettingsModal({ onClose, onRefreshPulse }: SettingsModalProps) {
  const [data, setData] = useState<any>(null);
  const [status, setStatus] = useState<string>('');
  const [err, setErr] = useState<string>('');
  const [busy, setBusy] = useState(false);

  const [provider, setProvider] = useState('');
  const [llmKey, setLlmKey] = useState('');
  const [llmModel, setLlmModel] = useState('');
  const [llmBaseUrl, setLlmBaseUrl] = useState('');
  const [noJsonMode, setNoJsonMode] = useState(false);
  const [maxTokens, setMaxTokens] = useState('');

  const [embedUrl, setEmbedUrl] = useState('');
  const [embedKey, setEmbedKey] = useState('');
  const [embedModel, setEmbedModel] = useState('text-embedding-3-small');
  const [embedDims, setEmbedDims] = useState('');

  const [syncUrl, setSyncUrl] = useState('');
  const [syncToken, setSyncToken] = useState('');
  const [syncIncludeSources, setSyncIncludeSources] = useState(false);

  const load = async () => {
    try {
      const s = await rpc('getSettings');
      setData(s);
      setProvider(s.llm.provider ?? '');
      setLlmModel(s.llm.model ?? '');
      setLlmBaseUrl(s.llm.baseUrl ?? '');
      setNoJsonMode(Boolean(s.llm.noJsonMode));
      setMaxTokens(String(s.llm.maxTokens ?? ''));
      setEmbedUrl(s.embed.baseUrl ?? '');
      setEmbedModel(s.embed.model ?? 'text-embedding-3-small');
      setEmbedDims(String(s.embed.dimensions ?? ''));
      setSyncUrl(s.sync.url ?? '');
      setSyncIncludeSources(Boolean(s.sync.includeSources));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const runAction = async (label: string, fn: () => Promise<any>) => {
    setBusy(true);
    setErr('');
    setStatus('');
    try {
      const res = await fn();
      setStatus(label);
      await load();
      onRefreshPulse();
      return res;
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      return null;
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="overlay center" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="between">
          <div>
            <h2 className="title-lg">设置 · 模型、同步与资料库</h2>
            <div className="muted">API Key 仅保存在本机 .zhiwo/.env（权限 0600），界面只显示脱敏尾号。</div>
          </div>
          <button className="btn" onClick={onClose}>关闭</button>
        </div>

        {status && <div className="pill ok">{status}</div>}
        {err && <div className="pill bad">{err}</div>}

        <div className="card-flat col">
          <div className="between">
            <strong>对话与提炼模型（LLM）</strong>
            <span className={`pill ${data?.llm.configured ? 'ok' : 'warn'}`}>
              {data?.llm.configured ? (data.llm.local ? '本地 Ollama' : '已配置') : '未配置（无 LLM 笔记模式）'}
            </span>
          </div>
          <div className="grid-2">
            <label className="col">
              <span className="muted">Provider</span>
              <select className="input" value={provider} onChange={(e) => setProvider(e.target.value)}>
                <option value="">自动 / 未选择</option>
                <option value="anthropic">Anthropic (Claude)</option>
                <option value="openai">OpenAI / 兼容接口</option>
                <option value="gemini">Google Gemini</option>
                <option value="ollama">Ollama（本地离线）</option>
              </select>
            </label>
            <label className="col">
              <span className="muted">Model</span>
              <input className="input" placeholder="如 claude-sonnet-4-6 / gpt-4o-mini / qwen2.5:14b" value={llmModel} onChange={(e) => setLlmModel(e.target.value)} />
            </label>
            <label className="col">
              <span className="muted">API Key {data?.llm.hasKey ? `（当前 ${data.llm.keyHint}）` : ''}</span>
              <input className="input" type="password" placeholder={data?.llm.hasKey ? '留空保持当前 Key，输入即覆盖' : 'sk-... / ollama 无需填写'} value={llmKey} onChange={(e) => setLlmKey(e.target.value)} />
            </label>
            <label className="col">
              <span className="muted">Base URL（可选）</span>
              <input className="input" placeholder="如 http://127.0.0.1:11434/v1" value={llmBaseUrl} onChange={(e) => setLlmBaseUrl(e.target.value)} />
            </label>
          </div>
          <div className="row">
            <label className="row">
              <input type="checkbox" checked={noJsonMode} onChange={(e) => setNoJsonMode(e.target.checked)} />
              <span className="muted">兼容模式（关闭 response_format JSON 约束）</span>
            </label>
            <label className="row">
              <span className="muted">最小 maxTokens</span>
              <input className="input" style={{ width: 90 }} placeholder="默认" value={maxTokens} onChange={(e) => setMaxTokens(e.target.value)} />
            </label>
          </div>
          <div className="row">
            <button
              className="btn pri sm"
              disabled={busy}
              onClick={() => void runAction('LLM 配置已保存', async () => {
                await rpc('saveModelSettings', {
                  llm: { provider, model: llmModel, baseUrl: llmBaseUrl, noJsonMode, maxTokens, ...(llmKey.trim() ? { apiKey: llmKey } : {}) },
                });
                setLlmKey('');
              })}
            >保存 LLM 配置</button>
            <button
              className="btn sm"
              disabled={busy}
              onClick={() => void runAction('LLM 连通测试通过', async () => {
                const res = await rpc('testModelConnection', { kind: 'llm' });
                setStatus(`LLM 连通正常：${res.provider} / ${res.model}（${res.latencyMs}ms）`);
                return res;
              })}
            >测试 LLM 连通</button>
            {data?.llm.hasKey && (
              <button
                className="btn danger sm"
                disabled={busy}
                onClick={() => void runAction('已清除 LLM Key', () => rpc('saveModelSettings', { llm: { clearKey: true } }))}
              >清除 Key</button>
            )}
          </div>
        </div>

        <div className="card-flat col">
          <div className="between">
            <strong>语义检索向量模型（Embedding）</strong>
            <span className={`pill ${data?.embed.configured ? 'ok' : 'muted'}`}>
              {data?.embed.configured ? '已配置' : '当前使用 FTS5/BM25 关键词检索'}
            </span>
          </div>
          <div className="grid-2">
            <label className="col">
              <span className="muted">Embed Base URL</span>
              <input className="input" placeholder="如 https://api.openai.com/v1 或 http://127.0.0.1:11434/v1" value={embedUrl} onChange={(e) => setEmbedUrl(e.target.value)} />
            </label>
            <label className="col">
              <span className="muted">Embed Model</span>
              <input className="input" placeholder="text-embedding-3-small / nomic-embed-text" value={embedModel} onChange={(e) => setEmbedModel(e.target.value)} />
            </label>
            <label className="col">
              <span className="muted">Embed Key {data?.embed.hasKey ? `（当前 ${data.embed.keyHint}）` : ''}</span>
              <input className="input" type="password" placeholder="留空保持或沿用 LLM Key" value={embedKey} onChange={(e) => setEmbedKey(e.target.value)} />
            </label>
            <label className="col">
              <span className="muted">向量维度（可选）</span>
              <input className="input" placeholder="如 1536" value={embedDims} onChange={(e) => setEmbedDims(e.target.value)} />
            </label>
          </div>
          <div className="row">
            <button
              className="btn pri sm"
              disabled={busy}
              onClick={() => void runAction('嵌入模型配置已保存', async () => {
                await rpc('saveModelSettings', {
                  embed: { baseUrl: embedUrl, model: embedModel, dimensions: embedDims, ...(embedKey.trim() ? { apiKey: embedKey } : {}) },
                });
                setEmbedKey('');
              })}
            >保存嵌入配置</button>
            <button
              className="btn sm"
              disabled={busy}
              onClick={() => void runAction('嵌入模型测试通过', async () => {
                const res = await rpc('testModelConnection', { kind: 'embed' });
                setStatus(`嵌入模型连通正常：${res.embedderId}（维度 ${res.dimensions}，${res.latencyMs}ms）`);
                return res;
              })}
            >测试嵌入</button>
            {data?.embed.hasKey && (
              <button
                className="btn danger sm"
                disabled={busy}
                onClick={() => void runAction('已清除嵌入 Key', () => rpc('saveModelSettings', { embed: { clearKey: true } }))}
              >清除 Key</button>
            )}
          </div>
        </div>

        <div className="card-flat col">
          <div className="between">
            <strong>云端同步与自托管节点（zhiwo sync）</strong>
            <span className="muted">同时作为方式 B：给 Claude / ChatGPT 网页提供全天候云端 Connector</span>
          </div>
          <div className="grid-2">
            <label className="col">
              <span className="muted">远端 zhiwo serve 地址</span>
              <input className="input" placeholder="https://zhiwo.your-domain.com" value={syncUrl} onChange={(e) => setSyncUrl(e.target.value)} />
            </label>
            <label className="col">
              <span className="muted">Sync Token {data?.sync.hasToken ? `（当前 ${data.sync.tokenHint}）` : ''}</span>
              <input className="input" type="password" placeholder="zw_..." value={syncToken} onChange={(e) => setSyncToken(e.target.value)} />
            </label>
          </div>
          <label className="row">
            <input type="checkbox" checked={syncIncludeSources} onChange={(e) => setSyncIncludeSources(e.target.checked)} />
            <span className="muted">同步原始对话存档（sources）</span>
          </label>
          <div className="row">
            <button
              className="btn sm"
              disabled={busy}
              onClick={() => void runAction('同步配置已保存', async () => {
                await rpc('saveAppPreferences', {
                  syncUrl: syncUrl.trim(),
                  syncIncludeSources,
                  ...(syncToken.trim() ? { syncToken: syncToken.trim() } : {}),
                });
                setSyncToken('');
              })}
            >保存同步配置</button>
            <button
              className="btn sm"
              disabled={busy}
              onClick={() => void runAction('同步预览完成', async () => {
                const res = await rpc('runVaultSync', { dryRun: true, url: syncUrl.trim() || undefined, token: syncToken.trim() || undefined, includeSources: syncIncludeSources });
                setStatus(`预览：可拉取 ${res.pulled?.length ?? 0} 条，可推送 ${res.pushed?.length ?? 0} 条，冲突 ${res.conflicts?.length ?? 0} 条`);
                return res;
              })}
            >预览双向差异</button>
            <button
              className="btn pri sm"
              disabled={busy}
              onClick={() => void runAction('同步任务已启动', () => rpc('runVaultSync', { url: syncUrl.trim() || undefined, token: syncToken.trim() || undefined, includeSources: syncIncludeSources }))}
            >立即双向同步</button>
          </div>
        </div>

        <div className="card-flat col">
          <strong>资料库、CLI 与桌面行为</strong>
          <div className="between">
            <span className="muted">当前资料库：{data?.vaultRoot ?? '...'}</span>
            <div className="row">
              <button
                className="btn sm"
                disabled={busy}
                onClick={() => void runAction('已切换资料库', async () => {
                  const picked = await window.zhiwo?.pickPath('dir');
                  if (!picked) throw new Error('已取消选择目录');
                  return rpc('switchVaultRoot', { root: picked, createIfMissing: true });
                })}
              >切换 / 新建资料库</button>
              <button className="btn sm" onClick={() => void rpc('openVaultFolder')}>在 Finder 中打开</button>
              <button
                className="btn sm"
                disabled={busy}
                onClick={() => void runAction('命令行工具已配置', async () => {
                  const res = await rpc('installCliSymlink');
                  if (!res.ok) throw new Error(res.error || '安装失败');
                  setStatus(`已在 ${res.path} 安装 zhiwo 命令`);
                  return res;
                })}
              >安装 CLI zhiwo 命令</button>
            </div>
          </div>
          <div className="row">
            <label className="row">
              <input
                type="checkbox"
                checked={Boolean(data?.prefs.closeToTray ?? true)}
                onChange={(e) => void runAction('已更新托盘设置', () => rpc('saveAppPreferences', { closeToTray: e.target.checked }))}
              />
              <span>关闭窗口时最小化到菜单栏托盘</span>
            </label>
            <label className="row">
              <input
                type="checkbox"
                checked={Boolean(data?.prefs.launchAtLogin)}
                onChange={(e) => void runAction('已更新启动项设置', () => rpc('saveAppPreferences', { launchAtLogin: e.target.checked }))}
              />
              <span>开机自启动</span>
            </label>
          </div>
          {data?.health?.report && (
            <div className="between">
              <span className="muted">
                自检：{data.health.report.counts.error} 错误 · {data.health.report.counts.warn} 警告 · {data.health.report.counts.info} 提示
              </span>
              <button
                className="btn sm"
                disabled={busy}
                onClick={() => void runAction('已尝试自动修复资料库', () => rpc('actGovernance', { action: 'doctor-fix' }))}
              >一键自动修复</button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
