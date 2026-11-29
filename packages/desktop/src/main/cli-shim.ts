import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Launch } from '@zhiwo/core';

const here = dirname(fileURLToPath(import.meta.url));

function preferUnpacked(p: string): string {
  const unpacked = p.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
  return unpacked !== p && existsSync(unpacked) ? unpacked : p;
}

/** Locate the compiled `@zhiwo/cli` bin.js both in monorepo dev and inside packaged Electron resources. */
function resolveCliBinPath(): string {
  const resPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const candidates = [
    ...(resPath ? [join(resPath, 'cli/dist/bin.js'), join(resPath, 'app.asar.unpacked/node_modules/zhiwo/dist/bin.js')] : []),
    resolve(here, '../../../cli/dist/bin.js'),
    resolve(here, '../../../../cli/dist/bin.js'),
  ];
  for (const c of candidates) {
    const u = preferUnpacked(c);
    if (existsSync(u)) return u;
  }
  return preferUnpacked(candidates[0]!);
}

/** Locate compiled `@zhiwo/dsh-plugin` entry for `connect('dsh')`. */
export function resolveBundledDshPlugin(): string {
  const resPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const candidates = [
    ...(resPath ? [join(resPath, 'dsh-plugin/dist/index.js')] : []),
    resolve(here, '../../../dsh-plugin/dist/index.js'),
    resolve(here, '../../../../dsh-plugin/dist/index.js'),
  ];
  for (const c of candidates) {
    const u = preferUnpacked(c);
    if (existsSync(u)) return u;
  }
  return '';
}

const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Create a tiny POSIX wrapper executable that sets `ELECTRON_RUN_AS_NODE=1` when
 * running Electron as the Node runtime for external MCP/hook subprocesses.
 */
export function ensureElectronNodeShim(userDataDir: string, vaultRoot: string): Launch {
  const bin = resolveCliBinPath();
  if (!process.versions.electron) {
    return { node: process.execPath, bin, home: vaultRoot };
  }
  const shimDir = join(userDataDir, 'bin');
  mkdirSync(shimDir, { recursive: true });
  const shim = join(shimDir, process.platform === 'win32' ? 'zhiwo-node.cmd' : 'zhiwo-node');
  const content = process.platform === 'win32'
    ? `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${process.execPath}" %*\r\n`
    : `#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec ${shQuote(process.execPath)} "$@"\n`;
  if (!existsSync(shim) || readFileSync(shim, 'utf8') !== content) {
    writeFileSync(shim, content, 'utf8');
    if (process.platform !== 'win32') chmodSync(shim, 0o755);
  }
  return { node: shim, bin, home: vaultRoot };
}

/** Install a user-writable CLI shim at `~/.local/bin/zhiwo` without needing admin permissions. */
export function installLocalCliCommand(launch: Launch, home = homedir()): { ok: boolean; path?: string; error?: string } {
  try {
    const localBin = join(home, '.local', 'bin');
    mkdirSync(localBin, { recursive: true });
    const target = join(localBin, 'zhiwo');
    const body = `#!/bin/sh\nexec ${shQuote(launch.node)} ${shQuote(launch.bin)} "$@"\n`;
    writeFileSync(target, body, 'utf8');
    chmodSync(target, 0o755);
    return { ok: true, path: target };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}
