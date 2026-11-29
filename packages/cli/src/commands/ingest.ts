import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { Vault, isLlmConfigured, compileSessionOrPack, pendingCaptures, hasPendingWork } from '@zhiwo/core';
import { backfillCommand, captureCommand, feishuCommand, hookCapture, importChatsCommand, importDocsCommand, internalizeCommand, watchCommand, processCommand, sourcesCommand, spawnWorker } from '../ops.js';
import { fail, openVault, readStdin, selfLaunch, print, type Command, type Ctx } from '../command.js';

async function importchatsCmd({ o, rest, home }: Ctx): Promise<void> {
  const src = rest[0];
  if (!src) fail('zhiwo import-chats <导出的 zip | 文件夹 | conversations.json> [--since 日期] [--dry-run] [--extract]');
  const vault = openVault(home);
  vault.via = 'import';
  await importChatsCommand(vault, resolve(src), o, print);
}

async function importdocsCmd({ o, rest, home }: Ctx): Promise<void> {
  const src = rest[0];
  if (!src) fail('zhiwo import-docs <文件|文件夹|zip> [--from auto|feishu|notion|obsidian|minutes] [--space s] [--team] [--me 你的名字] [--local-only] [--extract] [--dry-run]');
  const vault = openVault(home);
  vault.via = 'import';
  await importDocsCommand(vault, resolve(src), o, print);
}

async function feishuCmd({ o, rest, home }: Ctx): Promise<void> {
  const vault = openVault(home);
  vault.via = 'import';
  await feishuCommand(vault, rest, o, print);
}

async function watchCmd({ o, rest, home }: Ctx): Promise<void> {
  if (!Vault.exists(home)) fail(`没有找到资料库 ${home}，先运行 zhiwo init`);
  const dirs = rest.length ? rest.map((d) => resolve(d)) : [join(homedir(), 'Downloads')];
  await watchCommand(home, dirs, o, print, () => openVault(home));
}

async function internalizeCmd({ o, home }: Ctx): Promise<void> {
  await internalizeCommand(openVault(home), o, print);
}

function sourcesCmd({ o, rest, home }: Ctx): void {
  const out = print;
  sourcesCommand(openVault(home), rest, o, out);
}

function captureCmd({ o, rest, home }: Ctx): void {
  captureCommand(openVault(home), rest, o, print);
}

async function processCmd({ o, home }: Ctx): Promise<void> {
  const vault = openVault(home);
  vault.via = 'process';
  await processCommand(vault, o, print);
}

async function backfillCmd({ o, home }: Ctx): Promise<void> {
  const vault = openVault(home);
  vault.via = 'backfill';
  await backfillCommand(vault, o, print);
}

function hookCmd({ rest, home, client }: Ctx): void {
  if (rest[0] === 'capture') {
    // Never fail or slow the host tool: any error is swallowed.
    try {
      if (Vault.exists(home)) {
        hookCapture(home, client, readStdin(), selfLaunch());
      }
    } catch (err) {
      if (process.env.ZHIWO_DEBUG) console.error(err);
    }
    if (client === 'antigravity') process.stdout.write('{"decision":"allow"}');
    else if (client === 'gemini-cli') process.stdout.write('{}');
    return;
  }
  if (rest[0] !== 'session-start') fail('未知的 hook：session-start 或 capture');
  // A hook must never break the host tool: on any error, print nothing (or {} for Antigravity) and exit 0.
  try {
    if (process.env.ZHIWO_OFF) {
      if (client === 'antigravity') process.stdout.write('{}');
      return;
    }
    const payload = (() => { try { return JSON.parse(readStdin() || '{}'); } catch { return {}; } })();
    const cwd = payload.cwd ?? payload.workspacePaths?.[0] ?? payload.workspace_roots?.[0] ?? process.cwd();
    const vault = openVault(home);
    const s = compileSessionOrPack(vault, vault.policy(client), { cwd, tool: 'session-start' });
    // Work left over from earlier sessions (pending captures or closed windows): give the worker a chance now.
    if (pendingCaptures(vault.root).length > 0 || (isLlmConfigured() && hasPendingWork(vault))) {
      spawnWorker(home, selfLaunch());
    }
    const out = client === 'cursor'
      ? { additional_context: s.text }
      : client === 'antigravity'
        ? { injectSteps: s.text ? [{ systemMessage: { systemMessage: s.text } }] : [] }
        : { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: s.text } };
    process.stdout.write(JSON.stringify(out));
  } catch (err) {
    if (process.env.ZHIWO_DEBUG) console.error(err);
    if (client === 'antigravity') process.stdout.write('{}');
  }
}

export const commands: Record<string, Command> = {
  'import-chats': importchatsCmd,
  'import-docs': importdocsCmd,
  feishu: feishuCmd,
  watch: watchCmd,
  internalize: internalizeCmd,
  sources: sourcesCmd,
  capture: captureCmd,
  process: processCmd,
  backfill: backfillCmd,
  hook: hookCmd,
};
