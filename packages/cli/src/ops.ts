import { spawn } from 'node:child_process';
import { basename } from 'node:path';
import {
  captureOffByEnv,
  DEFAULT_BACKFILL_DAYS, TRANSCRIPT_CLIENTS, Vault, captureEvent, drainCaptureQueue, failedCaptures, embedderFromEnv, enqueueCapture,
  importAgentDocsInVault, isCaptureClient, isLlmConfigured, isValidSpace, loadEnvFile, OpsStore, parseEnvEntries,
  pendingCaptures, pipelineStatus, planBackfill, planChatImport, planDocImport, planInternalize,
  processSources, internalize, readAgentDocs, readFeishuConfig, readReceipts, READ_TOOLS, findExports, WatchState,
  readsByClient, renderItem, runBackfill, runChatImport, runDocImport, saveFeishuConfig, searchSources, syncFeishu,
  tryLock, updateEnvFile, type DocSourceKind, type TranscriptClient, statePath,
} from '@zhiwo/core';
import type { Opts, Out } from './command.js';
import { syncExports } from './remote.js';

/**
 * Commands for the sources layer, history, the pipeline, capture and
 * backfill: the bodies behind the commands registered in `commands/*.ts`,
 * written against (vault, options, out) so tests can call them directly.
 */


const num = (v: unknown): number | undefined => {
  const n = Number(v);
  return v !== undefined && v !== true && Number.isFinite(n) && n >= 0 ? n : undefined;
};
const kb = (n: number) => (n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.ceil(n / 1e3)} KB`);
const wan = (n: number) => (n >= 10_000 ? `${(n / 10_000).toFixed(1)} 万` : String(n));
const day = (iso?: string) => (iso ? iso.slice(0, 16).replace('T', ' ') : '');

export function sourcesCommand(vault: Vault, rest: string[], o: Opts, out: Out): void {
  const [sub = 'list', ref] = rest;
  if (sub === 'list') {
    const list = vault.sources.list({ client: typeof o.client === 'string' ? o.client : undefined });
    if (!list.length) { out('来源层是空的。会话采集、zhiwo backfill 和导入会往这里写。'); return; }
    for (const s of list.slice(0, num(o.limit) ?? 50)) {
      const flags = [s.ended ? '' : '进行中', s.extract ? '' : '只存不抽取', s.localOnly ? '仅本地模型' : ''].filter(Boolean).join('，');
      out(`${s.client}:${s.id}  ${day(s.updatedAt)}  ${s.space}  ${s.turnCount} 轮${flags ? `  〔${flags}〕` : ''}`);
    }
    const size = vault.sources.size();
    out(`\n共 ${size.count} 份，${kb(size.bytes)}。`);
    return;
  }
  if (!ref && sub !== 'search' && !((sub === 'local-only' || sub === 'allow-cloud') && typeof o.client === 'string')) {
    throw new Error(`zhiwo sources ${sub} <来源>（写成 客户端:id，或 id 的开头）`);
  }
  if (sub === 'show') {
    const s = vault.sources.find(ref!);
    if (!s) throw new Error(`没有找到来源 ${ref}`);
    out(`${s.client}:${s.id}\n文件    ${s.path}\n空间    ${s.space}\n时间    ${day(s.occurredAt)} → ${day(s.updatedAt)}${s.ended ? '（已结束）' : ''}`);
    out(`通道    ${s.channel} · ${s.fidelity === 'verbatim' ? '原文' : '转述'} · 可见级别 ${s.visibility}${s.extract ? '' : ' · 只存不抽取'}${s.localOnly ? ' · 仅本地模型' : ''}`);
    if (s.redactions.length) out(`已隐去  ${s.redactions.map((r) => `${r.kind} ${r.count}`).join('，')}`);
    const label = { user: '你', assistant: '助手', pasted: '粘贴' } as const;
    out('');
    for (const t of s.turns.slice(0, num(o.limit) ?? 20)) out(`[${label[t.role]}] ${t.text.replace(/\s+/g, ' ').slice(0, 160)}`);
    if (s.turns.length > (num(o.limit) ?? 20)) out(`…（共 ${s.turns.length} 轮，完整内容在 ${s.path}）`);
    return;
  }
  if (sub === 'rm') {
    const s = vault.sources.remove(ref!);
    vault.activity({ action: 'source-remove', detail: `${s.client}:${s.id}` });
    out(`已删除来源 ${s.client}:${s.id}。从它抽取出的记录还在，用 zhiwo log 能查到是哪些。`);
    return;
  }
  if (sub === 'search') {
    const query = rest.slice(1).join(' ').trim();
    if (!query) throw new Error('zhiwo sources search <关键词>');
    const hits = searchSources(vault, query, { limit: num(o.limit) ?? 10, client: typeof o.client === 'string' ? o.client : undefined });
    if (!hits.length) { out('没有找到。'); return; }
    const who = { user: '你', assistant: '助手', pasted: '粘贴' } as const;
    for (const h of hits) {
      out(`${(h.at ?? '').slice(0, 16).replace('T', ' ')}  ${h.source}  第 ${h.turn + 1} 轮（${who[h.role]}）${h.visibility === 'derive' ? '' : `  〔${h.visibility}〕`}`);
      out(`  ${h.excerpt.replace(/\s+/g, ' ')}`);
    }
    return;
  }
  if (sub === 'share' || sub === 'unshare') {
    const s = vault.sources.update(ref!, { visibility: sub === 'share' ? 'agents' : 'derive' });
    vault.activity({ action: 'source-visibility', detail: `${s.client}:${s.id} → ${s.visibility}`, security: sub === 'share' });
    out(sub === 'share'
      ? `${s.client}:${s.id} 的原文现在可以被 AI 用 lookup_source 查到（仍受各客户端能看的空间限制）。`
      : `${s.client}:${s.id} 的原文不再提供给 AI，只用于提炼。`);
    return;
  }
  if (sub === 'extract' || sub === 'park') {
    const s = vault.sources.update(ref!, { extract: sub === 'extract' });
    out(sub === 'extract' ? `${s.client}:${s.id} 会在下次 zhiwo process 时抽取。` : `${s.client}:${s.id} 只存不抽取。`);
    return;
  }
  if (sub === 'local-only' || sub === 'allow-cloud') {
    const localOnly = sub === 'local-only';
    if (ref) {
      const s = vault.sources.update(ref, { localOnly });
      vault.activity({ action: 'source-consent', detail: `${s.client}:${s.id} → ${localOnly ? 'local-only' : 'allow-cloud'}`, security: !localOnly });
      out(localOnly
        ? `${s.client}:${s.id} 已标为仅本地模型处理，不会发往云端 LLM 或云端嵌入接口。`
        : `${s.client}:${s.id} 已允许使用已配置的模型处理（含云端）。`);
      return;
    }
    const client = String(o.client);
    const list = vault.sources.list({ client });
    for (const env of list) vault.sources.update(`${env.client}:${env.id}`, { localOnly });
    vault.activity({ action: 'source-consent', detail: `client:${client} (${list.length}) → ${localOnly ? 'local-only' : 'allow-cloud'}`, security: !localOnly });
    out(localOnly
      ? `已将 ${client} 的 ${list.length} 份来源标为仅本地模型处理。`
      : `已允许 ${client} 的 ${list.length} 份来源使用云端模型处理。`);
    return;
  }
  throw new Error(`未知的子命令 ${sub}。可用：list / show / search / rm / extract / park / share / unshare / local-only / allow-cloud`);
}

export function historyCommand(vault: Vault, rest: string[], out: Out): void {
  const id = rest[0];
  if (!id) throw new Error('zhiwo history <id>');
  const cur = vault.get(id);
  const revs = vault.revisions(id);
  if (!cur && !revs.length) throw new Error(`没有找到 ${id}`);
  if (cur) out(`当前  第 ${cur.item.rev ?? 1} 版  ${cur.item.status}  ${renderItem(cur.item, { max: 100 })}`);
  else out('当前  （文件已删除，可以用 zhiwo undo 恢复）');
  for (const r of [...revs].reverse()) {
    const title = /^# (.*)$/m.exec(r.text)?.[1] ?? '';
    const status = /^status: (\S+)/m.exec(r.text)?.[1] ?? '';
    out(`      第 ${r.rev} 版  ${status.padEnd(10)} ${day(r.ts)}  ${r.action} · ${r.actor} · ${r.via}  ${title.slice(0, 60)}`);
  }
}

export function logCommand(vault: Vault, o: Opts, out: Out): void {
  const entries = vault.readActivity({
    security: o.security === true,
    id: typeof o.id === 'string' ? o.id : undefined,
    limit: num(o.limit) ?? 30,
  });
  if (!entries.length) { out(o.security ? '没有安全事件。' : '活动日志是空的。'); return; }
  for (const a of entries) {
    out(`${day(a.ts)}  ${a.security ? '⚠ ' : ''}${a.action.padEnd(12)} ${a.actor} · ${a.via}${a.ids?.length ? `  ${a.ids.join(', ')}` : ''}${a.detail ? `  ${a.detail}` : ''}`);
  }
}

export function captureCommand(vault: Vault, rest: string[], o: Opts, out: Out): void {
  const [sub] = rest;
  const project = typeof o.project === 'string' ? o.project : undefined;
  if (sub === 'on' || sub === 'off') {
    const c = vault.setCapture(sub === 'on', project);
    out(project ? `项目 ${project} 的会话采集已${sub === 'on' ? '打开' : '关闭'}。` : `会话采集已${c.enabled ? '打开' : '关闭'}。`);
    return;
  }
  const c = vault.captureConfig();
  out(`会话采集：${c.enabled ? '开' : '关'}${captureOffByEnv() ? '（被环境变量 ZHIWO_CAPTURE_OFF 关闭）' : ''}`);
  if (c.excludeProjects.length) out(`不采集的项目：${c.excludeProjects.join('，')}`);
  const last = new Map<string, string>();
  for (const s of vault.sources.list()) if (!last.has(s.client)) last.set(s.client, s.updatedAt);
  for (const client of TRANSCRIPT_CLIENTS) out(`  ${client.padEnd(12)} 最近一次：${last.has(client) ? day(last.get(client)) : '还没有'}`);
  const q = pendingCaptures(vault.root).length;
  if (q) out(`队列里还有 ${q} 个会话等待处理（zhiwo process）。`);
}

/**
 * The hook: record the request and start a background worker. Must return in
 * well under a second and never fail the host tool.
 */
export function hookCapture(home: string, client: string, stdin: string, launch: { node: string; bin: string }): void {
  if (captureOffByEnv() || !isCaptureClient(client)) return;
  let payload: Record<string, unknown> = {};
  try { payload = JSON.parse(stdin || '{}'); } catch { /* use defaults */ }
  const transcriptPath = typeof payload.transcript_path === 'string' ? payload.transcript_path
    : typeof payload.transcriptPath === 'string' ? payload.transcriptPath : undefined;
  const sessionId = String(payload.session_id ?? payload.sessionId ?? payload.conversation_id ?? payload.conversationId ?? '');
  if (!sessionId && !transcriptPath) return;
  const cwd = typeof payload.cwd === 'string' ? payload.cwd
    : Array.isArray(payload.workspacePaths) && typeof payload.workspacePaths[0] === 'string' ? payload.workspacePaths[0]
      : Array.isArray(payload.workspace_roots) && typeof payload.workspace_roots[0] === 'string' ? payload.workspace_roots[0]
        : undefined;
  enqueueCapture(home, {
    client,
    sessionId: sessionId || transcriptPath!,
    transcriptPath,
    cwd,
    event: captureEvent(payload.hook_event_name ?? payload.hookEventName ?? payload.event),
    at: new Date().toISOString(),
  });
  spawnWorker(home, launch);
}

/**
 * Start `zhiwo process` in the background, detached from the calling hook.
 * `ZHIWO_NO_SPAWN=1` turns this off (tests, or running the worker by hand).
 */
export function spawnWorker(home: string, launch: { node: string; bin: string }): void {
  if (process.env.ZHIWO_NO_SPAWN === '1') return;
  const child = spawn(launch.node, [launch.bin, 'process', '--quiet', '--home', home], {
    detached: true, stdio: 'ignore', windowsHide: true, env: process.env,
  });
  child.unref();
}

export async function processCommand(vault: Vault, o: Opts, out: Out): Promise<void> {
  if (o.status) {
    const st = pipelineStatus(vault, { includeParked: o['include-backfill'] === true });
    out(`来源 ${st.sources} 份（其中 ${st.parked} 份只存不抽取）`);
    out(`已抽取完 ${st.caughtUp} 份 · 待处理 ${st.pending} 个窗口 · 会话还在进行 ${st.open} 份 · 失败 ${st.failed} 份 · 提示词已更新待重跑 ${st.outdated} 份${st.blockedLocalOnly ? ` · 仅本地等待 ${st.blockedLocalOnly} 份` : ''}`);
    if (st.pending) out(`待处理部分约 ${wan(st.pendingTokens)} 输入 token（不含模型输出）。`);
    if (st.blockedLocalOnly) out('标为仅本地的来源：配置本地 ZHIWO_LLM_BASE_URL 后抽取，或用 zhiwo sources allow-cloud <来源> 放行。');
    if (st.failed) out('失败的来源：zhiwo process --retry 重新尝试。');
    if (st.outdated) out('提示词版本变了：zhiwo process --rerun 用新版本从头重抽这些来源。');
    const failedReq = failedCaptures(vault.root).length;
    if (failedReq) out(`${failedReq} 个会话采集请求反复失败，已移到 .zhiwo/queue/failed/（原因见 zhiwo log）。`);
    out(`当前抽取版本：${st.version}`);
    const q = pendingCaptures(vault.root).length;
    if (q) out(`队列里还有 ${q} 个会话没进来源层。`);
    return;
  }
  const quiet = o.quiet === true;
  const say: Out = quiet ? () => {} : out;
  // One worker at a time; a second one just leaves. A request can land after the running worker
  // last looked at the queue but before it let go of the lock, so after releasing, look again
  // and take another turn if something is waiting and nobody else picked it up.
  for (let turn = 0; turn < 5; turn += 1) {
    const release = tryLock(statePath(vault.root, 'process.lock'));
    if (!release) { if (turn === 0) say('另一个 zhiwo process 正在运行。'); return; }
    try {
      // eslint-disable-next-line no-await-in-loop
      await processTurn(vault, o, say, turn === 0);
    } finally {
      release();
    }
    if (!pendingCaptures(vault.root).length) return;
  }
}

async function processTurn(vault: Vault, o: Opts, say: Out, first: boolean): Promise<void> {
  {
    if (o.retry && first) {
      const ops = OpsStore.for(vault);
      try { say(`已把 ${ops.resetFailed()} 个失败的来源改回待处理。`); } finally { ops.close(); }
    }
    for (let pass = 0; pass < 20; pass += 1) {
      // eslint-disable-next-line no-await-in-loop
      const drained = await drainCaptureQueue(vault);
      for (const r of drained.ingested) if (r.created || r.added) say(`采集 ${r.source.client}:${r.source.id}：${r.created ? '新会话' : `+${r.added} 轮`}`);
      for (const s of drained.skipped) say(`跳过 ${basename(s.request)}：${s.reason}`);
      if (!isLlmConfigured()) {
        if (pass === 0) say('没有配置 LLM：会话已存进来源层，但不会抽取。配置后运行 zhiwo process。');
        break;
      }
      // eslint-disable-next-line no-await-in-loop
      const r = await processSources(vault, {
        embedder: embedderFromEnv(),
        includeParked: o['include-backfill'] === true,
        rerunOutdated: o.rerun === true,
        only: typeof o.source === 'string' ? o.source : undefined,
        limit: num(o.limit),
        maxTokens: num(o['max-tokens']),
        onWindow: ({ source, window, created, error }) => say(error
          ? `  ✗ ${source.client}:${source.id} 第 ${window.start + 1}～${window.end} 轮：${error}`
          : `  ✓ ${source.client}:${source.id} 第 ${window.start + 1}～${window.end} 轮：新增 ${created}`),
      });
      if (r.windows) say(`处理了 ${r.windows} 个窗口：新增 ${r.created} 条，加依据 ${r.reinforced}，扣住 ${r.held}，失败 ${r.failed}；约 ${wan(r.estimatedTokens)} 输入 token。`);
      if (r.skippedLocalOnly) say(`跳过 ${r.skippedLocalOnly} 份「仅本地模型处理」来源（当前未配置本地 LLM）。`);
      // Registered exports (USER.md, SOUL.md, …) follow the records they are made of.
      if (r.created || r.reinforced) syncExports(vault, say);
      if (r.stoppedBy === 'limit') say('达到 --limit，剩下的下次再处理。');
      if (r.stoppedBy === 'budget') say('达到 --max-tokens，剩下的下次再处理。');
      if (r.stoppedBy || !pendingCaptures(vault.root).length) break;
    }
  }
}

export async function backfillCommand(vault: Vault, o: Opts, out: Out): Promise<void> {
  const from = typeof o.from === 'string' ? o.from.split(',') : [...TRANSCRIPT_CLIENTS];
  for (const f of from) if (!isCaptureClient(f)) throw new Error(`--from 只支持 ${TRANSCRIPT_CLIENTS.join(' / ')}`);
  const days = num(o.days) ?? DEFAULT_BACKFILL_DAYS;
  const since = typeof o.since === 'string' ? Date.parse(o.since) : Date.now() - days * 86_400_000;
  if (!Number.isFinite(since)) throw new Error('--since 需要日期，例如 2026-11-01');
  const plan = await planBackfill({
    clients: from as TranscriptClient[], since, project: typeof o.project === 'string' ? o.project : undefined,
  });
  const t = plan.totals;
  out(`范围：${new Date(since).toISOString().slice(0, 10)} 之后，${from.join(' + ')}${o.project ? `，项目含 “${o.project}”` : ''}`);
  out(`找到 ${t.sessions} 个会话（另有 ${plan.empty} 个没有可保留的内容），${t.turns} 轮对话，${wan(t.chars)} 字；读取了 ${kb(t.bytesRead)} 的原始文件。`);
  out(`会隐去 ${t.redactions} 处密钥、凭据或个人信息。`);
  out(`如果全部抽取：${t.windows} 个窗口，输入约 ${wan(t.tokens.input)} token；连同模型输出约 ${wan(t.tokens.low)}～${wan(t.tokens.high)} token（推理模型偏高的那头）。`);
  const byProject = new Map<string, number>();
  for (const s of plan.sessions) byProject.set(s.space, (byProject.get(s.space) ?? 0) + 1);
  out(`\n按空间：${[...byProject].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, v]) => `${k} ${v}`).join('，')}`);
  if (o['dry-run']) { out('\n预览，没有写入。去掉 --dry-run 执行；加 --extract 存入后也抽取。'); return; }
  const r = runBackfill(vault, plan, { extract: o.extract === true, localOnly: o['local-only'] === true });
  const created = r.results.filter((x) => x.created).length;
  const appended = r.results.filter((x) => !x.created && x.added).length;
  out(`\n已存入来源层：新增 ${created} 个会话，${appended} 个补上了新的轮次，其余已经在了。`);
  if (o.extract) {
    out('开始抽取……');
    // These sessions were just marked for extraction; parked sources from earlier runs stay parked.
    await processCommand(vault, {}, out);
  } else {
    out('这些会话只存不抽取。要抽取：zhiwo process --include-backfill（或逐个 zhiwo sources extract <来源>）。');
  }
}

export function readsCommand(vault: Vault, o: Opts, out: Out): void {
  const sinceMs = typeof o.since === 'string' ? Date.parse(o.since) : undefined;
  if (sinceMs !== undefined && !Number.isFinite(sinceMs)) throw new Error('--since 需要日期，例如 2026-11-01');
  const since = sinceMs !== undefined ? new Date(sinceMs).toISOString() : undefined;
  if (!o.client && !o.id && !o.all) {
    const by = readsByClient(vault, since);
    if (!by.length) { out('还没有 AI 读过你的资料。'); return; }
    out(`${since ? `${since.slice(0, 10)} 以来` : '全部时间'}，各个 AI 读了你的什么：\n`);
    for (const b of by) out(`  ${b.client.padEnd(16)} ${String(b.reads).padStart(5)} 次读取，涉及 ${b.records} 条记录，最近一次 ${day(b.last)}`);
    out('\n看某一个：zhiwo reads --client <名字>；看某一条记录被谁读过：zhiwo reads --id <id>');
    return;
  }
  const list = readReceipts(vault, {
    client: typeof o.client === 'string' ? o.client : undefined,
    id: typeof o.id === 'string' ? o.id : undefined,
    since, limit: num(o.limit) ?? 30,
  }).filter((r) => READ_TOOLS.includes(r.tool));
  if (!list.length) { out('没有找到读取记录。'); return; }
  const now = new Date();
  for (const r of list) {
    out(`${day(r.ts)}  ${r.client} · ${r.tool}${r.query ? ` · “${r.query}”` : ''} · 给了 ${r.ids.length} 条${r.dropped?.length ? `，${r.dropped.length} 条因篇幅或场合没给` : ''}`);
    if (o.id) continue;
    for (const v of (r.versions ?? r.ids).slice(0, num(o.limit) ? 50 : 8)) {
      const [id, rev] = v.split('@');
      const hit = id && !id.includes('#') ? vault.get(id) : null;
      out(hit ? `    ${renderItem(hit.item, { max: 100, now }).slice(2)}${rev && hit.item.rev && String(hit.item.rev) !== rev ? `（当时是第 ${rev} 版，现在第 ${hit.item.rev} 版）` : ''}` : `    ${v}`);
    }
  }
}

export async function importChatsCommand(vault: Vault, path: string, o: Opts, out: Out): Promise<void> {
  const since = typeof o.since === 'string' ? Date.parse(o.since) : undefined;
  if (since !== undefined && !Number.isFinite(since)) throw new Error('--since 需要日期，例如 2026-01-01');
  // Formats nobody documents (Meta Muse, Meta AI, …): read every JSON file by shape.
  const generic = o.format === 'generic' || o.from === 'muse' || o.from === 'meta-ai';
  const explicitFrom = typeof o.from === 'string' && !['muse', 'meta-ai', 'generic'].includes(o.from) ? o.from : undefined;
  const client = typeof o.client === 'string' ? o.client : o.from === 'meta-ai' ? 'meta-ai' : o.from === 'muse' ? 'muse' : 'imported';
  const docs = await readAgentDocs(path);
  let plan;
  const me = typeof o.me === 'string' ? o.me : undefined;
  try { plan = await planChatImport(path, { since, generic, me, from: explicitFrom }); } catch (err) { if (!docs.length) throw err; plan = null; }
  if (docs.length) {
    // Only an agent export explicitly named as one: a Memory.md elsewhere (a Drive folder, a coding
    // workspace) is somebody's notes, not what an agent remembered about the user.
    const agentExport = o.from === 'muse';
    out(`找到 agent 文件：${docs.map((d) => basename(d.file)).join('、')}${agentExport ? '' : '（没有导入：如果这是 Meta Muse 的导出，加 --from muse）'}`);
    if (agentExport && !o['dry-run']) await importAgentDocs(vault, docs, client, out, o['local-only'] === true);
  }
  if (!plan || (!plan.conversations && !plan.empty && !plan.skipped)) {
    if (!docs.length) out(`没有找到对话。支持 ChatGPT、Claude、Gemini (Takeout)、DeepSeek、Grok、Markdown 对话、Twitter/X (tweets.js) 与微信导出（zip、文件夹或 JSON/CSV/TXT）。${generic ? '' : '\n其他未公开格式（Meta Muse、Meta AI 等）加 --from muse / --format generic，按结构识别。'}`);
    return;
  }
  if (generic) out('按结构识别（这类导出没有公开的格式说明，结果请先用 --dry-run 核对）。');
  if (plan.unknownSpeaker) out(`有 ${plan.unknownSpeaker} 条消息分不清是谁说的，没有导入。如果导出里用的是你的名字，加 --me <你在导出里的名字>。`);
  const names: Record<string, string> = {
    chatgpt: 'ChatGPT', claude: 'Claude', gemini: 'Gemini', deepseek: 'DeepSeek', grok: 'Grok',
    'markdown-chat': 'Markdown 对话', twitter: 'Twitter/X', wechat: '微信', generic: '其他格式',
  };
  out(`${plan.formats.map((f) => names[f] ?? f).join(' + ') || '导出'}：${plan.conversations} 段对话，${plan.turns} 轮，${wan(plan.chars)} 字` +
    `${plan.range.from ? `（${plan.range.from.slice(0, 10)} ～ ${plan.range.to!.slice(0, 10)}）` : ''}`);
  if (plan.empty) out(`另有 ${plan.empty} 段没有可保留的文字（例如只有图片）。`);
  if (plan.skipped) out(`${plan.skipped} 段在 --since 之前，跳过。`);
  out(`会隐去 ${plan.redactions} 处密钥、凭据或个人信息。`);
  out(`如果全部抽取：${plan.windows} 个窗口，输入约 ${wan(plan.tokens.input)} token；连同模型输出约 ${wan(plan.tokens.low)}～${wan(plan.tokens.high)} token。`);
  if (o['dry-run']) { out('\n预览，没有写入。去掉 --dry-run 执行；加 --extract 存入后也抽取。'); return; }
  const localOnlyOpt = o['local-only'] !== undefined ? o['local-only'] === true : undefined;
  const r = await runChatImport(vault, path, {
    since, extract: o.extract === true, localOnly: localOnlyOpt, generic, client, me, from: explicitFrom,
  });
  const created = r.results.filter((x) => x.created).length;
  const appended = r.results.filter((x) => !x.created && (x.added || x.grew)).length;
  const isWeChatDefaultLocal = localOnlyOpt === undefined && plan.formats.includes('wechat');
  out(`\n已存入来源层：新增 ${created} 段，${appended} 段有新内容，其余已经在了。${o['local-only'] || isWeChatDefaultLocal ? '（已标为仅本地模型处理。）' : ''}`);
  // The imported conversations were just marked for extraction; parked sources from earlier runs stay parked.
  if (o.extract) { out('开始抽取……'); await processCommand(vault, {}, out); }
  else out('这些对话只存不抽取。下一步：zhiwo internalize --dry-run 看看会挑哪些对话、要花多少 token。');
}

/**
 * An agent's own files from its export: Memory.md is what the agent remembered
 * about the user; Soul.md / Identity.md stay parked in sources.
 */
async function importAgentDocs(
  vault: Vault,
  docs: Awaited<ReturnType<typeof readAgentDocs>>,
  client: string,
  out: Out,
  localOnly = false,
): Promise<void> {
  const res = await importAgentDocsInVault(vault, docs, { client, localOnly });
  if (docs.some((d) => d.name === 'memory')) {
    out(`  Memory.md：导入 ${res.imported} 条记录，跳过重复 ${res.duplicates}${res.held ? `，扣住 ${res.held}` : ''}`);
  }
  for (const ref of res.parkedDocs) {
    const label = ref.endsWith(':identity') ? 'Identity.md' : 'Soul.md';
    out(`  ${label}：存进来源层 ${ref}（只存不抽取；要用：zhiwo sources extract ${ref}）`);
  }
}

const DOC_SOURCES: DocSourceKind[] = ['auto', 'feishu', 'notion', 'obsidian', 'minutes'];
const DOC_CLIENT_NAMES: Record<string, string> = { feishu: '飞书', notion: 'Notion', obsidian: 'Obsidian' };

export async function importDocsCommand(vault: Vault, path: string, o: Opts, out: Out): Promise<void> {
  const from = (typeof o.from === 'string' ? o.from : 'auto') as DocSourceKind;
  if (!DOC_SOURCES.includes(from)) throw new Error(`--from 可选：${DOC_SOURCES.join(', ')}`);
  const space = typeof o.space === 'string' ? o.space : undefined;
  if (space && !isValidSpace(space)) throw new Error(`无效空间名称：${space}`);
  const authoredBy = o.team ? 'team' : 'me';
  const me = typeof o.me === 'string' ? o.me : undefined;
  const localOnly = o['local-only'] !== undefined ? o['local-only'] === true : undefined;

  const plan = await planDocImport(path, { from, space, authoredBy, me, localOnly });
  if (!plan.docs.length) {
    out(`没有找到可导入的文档。支持 .md、.docx、飞书妙记 (.txt/.srt)、Notion 导出 zip（含嵌套 zip）与 Obsidian 笔记目录。${plan.skipped ? `（跳过 ${plan.skipped} 个空文档或 Zhiwo 记录文件）` : ''}`);
    return;
  }
  const clients = [...new Set(plan.docs.map((d) => DOC_CLIENT_NAMES[d.client] ?? d.client))].join(' + ');
  out(`${clients}：${plan.docs.length} 篇文档，${wan(plan.chars)} 字${plan.skipped ? `（跳过 ${plan.skipped} 个）` : ''}`);
  out(`会隐去 ${plan.redactions} 处密钥、凭据或个人信息；身份标记：${authoredBy === 'team' ? '他人/团队参考 (reported)' : '本人所写/发言 (verbatim)'}。`);
  out(`如果全部抽取：${plan.windows} 个窗口，输入约 ${wan(plan.tokens.input)} token；连同模型输出约 ${wan(plan.tokens.low)}～${wan(plan.tokens.high)} token。`);
  if (o['dry-run']) {
    for (const d of plan.docs.slice(0, 12)) {
      out(`  - [${DOC_CLIENT_NAMES[d.client] ?? d.client}] ${d.title} → ${d.space}${d.localOnly ? ' (仅本地)' : ''}`);
    }
    if (plan.docs.length > 12) out(`  … 共 ${plan.docs.length} 篇`);
    out('\n预览，没有写入。去掉 --dry-run 执行；加 --extract 存入后也抽取。');
    return;
  }
  const r = await runDocImport(vault, path, { from, space, authoredBy, me, localOnly, extract: o.extract === true });
  out(`\n已存入来源层：新增 ${r.imported} 篇，更新 ${r.updated} 篇，未变 ${r.unchanged} 篇。`);
  if (o.extract) { out('开始抽取……'); await processCommand(vault, {}, out); }
  else out('这些文档只存不抽取。下一步：zhiwo internalize --dry-run 或 zhiwo sources list。');
}

export async function feishuCommand(vault: Vault, rest: string[], o: Opts, out: Out): Promise<void> {
  const sub = rest[0] ?? 'status';
  if (!['status', 'config', 'sync'].includes(sub)) {
    throw new Error('用法：zhiwo feishu [status|config|sync]');
  }
  const envFile = statePath(vault.root, '.env');
  loadEnvFile(envFile);

  const envUpdates: Record<string, string | undefined> = {};
  if (typeof o['app-id'] === 'string') envUpdates.ZHIWO_FEISHU_APP_ID = o['app-id'].trim();
  if (typeof o['app-secret'] === 'string') envUpdates.ZHIWO_FEISHU_APP_SECRET = o['app-secret'].trim();
  if (typeof o['user-token'] === 'string') envUpdates.ZHIWO_FEISHU_USER_TOKEN = o['user-token'].trim();
  if (typeof o.url === 'string') envUpdates.ZHIWO_FEISHU_BASE_URL = o.url.trim();
  if (Object.keys(envUpdates).length) updateEnvFile(vault.root, envUpdates);

  const cfgPatch: Parameters<typeof saveFeishuConfig>[1] = {};
  if (typeof o.url === 'string') cfgPatch.baseUrl = o.url.trim();
  if (typeof o['app-id'] === 'string') cfgPatch.appId = o['app-id'].trim();
  if (Array.isArray(o.wiki) && o.wiki.length) cfgPatch.wikiSpaces = o.wiki;
  if (Array.isArray(o.folder) && o.folder.length) cfgPatch.folderTokens = o.folder;
  if (Array.isArray(o.doc) && o.doc.length) cfgPatch.docUrls = o.doc;
  if (typeof o.space === 'string') {
    if (!isValidSpace(o.space)) throw new Error(`无效空间名称：${o.space}`);
    cfgPatch.space = o.space;
  }
  if (o.team) cfgPatch.authoredBy = 'team';
  if (typeof o.me === 'string') cfgPatch.me = o.me;
  if (o['local-only'] !== undefined) cfgPatch.localOnly = o['local-only'] === true;
  if (o.extract !== undefined) cfgPatch.extract = o.extract === true;
  if (Object.keys(cfgPatch).length) saveFeishuConfig(vault.root, cfgPatch);

  if (sub === 'status' || sub === 'config') {
    const cfg = readFeishuConfig(vault.root);
    const fileEnv = parseEnvEntries(envFile);
    const hasSecret = Boolean(process.env.ZHIWO_FEISHU_APP_SECRET || fileEnv.get('ZHIWO_FEISHU_APP_SECRET'));
    const hasUserToken = Boolean(process.env.ZHIWO_FEISHU_USER_TOKEN || fileEnv.get('ZHIWO_FEISHU_USER_TOKEN'));
    const appId = process.env.ZHIWO_FEISHU_APP_ID || fileEnv.get('ZHIWO_FEISHU_APP_ID') || cfg.appId || '';
    out(sub === 'config' ? '已保存飞书同步配置：' : '飞书开放平台同步状态：');
    out(`  接口地址：${cfg.baseUrl}`);
    out(`  凭据：${hasUserToken ? '已配置 User Token' : appId && hasSecret ? `App ID ${appId}（已配 Secret）` : '未配置凭据（需 --app-id + --app-secret 或 --user-token）'}`);
    out(`  目标：知识库 ${cfg.wikiSpaces.length} 个 · 文件夹 ${cfg.folderTokens.length} 个 · 单文档/妙记 ${cfg.docUrls.length} 个`);
    out(`  空间与隐私：${cfg.space} · ${cfg.authoredBy === 'team' ? '团队参考' : '本人主导'} · ${cfg.localOnly ? '仅本地模型' : '允许云端'} · ${cfg.extract ? '自动抽取' : '只存不抽取'}`);
    out(`  增量游标：已记录 ${Object.keys(cfg.cursors).length} 篇文档版本时间戳`);
    return;
  }

  const res = await syncFeishu(vault, { dryRun: o['dry-run'] === true, force: o.force === true });
  out(`飞书发现 ${res.targetsTotal} 个条目：新增 ${res.fetched}，更新 ${res.updated}，跳过未改 ${res.skippedUnchanged}${o['dry-run'] ? '（预览，未写入）' : ''}`);
  for (const item of res.items.slice(0, 15)) {
    out(`  - [${item.status}] ${item.kind}:${item.token}  ${item.title}`);
  }
  if (res.items.length > 15) out(`  … 共 ${res.items.length} 条`);
}

const TIER_NAME = { self: '关于你', work: '工作', task: '任务' } as const;
const FACET_NAME: Record<string, string> = { voice: '语言风格', behavior: '行为习惯', knowledge: '知识', thinking: '思维', preference: '偏好' };

/** `zhiwo internalize`: choose, read and consolidate an imported history (docs/internalize.md). */
export async function internalizeCommand(vault: Vault, o: Opts, out: Out): Promise<void> {
  const budget = num(o.budget);
  const minScore = num(o['min-score']);
  const clients = typeof o.from === 'string' ? o.from.split(',').map((c) => c.trim()).filter(Boolean) : undefined;
  const consolidateOnly = o['consolidate-only'] === true;
  if (!consolidateOnly) {
    const plan = planInternalize(vault, { budgetTokens: budget, minScore, clients });
    const total = plan.selected.length + plan.later.length + plan.skipped.length;
    if (!total) {
      out('没有待消化的导入对话。先用 zhiwo import-chats 导入 ChatGPT / Claude / Gemini 的导出包。');
      if (!o['dry-run']) out('（下面只重新归纳已有记录里的特征。）');
    } else {
      out(`待消化的导入对话 ${total} 段：`);
      out(`  选中 ${plan.selected.length} 段（关于你 ${plan.byTier.self}，工作 ${plan.byTier.work}，任务 ${plan.byTier.task}），输入约 ${wan(plan.tokens)} token`);
      if (plan.later.length) out(`  超出预算、留到下次 ${plan.later.length} 段（约 ${wan(plan.later.reduce((n, t) => n + t.tokens, 0))} token）`);
      if (plan.skipped.length) out(`  分数太低、不读 ${plan.skipped.length} 段（原文仍保留；--min-score 0 可以全读）`);
      if (plan.skippedLocalOnly) out(`  标为仅本地模型处理、已跳过云端抽取 ${plan.skippedLocalOnly} 段`);
      const top = plan.selected.slice(0, o['dry-run'] ? 15 : 5);
      if (top.length) {
        out('  分数最高的：');
        for (const t of top) out(`    ${t.score.toFixed(1).padStart(5)}  ${TIER_NAME[t.tier]}  ${t.occurredAt.slice(0, 10)}  ${t.title ?? t.source}`);
      }
    }
    if (o['dry-run']) { out('\n预览，没有读取任何对话。去掉 --dry-run 执行；--budget <token 数> 限制花费。'); return; }
  }
  if (!isLlmConfigured()) { out('没有配置 LLM，无法消化。见 zhiwo status。'); return; }
  const release = tryLock(statePath(vault.root, 'process.lock'));
  if (!release) { out('另一个整理进程正在运行，稍后再试。'); return; }
  try {
    let windows = 0;
    const r = await internalize(vault, {
      budgetTokens: budget, minScore, clients, consolidateOnly, force: o.force === true, embedder: embedderFromEnv(),
      onWindow: ({ error }) => {
        windows += 1;
        if (error) out(`  一个窗口失败：${error.slice(0, 120)}`);
        else if (windows % 10 === 0) out(`  已读 ${windows} 个窗口……`);
      },
    });
    if (r.extraction) {
      const e = r.extraction;
      out(`\n读完 ${e.windows} 个窗口（约 ${wan(e.estimatedTokens)} token）：新记录 ${e.created}，给已有记录加依据 ${e.reinforced}${e.held ? `，扣住 ${e.held}` : ''}${e.failed ? `，失败 ${e.failed}` : ''}`);
      if (e.stoppedBy === 'budget') out('到了预算上限，剩下的下次继续（再运行 zhiwo internalize）。');
    }
    const made = r.traits.filter((t) => !t.skipped);
    if (made.length) {
      out('归纳出的特征：');
      for (const t of made) {
        out(`  ${FACET_NAME[t.facet] ?? t.facet}：新 ${t.created}（成立 ${t.established}，待确认 ${t.created - t.established}），加强 ${t.reinforced}${t.flagged ? `，可能已不成立 ${t.flagged}` : ''}`);
      }
    } else if (r.traits.length) out('特征：记录没有变化，没有重新归纳（--force 强制）。');
    const entityMade = (r.entityTraits ?? []).filter((e) => !e.skipped);
    if (entityMade.length) {
      out('归纳出的实体特征：');
      for (const e of entityMade) {
        out(`  ${e.entity}（${e.kind}）：新 ${e.created}（成立 ${e.established}），加强 ${e.reinforced}${e.flagged ? `，可能已不成立 ${e.flagged}` : ''}`);
      }
    }
    const inbox = vault.inbox();
    const waiting = inbox.hypotheses.length + inbox.conflicts.length + inbox.review.length + inbox.held.length;
    if (waiting) out(`\nzhiwo inbox 里有 ${waiting} 条等你看：假设 ${inbox.hypotheses.length}，冲突 ${inbox.conflicts.length}，待复核 ${inbox.review.length}，待放行 ${inbox.held.length}。`);
    syncExports(vault, out);
  } finally { release(); }
  // Hooks that fired while this held the worker lock left their sessions queued: take them now.
  if (pendingCaptures(vault.root).length) await processCommand(vault, { quiet: true }, out);
}

/**
 * `zhiwo watch [目录…]`: import new data exports as they appear (default
 * ~/Downloads). `--once` scans one time (for cron / a scheduled task).
 * `--internalize` digests what was imported, within `--budget`.
 */
export async function watchCommand(home: string, dirs: string[], o: Opts, out: Out, open: () => Vault): Promise<void> {
  const interval = (num(o.interval) ?? 60) * 1000;
  if (o.internalize && num(o.budget) === undefined) throw new Error('--internalize 要配 --budget <token 数>：自动运行时必须有花费上限');
  const scan = async (): Promise<number> => {
    const vault = open();
    try {
      const state = WatchState.for(vault.root);
      let imported = 0;
      for (const dir of dirs) {
        for (const e of findExports(dir, { seen: (path, stamp) => !state.isNew({ path, stamp }) })) {
          if (!e.kinds.length) { state.mark(e); continue; } // not an export: never open it again
          out(`发现导出包：${e.path}`);
          try {
            // eslint-disable-next-line no-await-in-loop
            const r = await runChatImport(vault, e.path, { localOnly: o['local-only'] === true });
            const created = r.results.filter((x) => x.created).length;
            const grown = r.results.filter((x) => !x.created && (x.added || x.grew)).length;
            out(`  存入 ${r.results.length} 段对话（新增 ${created}，有新内容 ${grown}）`);
            imported += created + grown;
          } catch (err) {
            out(`  导入失败：${(err as Error).message.slice(0, 200)}`);
          }
          state.mark(e); // a broken file is not retried until it changes
        }
      }
      if (imported && o.internalize) await internalizeCommand(vault, { budget: o.budget }, out);
      else if (imported) out('  下一步：zhiwo internalize --dry-run');
      return imported;
    } finally { vault.close(); }
  };
  if (o.once) { await scan(); return; }
  out(`监视 ${dirs.join('、')}，每 ${interval / 1000} 秒看一次新的 ChatGPT / Claude / Gemini 导出包。Ctrl+C 停止。`);
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    await scan();
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => { setTimeout(r, interval); });
  }
}
