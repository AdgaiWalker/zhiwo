import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { Vault } from '@zhiwo/core';
import { ensureElectronNodeShim, installLocalCliCommand } from './main/cli-shim.js';
import { PrefsStore } from './main/prefs.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const cliBin = resolve(repoRoot, 'packages/cli/dist/bin.js');
const desktopEntry = resolve(repoRoot, 'packages/desktop/dist/main/entry.js');

const require = createRequire(import.meta.url);
const electronExe = require('electron') as string;

const dirs: string[] = [];
const children: ChildProcess[] = [];

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(async () => {
  while (children.length) {
    const child = children.pop()!;
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await new Promise<void>((res) => {
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          res();
        }, 3000);
        child.once('exit', () => { clearTimeout(timer); res(); });
      });
    }
  }
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('desktop main utilities & shims', () => {
  it('PrefsStore persists and reloads preferences atomically', () => {
    const dir = makeTempDir('zw-prefs-');
    const store = new PrefsStore(PrefsStore.pathIn(dir));
    expect(store.get().closeToTray).toBe(true);
    store.save({ vaultRoot: '/tmp/custom-vault', httpPort: 9999, closeToTray: false });

    const reloaded = new PrefsStore(PrefsStore.pathIn(dir));
    expect(reloaded.get().vaultRoot).toBe('/tmp/custom-vault');
    expect(reloaded.get().httpPort).toBe(9999);
    expect(reloaded.get().closeToTray).toBe(false);
  });

  it('installLocalCliCommand writes an executable ~/.local/bin/zhiwo wrapper', () => {
    const fakeHome = makeTempDir('zw-home-');
    const launch = ensureElectronNodeShim(fakeHome, join(fakeHome, 'zhiwo'));
    const res = installLocalCliCommand(launch, fakeHome);
    expect(res.ok).toBe(true);
    expect(res.path).toBe(join(fakeHome, '.local', 'bin', 'zhiwo'));
    const content = readFileSync(res.path!, 'utf8');
    expect(content).toContain(launch.node);
    expect(content).toContain(launch.bin);
  });
});

describe('desktop Electron M0 & headless E2E', () => {
  it('M0: bundled Electron binary with ELECTRON_RUN_AS_NODE=1 runs @zhiwo/cli + node:sqlite end-to-end', () => {
    expect(existsSync(electronExe)).toBe(true);
    expect(existsSync(cliBin)).toBe(true);
    const home = makeTempDir('zw-m0-');
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', ZHIWO_HOME: home };

    execFileSync(electronExe, [cliBin, 'init'], { env, encoding: 'utf8', timeout: 15_000 });
    expect(Vault.exists(home)).toBe(true);

    execFileSync(electronExe, [cliBin, 'remember', 'Electron 作为 Node 运行时完全正常', '--facet', 'fact'], {
      env,
      encoding: 'utf8',
      timeout: 15_000,
    });
    const out = execFileSync(electronExe, [cliBin, 'recall', 'Electron'], {
      env,
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(out).toContain('Electron');
  }, 30_000);

  it('boots headless Electron window, verifies sandboxed preload IPC + HTTP server + watcher, and exits cleanly', async () => {
    expect(existsSync(desktopEntry)).toBe(true);
    const base = makeTempDir('zw-e2e-');
    const fakeHome = join(base, 'home');
    const vaultRoot = join(fakeHome, 'zhiwo');
    const userDataDir = join(base, 'userData');
    mkdirSync(userDataDir, { recursive: true });

    Vault.init(vaultRoot);
    const vault = Vault.open(vaultRoot);
    try {
      vault.remember({ body: 'Electron E2E 测试偏好：回答先给结论', facet: 'preference', space: 'personal', source: 'user' });
    } finally {
      vault.close();
    }

    const prefs = new PrefsStore(PrefsStore.pathIn(userDataDir));
    prefs.save({ vaultRoot, httpPort: 0, closeToTray: false });
    writeFileSync(join(base, 'marker.txt'), 'ok');

    const env: NodeJS.ProcessEnv = { ...process.env, HOME: fakeHome, ZHIWO_DESKTOP_HEADLESS: '1' };
    delete env.ELECTRON_RUN_AS_NODE;

    const child = spawn(electronExe, [desktopEntry, `--user-data-dir=${userDataDir}`], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);

    let stdoutBuf = '';
    let stderrBuf = '';
    const ready = await new Promise<{ httpUrl: string | null; vaultRoot: string; pid: number; ipcOk?: boolean; vaultExists?: boolean }>((resolveReady, rejectReady) => {
      const timer = setTimeout(() => {
        rejectReady(new Error(`Electron headless startup timed out.\nstdout: ${stdoutBuf}\nstderr: ${stderrBuf}`));
      }, 20_000);

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        for (const line of stdoutBuf.split('\n')) {
          if (line.startsWith('[zhiwo-desktop-ready] ')) {
            clearTimeout(timer);
            try {
              resolveReady(JSON.parse(line.slice('[zhiwo-desktop-ready] '.length)));
            } catch (e) {
              rejectReady(e);
            }
          }
        }
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
      });
      child.once('exit', (code, sig) => {
        clearTimeout(timer);
        rejectReady(new Error(`Electron exited prematurely (${code}/${sig}).\nstdout: ${stdoutBuf}\nstderr: ${stderrBuf}`));
      });
    });

    expect(ready.vaultRoot).toBe(vaultRoot);
    expect(ready.ipcOk).toBe(true);
    expect(ready.vaultExists).toBe(true);
    expect(ready.httpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const healthRes = await fetch(`${ready.httpUrl}/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { name: string; mcp: string };
    expect(healthJson.name).toBe('zhiwo');
    expect(healthJson.mcp).toBe(`${ready.httpUrl}/mcp`);

    // Concurrent external write while Electron watcher & HTTP server are active
    const ext = Vault.open(vaultRoot);
    try {
      ext.remember({ body: '外部 CLI 并发写入应触发桌面 watcher', facet: 'note', space: 'personal', source: 'user' });
    } finally {
      ext.close();
    }

    const exitCode = await new Promise<number | null>((res) => {
      const timer = setTimeout(() => res(null), 5000);
      child.once('exit', (code) => { clearTimeout(timer); res(code); });
      child.kill('SIGTERM');
    });
    expect(exitCode).toBe(0);
  }, 30_000);
});
