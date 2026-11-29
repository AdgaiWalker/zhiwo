import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  BUILTIN_TRUSTED, SkillStore, Vault, applyCompact, applyProposedNow, checkHealth,
  embedderFromEnv, planCompact, proposeNow, readProposedNow, readReceipts, readsByClient,
  recall,
} from '@zhiwo/core';
import { sameSecret } from './auth.js';
import { HttpError, readBody } from './httpUtil.js';

/**
 * Local web management dashboard (`zhiwo ui`): strictly bound to loopback,
 * protected by an ephemeral launch token + HttpOnly cookie + CSRF/Origin check.
 */

export interface UiOptions {
  root: string;
  port?: number;
  host?: string;
}

export interface UiHandle {
  server: Server;
  url: string;
  port: number;
  token: string;
  csrf: string;
  close(): Promise<void>;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

function sendHtml(res: ServerResponse, status: number, html: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(html);
}

function parseCookies(req: IncomingMessage): Record<string, string> {
  const raw = String(req.headers.cookie ?? '');
  const out: Record<string, string> = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function dashboardHtml(csrf: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>知我 Zhiwo — 本地控制台</title>
<style>
:root{--bg:#f6f7f9;--card:#fff;--ink:#14171f;--muted:#606878;--line:#e2e6ed;--brand:#2563eb;--ok:#15803d;--warn:#b45309;--bad:#b91c1c}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
header{background:var(--card);border-bottom:1px solid var(--line);padding:12px 20px;display:flex;align-items:center;justify-content:space-between;position:sticky;top:0;z-index:10}
header h1{margin:0;font-size:17px}nav{display:flex;gap:8px}
nav button{border:1px solid var(--line);background:var(--card);padding:6px 12px;border-radius:8px;cursor:pointer;font-size:13px}
nav button.active{background:var(--brand);color:#fff;border-color:var(--brand)}
main{max-width:1040px;margin:20px auto;padding:0 16px}.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;margin-bottom:14px}
.row{display:flex;gap:12px;flex-wrap:wrap;align-items:center}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px}
.stat{padding:12px;border:1px solid var(--line);border-radius:10px}.stat b{font-size:20px;display:block}
.btn{border:1px solid var(--line);background:#fff;padding:5px 10px;border-radius:7px;cursor:pointer;font-size:12px}
.btn.pri{background:var(--brand);color:#fff;border-color:var(--brand)}.btn.danger{color:var(--bad);border-color:#fca5a5}
.pill{display:inline-block;padding:1px 7px;border-radius:999px;font-size:11px;background:#eef2ff;color:#1e40af;margin-right:6px}
.pill.warn{background:#fef3c7;color:var(--warn)}.pill.bad{background:#fee2e2;color:var(--bad)}.pill.ok{background:#dcfce7;color:var(--ok)}
pre{background:#f8fafc;border:1px solid var(--line);padding:10px;border-radius:8px;white-space:pre-wrap;word-break:break-word;margin:8px 0;font-size:12px}
input,select{border:1px solid var(--line);border-radius:8px;padding:6px 10px;font-size:13px}
.muted{color:var(--muted);font-size:12px}.split{display:grid;grid-template-columns:1fr 1fr;gap:10px}
@media(max-width:720px){.split{grid-template-columns:1fr}}
</style>
</head>
<body>
<header>
  <h1>知我 Zhiwo · 本地控制台</h1>
  <nav id="tabs">
    <button data-tab="overview" class="active">概览与当下</button>
    <button data-tab="inbox">收件箱与去重</button>
    <button data-tab="memory">记忆与修订</button>
    <button data-tab="clients">客户端与回执</button>
  </nav>
</header>
<main id="app"><div class="card">加载中…</div></main>
<script>
const CSRF = ${JSON.stringify(csrf)};
let tab = 'overview';
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
async function api(url, opts = {}) {
  const headers = { ...(opts.headers || {}), ...(opts.method === 'POST' ? {'content-type':'application/json','x-zhiwo-csrf':CSRF} : {}) };
  const r = await fetch(url, { ...opts, headers });
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}
async function post(url, body) {
  await api(url, { method: 'POST', body: JSON.stringify(body || {}) });
  await render();
}
document.getElementById('tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tab]');
  if (!b) return;
  tab = b.dataset.tab;
  document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('active', x === b));
  render();
});
document.getElementById('app').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const ds = btn.dataset;
  if (ds.act === 'search') { render(); return; }
  if (ds.act === 'now-propose') { post('/api/now/propose'); return; }
  if (ds.act === 'now-apply') { post('/api/now/apply'); return; }
  if (ds.act === 'hist') { showHist(ds.id); return; }
  if (ds.act === 'pin') { post('/api/record/pin', { id: ds.id, unpin: ds.unpin === '1' }); return; }
  if (ds.act === 'undo') { post('/api/record/undo', { id: ds.id, toRev: Number(ds.rev) }); return; }
  if (ds.act === 'trust') { post('/api/clients/trust', { client: ds.client, trust: ds.trust }); return; }
  if (ds.act === 'inbox') {
    post('/api/inbox/action', { action: ds.op, id: ds.id, keepId: ds.keep, otherId: ds.other, mode: ds.mode, slug: ds.slug });
  }
});
async function render() {
  const app = document.getElementById('app');
  try {
    if (tab === 'overview') {
      const d = await api('/api/overview');
      const c = d.report.counts;
      app.innerHTML = \`
        <div class="card">
          <div class="muted">资料库：\${esc(d.home)}</div>
          <div class="grid" style="margin-top:10px">
            <div class="stat"><b>\${c.active}</b><span class="muted">生效记录</span></div>
            <div class="stat"><b>\${c.hypotheses} / \${c.held}</b><span class="muted">假设 / 待放行</span></div>
            <div class="stat"><b>\${c.traits}</b><span class="muted">特征</span></div>
            <div class="stat"><b>\${c.superseded}</b><span class="muted">已替代（保留历史）</span></div>
          </div>
        </div>
        <div class="card">
          <div class="row" style="justify-content:space-between">
            <b>now.md 当下工作集</b>
            <div class="row">
              <button class="btn pri" data-act="now-propose">生成更新草案</button>
              \${d.proposedNow ? '<button class="btn pri" data-act="now-apply">应用草案到 now.md</button>' : ''}
            </div>
          </div>
          \${d.proposedNow ? '<div class="muted" style="margin-top:8px">待应用工作集草案：</div><pre>' + esc(d.proposedNow) + '</pre>' : ''}
          <pre>\${esc(d.now || '（空）')}</pre>
        </div>
        <div class="card"><b>健康检查</b>\${d.report.findings.length ? d.report.findings.map((f) => '<div style="margin-top:6px"><span class="pill ' + (f.severity==='error'?'bad':f.severity==='warn'?'warn':'ok') + '">' + esc(f.severity) + '</span>' + esc(f.message) + (f.hint ? ' <span class="muted">(' + esc(f.hint) + ')</span>' : '') + '</div>').join('') : '<div class="muted" style="margin-top:6px">一切正常。</div>'}</div>
        <div class="card"><b>me.md / glossary.md</b><pre>\${esc(d.me || '（me.md 为空）')}</pre>\${d.glossary ? '<pre>' + esc(d.glossary) + '</pre>' : ''}</div>\`;
    } else if (tab === 'inbox') {
      const d = await api('/api/inbox');
      const cardItem = (i, btns) => \`<div style="border-top:1px solid var(--line);padding:10px 0"><span class="pill">\${esc(i.space)} · \${esc(i.facet)}</span><b>\${esc(i.title)}</b> <span class="muted">\${esc(i.id)}</span><div>\${esc(i.body)}</div><div class="row" style="margin-top:6px">\${btns}</div></div>\`;
      app.innerHTML = \`
        <div class="card"><b>待放行（\${d.inbox.held.length}）</b>\${d.inbox.held.map((i) => cardItem(i, \`<button class="btn pri" data-act="inbox" data-op="confirm" data-id="\${esc(i.id)}">放行</button><button class="btn danger" data-act="inbox" data-op="forget" data-id="\${esc(i.id)}">忘记</button>\`)).join('') || '<div class="muted">无</div>'}</div>
        <div class="card"><b>假设（\${d.inbox.hypotheses.length}）</b>\${d.inbox.hypotheses.map((i) => cardItem(i, \`<button class="btn pri" data-act="inbox" data-op="confirm" data-id="\${esc(i.id)}">确认是对的</button><button class="btn" data-act="inbox" data-op="retract" data-id="\${esc(i.id)}">标错撤回</button><button class="btn danger" data-act="inbox" data-op="forget" data-id="\${esc(i.id)}">忘记</button>\`)).join('') || '<div class="muted">无</div>'}</div>
        <div class="card"><b>冲突对（\${d.conflicts.length}）</b>\${d.conflicts.map((p) => \`<div style="border-top:1px solid var(--line);padding:10px 0"><div class="split"><div><span class="pill ok">较新 / 推荐</span><b>\${esc(p.newer.id)}</b><pre>\${esc(p.newer.body)}</pre></div><div><span class="pill warn">另一条</span><b>\${esc(p.older.id)}</b><pre>\${esc(p.older.body)}</pre></div></div><div class="row"><button class="btn pri" data-act="inbox" data-op="resolve-conflict" data-keep="\${esc(p.newer.id)}" data-other="\${esc(p.older.id)}" data-mode="supersede">保留较新替代后者</button><button class="btn" data-act="inbox" data-op="resolve-conflict" data-keep="\${esc(p.older.id)}" data-other="\${esc(p.newer.id)}" data-mode="supersede">保留后者替代较新</button><button class="btn" data-act="inbox" data-op="resolve-conflict" data-keep="\${esc(p.newer.id)}" data-other="\${esc(p.older.id)}" data-mode="keep-both">两条并存</button></div></div>\`).join('') || '<div class="muted">无冲突</div>'}</div>
        <div class="card"><b>待复核（\${d.inbox.review.length}）</b>\${d.inbox.review.map((i) => cardItem(i, \`<button class="btn pri" data-act="inbox" data-op="confirm" data-id="\${esc(i.id)}">确认仍有效</button><button class="btn" data-act="inbox" data-op="retract" data-id="\${esc(i.id)}">撤回</button><button class="btn danger" data-act="inbox" data-op="forget" data-id="\${esc(i.id)}">忘记</button>\`)).join('') || '<div class="muted">无</div>'}</div>
        <div class="card"><b>可合并的重复记录（\${d.compact.duplicates.length} 组）</b>\${d.compact.duplicates.map((g) => \`<div style="border-top:1px solid var(--line);padding:10px 0"><span class="pill">\${esc(g.reason)} (\${esc(g.score)})</span>保留 <b>\${esc(g.keep.id)}</b>：\${esc(g.keep.body)}<div class="muted">归并：\${g.drop.map((x)=>esc(x.id + '「' + x.body + '」')).join('；')}</div><div class="row" style="margin-top:6px"><button class="btn pri" data-act="inbox" data-op="compact-merge" data-keep="\${esc(g.keep.id)}" data-other="\${esc(g.drop[0].id)}">合并到 \${esc(g.keep.id)}</button></div></div>\`).join('') || '<div class="muted">无明显重复</div>'}</div>
        <div class="card"><b>待批准技能（\${d.proposedSkills.length}）</b>\${d.proposedSkills.map((k) => \`<div style="border-top:1px solid var(--line);padding:10px 0"><b>\${esc(k.slug)}</b> — \${esc(k.description)}<pre>\${esc(k.body)}</pre><div class="row"><button class="btn pri" data-act="inbox" data-op="approve-skill" data-slug="\${esc(k.slug)}">批准生效</button><button class="btn danger" data-act="inbox" data-op="reject-skill" data-slug="\${esc(k.slug)}">拒绝删除</button></div></div>\`).join('') || '<div class="muted">无</div>'}</div>\`;
    } else if (tab === 'memory') {
      const q = document.getElementById('mq')?.value ?? '';
      const d = await api('/api/search?q=' + encodeURIComponent(q));
      const pins = new Set(Object.values(d.pins || {}).flat());
      app.innerHTML = \`
        <div class="card"><div class="row"><input id="mq" style="flex:1" placeholder="关键词或问题检索（留空列最近记录）" value="\${esc(q)}" /><button class="btn pri" data-act="search">检索</button></div></div>
        <div class="card">\${d.items.map((i) => \`<div style="border-top:1px solid var(--line);padding:10px 0"><span class="pill">\${esc(i.space)} · \${esc(i.facet)}</span><b>\${esc(i.title)}</b> <span class="muted">\${esc(i.id)} v\${i.rev||1}</span><div>\${esc(i.body)}</div><div class="row" style="margin-top:6px"><button class="btn" data-act="pin" data-id="\${esc(i.id)}" data-unpin="\${pins.has(i.id)?'1':'0'}">\${pins.has(i.id)?'取消置顶':'置顶'}</button><button class="btn" data-act="hist" data-id="\${esc(i.id)}">修订历史</button></div><div id="h-\${esc(i.id)}"></div></div>\`).join('') || '<div class="muted">没有记录</div>'}</div>\`;
    } else if (tab === 'clients') {
      const d = await api('/api/clients');
      app.innerHTML = \`
        <div class="card"><b>客户端信任等级与权限</b>\${d.clients.map((c) => \`<div class="row" style="border-top:1px solid var(--line);padding:8px 0;justify-content:space-between"><div><b>\${esc(c.name)}</b> <span class="pill \${c.trust==='trusted'?'ok':'warn'}">\${esc(c.trust)}</span><span class="muted">\${esc(c.spaces.join(','))}</span></div><button class="btn" data-act="trust" data-client="\${esc(c.name)}" data-trust="\${c.trust==='trusted'?'untrusted':'trusted'}">改为 \${c.trust==='trusted'?'untrusted':'trusted'}</button></div>\`).join('')}</div>
        <div class="card"><b>各客户端读取统计</b>\${d.readsByClient.map((r) => \`<div style="margin-top:6px"><b>\${esc(r.client)}</b>：\${r.reads} 次交付 · \${r.records} 条去重记录 <span class="muted">(\${esc(r.last)})</span></div>\`).join('') || '<div class="muted">暂无读取回执</div>'}</div>
        <div class="card"><b>最近回执</b>\${d.receipts.map((r) => \`<div class="muted" style="margin-top:4px">\${esc(r.ts.slice(0,19).replace('T',' '))} · \${esc(r.client)} · \${esc(r.tool)} · \${esc((r.versions||r.ids).join(', '))}</div>\`).join('') || '<div class="muted">无</div>'}</div>\`;
    }
  } catch (err) {
    app.innerHTML = '<div class="card">出错了：' + esc(err.message) + '</div>';
  }
}
async function showHist(id) {
  const el = document.getElementById('h-' + id);
  const d = await api('/api/record/history?id=' + encodeURIComponent(id));
  el.innerHTML = d.revisions.length ? d.revisions.map((r) => \`<pre>v\${r.rev} (\${esc(r.action)} @ \${esc(r.ts)}) <button class="btn" data-act="undo" data-id="\${esc(id)}" data-rev="\${esc(r.rev)}">恢复到此版</button>\n\${esc(r.text)}</pre>\`).join('') : '<div class="muted">只有当前版本，无历史快照。</div>';
}
render();
</script>
</body>
</html>`;
}

export async function startUiServer(opts: UiOptions): Promise<UiHandle> {
  const host = opts.host ?? '127.0.0.1';
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(`zhiwo ui 只能绑定回环地址（如 127.0.0.1），拒绝监听 ${host}`);
  }
  const token = randomBytes(16).toString('hex');
  const csrf = randomBytes(16).toString('hex');
  const sessionSecret = createHash('sha256').update(`zhiwo-ui:${token}`).digest('hex');
  let baseUrl = '';

  const isAuthed = (req: IncomingMessage): boolean => {
    const cookie = parseCookies(req).zhiwo_ui;
    if (cookie && sameSecret(cookie, sessionSecret)) return true;
    const hdr = req.headers['x-zhiwo-ui-token'];
    return typeof hdr === 'string' && sameSecret(hdr, token);
  };

  const verifyPostOrigin = (req: IncomingMessage) => {
    const origin = req.headers.origin;
    if (origin) {
      let originUrl: URL;
      try { originUrl = new URL(origin); } catch { throw new HttpError(403, 'forbidden', 'invalid origin'); }
      if (originUrl.origin !== new URL(baseUrl).origin) {
        throw new HttpError(403, 'forbidden', 'cross-origin request refused');
      }
    }
    const gotCsrf = req.headers['x-zhiwo-csrf'];
    if (typeof gotCsrf !== 'string' || !sameSecret(gotCsrf, csrf)) {
      throw new HttpError(403, 'forbidden', 'missing or invalid CSRF token');
    }
  };

  async function route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', baseUrl);
    const path = url.pathname;

    if (req.method === 'GET' && path === '/') {
      const qTok = url.searchParams.get('token');
      if (qTok && sameSecret(qTok, token)) {
        sendHtml(res, 200, dashboardHtml(csrf), {
          'set-cookie': `zhiwo_ui=${encodeURIComponent(sessionSecret)}; HttpOnly; SameSite=Strict; Path=/`,
        });
        return;
      }
      if (isAuthed(req)) {
        sendHtml(res, 200, dashboardHtml(csrf));
        return;
      }
      sendHtml(res, 401, '<h3>需要本地启动 token。请从 zhiwo ui 打印的地址打开。</h3>');
      return;
    }

    if (!path.startsWith('/api/')) {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }
    if (!isAuthed(req)) throw new HttpError(401, 'unauthorized', 'authentication required');
    if (req.method === 'POST') verifyPostOrigin(req);

    const vault = Vault.open(opts.root);
    try {
      if (req.method === 'GET' && path === '/api/overview') {
        sendJson(res, 200, {
          home: opts.root,
          report: checkHealth(vault),
          me: vault.readDoc('me'),
          now: vault.readDoc('now'),
          glossary: vault.readDoc('glossary'),
          proposedNow: readProposedNow(vault),
        });
        return;
      }
      if (req.method === 'POST' && path === '/api/now/propose') {
        const p = await proposeNow(vault);
        sendJson(res, 200, { ok: true, usedLlm: p.usedLlm, basedOn: p.basedOn });
        return;
      }
      if (req.method === 'POST' && path === '/api/now/apply') {
        applyProposedNow(vault);
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === 'GET' && path === '/api/inbox') {
        const compact = await planCompact(vault, { embedder: embedderFromEnv() });
        sendJson(res, 200, {
          inbox: vault.inbox(),
          conflicts: compact.conflicts,
          compact,
          proposedSkills: new SkillStore(vault).list('proposed'),
        });
        return;
      }
      if (req.method === 'POST' && path === '/api/inbox/action') {
        const b = JSON.parse((await readBody(req)) || '{}') as Record<string, string>;
        if (b.action === 'confirm' && b.id) vault.confirm(b.id);
        else if (b.action === 'retract' && b.id) vault.retract(b.id);
        else if (b.action === 'forget' && b.id) vault.forget(b.id);
        else if (b.action === 'resolve-conflict' && b.keepId && b.otherId) {
          vault.resolveConflictPair(b.keepId, b.otherId, b.mode === 'keep-both' ? 'keep-both' : 'supersede');
        } else if (b.action === 'compact-merge' && b.keepId && b.otherId) {
          vault.mergeDuplicate(b.keepId, b.otherId);
        } else if (b.action === 'approve-skill' && b.slug) {
          new SkillStore(vault).approve(b.slug);
        } else if (b.action === 'reject-skill' && b.slug) {
          new SkillStore(vault).remove(b.slug, 'proposed');
        } else if (b.action === 'compact-all') {
          const p = await planCompact(vault, { embedder: embedderFromEnv() });
          applyCompact(vault, p);
        } else {
          throw new HttpError(400, 'invalid_action', 'unsupported inbox action');
        }
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === 'GET' && path === '/api/search') {
        const q = (url.searchParams.get('q') ?? '').trim();
        const space = url.searchParams.get('space')?.trim() || undefined;
        const facet = url.searchParams.get('facet')?.trim() || undefined;
        const policy = vault.policy('cli');
        const items = q
          ? (await recall(vault, policy, q, {
            spaces: space ? [space] : undefined,
            facets: facet ? [facet] : undefined,
            limit: 40, receipt: false, embedder: embedderFromEnv(),
          })).items
          : vault.list({
            statuses: ['active', 'hypothesis'],
            ...(space ? { spaces: [space] } : {}),
            ...(facet ? { facets: [facet] } : {}),
            limit: 50,
          }).map((h) => h.item);
        sendJson(res, 200, { items, pins: vault.config().contextPacks?.pins ?? {} });
        return;
      }
      if (req.method === 'POST' && path === '/api/record/pin') {
        const b = JSON.parse((await readBody(req)) || '{}') as { id?: string; unpin?: boolean; scope?: string };
        if (!b.id) throw new HttpError(400, 'invalid_request', 'id is required');
        if (b.unpin) vault.unpin(b.id, b.scope);
        else vault.pin(b.id, b.scope ?? '*');
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === 'GET' && path === '/api/record/history') {
        const id = url.searchParams.get('id')?.trim();
        if (!id) throw new HttpError(400, 'invalid_request', 'id is required');
        sendJson(res, 200, { current: vault.get(id)?.item ?? null, revisions: vault.revisions(id) });
        return;
      }
      if (req.method === 'POST' && path === '/api/record/undo') {
        const b = JSON.parse((await readBody(req)) || '{}') as { id?: string; toRev?: number };
        if (!b.id) throw new HttpError(400, 'invalid_request', 'id is required');
        const restored = vault.undo(b.id, new Date(), { toRev: b.toRev });
        sendJson(res, 200, { ok: true, item: restored });
        return;
      }
      if (req.method === 'GET' && path === '/api/clients') {
        const names = new Set([...BUILTIN_TRUSTED, 'claude-ai', 'chatgpt', 'grok', ...Object.keys(vault.config().clients)]);
        const clients = [...names].map((n) => {
          const p = vault.policy(n);
          return { name: n, trust: p.trust ?? 'untrusted', spaces: p.spaces, facets: p.facets };
        });
        sendJson(res, 200, {
          clients,
          readsByClient: readsByClient(vault),
          receipts: readReceipts(vault, { limit: 30 }),
        });
        return;
      }
      if (req.method === 'POST' && path === '/api/clients/trust') {
        const b = JSON.parse((await readBody(req)) || '{}') as { client?: string; trust?: string };
        if (!b.client || (b.trust !== 'trusted' && b.trust !== 'untrusted')) {
          throw new HttpError(400, 'invalid_request', 'client and trusted|untrusted required');
        }
        vault.setTrust(b.client, b.trust);
        sendJson(res, 200, { ok: true });
        return;
      }
      sendJson(res, 404, { error: 'not_found' });
    } finally {
      vault.close();
    }
  }

  const server = createServer((req, res) => {
    route(req, res).catch((err: unknown) => {
      if (res.headersSent) { res.end(); return; }
      if (err instanceof HttpError) { sendJson(res, err.status, { error: err.code, message: err.message }); return; }
      sendJson(res, 500, { error: 'internal_error', message: (err as Error).message });
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(opts.port ?? 8789, host, () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });
  const port = (server.address() as AddressInfo).port;
  const hostFmt = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  baseUrl = `http://${hostFmt}:${port}`;

  return {
    server,
    port,
    token,
    csrf,
    url: `${baseUrl}/?token=${token}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
