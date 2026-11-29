import { realpathSync } from 'node:fs';
import { Vault, isLlmConfigured } from '@zhiwo/core';
import { spawnWorker } from '../ops.js';
import { exportCommand, serveCommand, tokenCommand } from '../remote.js';
import { fail, openVault, selfLaunch, print, type Command, type Ctx } from '../command.js';

async function mcpCmd({ o, home }: Ctx): Promise<void> {
  const { serveStdio } = await import('@zhiwo/server');
  const vault = openVault(home);
  await serveStdio({ vault, client: o.client ?? 'mcp', cwd: process.cwd() });
}

async function serveCmd({ o, home }: Ctx): Promise<void> {
  if (!Vault.exists(home)) fail(`没有找到资料库 ${home}，先运行 zhiwo init`);
  // The worker is started from the real file, as before: only generated configs and hooks use the stable launcher path.
  const bin = realpathSync(selfLaunch().bin);
  await serveCommand(home, o, print, () => spawnWorker(home, { node: process.execPath, bin }));
}

async function proxyCmd({ o, home }: Ctx): Promise<void> {
  if (!Vault.exists(home)) fail(`没有找到资料库 ${home}，先运行 zhiwo init`);
  if (typeof o.upstream !== 'string' || !/^https?:\/\//.test(o.upstream)) fail('需要 --upstream <真实接口地址>，例如 https://api.openai.com/v1 或 https://api.anthropic.com/v1');
  const { startProxy } = await import('@zhiwo/server');
  // The worker is started from the real file, as before: only generated configs and hooks use the stable launcher path.
  const bin = realpathSync(selfLaunch().bin);
  const name = (o.client ?? 'proxy').toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
  let pending: NodeJS.Timeout | null = null;
  const p = await startProxy({
    root: home, upstream: o.upstream as string, client: name, inject: o.inject === true,
    port: o.port ? Number.parseInt(String(o.port), 10) : 8788, host: typeof o.host === 'string' ? o.host : '127.0.0.1',
    onIngest: () => { if (isLlmConfigured() && !pending) pending = setTimeout(() => { pending = null; spawnWorker(home, { node: process.execPath, bin }); }, 5000); },
  });
  console.log(`日志代理：${p.url}  →  ${o.upstream}`);
  console.log(`把客户端的接口地址（base URL）改成 ${p.url}，API key 照旧填真实的（只转发，不保存）。`);
  console.log(`对话记在客户端 ${name} 名下${o.inject ? '，并在每次请求前加上你的上下文' : ''}；默认不受信任，抽出的记录要你在 zhiwo inbox 里确认（zhiwo trust ${name} trusted 可以改）。`);
  console.log('只给你自己用的客户端接这个代理：别人的话会被当成你说的。Ctrl+C 停止。');
  await new Promise<void>((resolve) => { const stop = () => { void p.close().then(resolve); }; process.once('SIGINT', stop); process.once('SIGTERM', stop); });
}

async function tokenCmd({ rest, home }: Ctx): Promise<void> {
  if (!Vault.exists(home)) fail(`没有找到资料库 ${home}，先运行 zhiwo init`);
  await tokenCommand(home, rest, print);
}

function exportCmd({ o, rest, home }: Ctx): void {
  exportCommand(openVault(home), rest, o, print);
}

export const commands: Record<string, Command> = {
  mcp: mcpCmd,
  serve: serveCmd,
  proxy: proxyCmd,
  token: tokenCmd,
  export: exportCmd,
};
