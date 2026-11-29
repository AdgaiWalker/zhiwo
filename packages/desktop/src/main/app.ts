import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Vault, WatchState, embedderFromEnv, findExports, isLlmConfigured, pendingCaptures,
} from '@zhiwo/core';
import {
  startHttpServer, startProxy, type HttpHandle, type ProxyHandle,
} from '@zhiwo/server';
import {
  createAppApi, dispatchAppAction, type AppAction, type AppApi, type AppRuntimeHooks,
  type ProxyState, type TunnelState,
} from '@zhiwo/app-api';
import { ensureElectronNodeShim, installLocalCliCommand, resolveBundledDshPlugin } from './cli-shim.js';
import { JobScheduler } from './jobs.js';
import { PrefsStore } from './prefs.js';
import { TunnelManager } from './tunnel.js';
import { ExportDirWatcher, VaultWatcher } from './watcher.js';

const here = dirname(fileURLToPath(import.meta.url));
const rendererDir = resolve(here, '../../dist/renderer');
const preloadPath = resolve(here, '../preload/index.cjs');

/** 16x16 solid monochrome template PNG for macOS menu bar / tray when no custom icon file is present. */
const TRAY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAWElEQVR4nGNgGAWjgP6ASV8+0R8MDQ1Q+P///0y4DEAEyFZgYKCYQYgAWYMRJgA0AJsB+BSQYgA2wUgzAIcB2AzAZQA2A3AZgM0AXAZgMwCXAdgMwGUAAN6fE/3m2z/DAAAAAElFTkSuQmCC';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

export async function startDesktopApp(): Promise<void> {
  const electron = await import('electron');
  const { app, BrowserWindow, Tray, Menu, Notification, dialog, ipcMain, nativeImage, protocol, shell } = electron;
  const headless = process.env.ZHIWO_DESKTOP_HEADLESS === '1';

  if (!headless && !app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }

  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'zhiwo-app',
      privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: false },
    },
  ]);

  let mainWin: InstanceType<typeof BrowserWindow> | null = null;
  let tray: InstanceType<typeof Tray> | null = null;
  let httpHandle: HttpHandle | null = null;
  let proxyHandle: ProxyHandle | null = null;
  let quitting = false;

  const userDataDir = app.getPath('userData');
  const prefsStore = new PrefsStore(PrefsStore.pathIn(userDataDir));
  const watcher = new VaultWatcher();
  const exportWatcher = new ExportDirWatcher();

  const homeDir = () => homedir();

  const emitEvent = (type: string, data?: unknown) => {
    if (!mainWin || mainWin.isDestroyed()) return;
    try { mainWin.webContents.send('zhiwo:event', { type, data }); } catch { /* window closing */ }
  };

  const jobs = new JobScheduler((workerState) => {
    emitEvent('worker', workerState);
    if (!workerState.busy) emitEvent('pulse');
  });

  const tunnel = new TunnelManager((st: TunnelState) => {
    if (httpHandle) httpHandle.setPublicUrl(st.publicUrl);
    emitEvent('tunnel', st);
  });

  const reconfigureExportWatcher = () => {
    exportWatcher.stop();
    const prefs = prefsStore.get();
    if (!prefs.watchEnabled) return;
    const watchDir = prefs.watchDir.trim() || join(homeDir(), 'Downloads');
    if (!existsSync(watchDir)) return;
    const maybeSchedule = () => {
      const root = prefsStore.get().vaultRoot;
      if (!Vault.exists(root) || jobs.getState().busy) return;
      const st = WatchState.for(root);
      const hits = findExports(watchDir, { seen: (p, stamp) => !st.isNew({ path: p, stamp }) })
        .filter((e) => e.kinds.length > 0);
      if (hits.length) void jobs.enqueue(root, homeDir(), 'watch-scan', { dir: watchDir });
    };
    exportWatcher.start(watchDir, maybeSchedule);
    maybeSchedule();
  };

  const hooks: AppRuntimeHooks = {
    vaultRoot: () => prefsStore.get().vaultRoot,
    setVaultRoot: async (root) => {
      prefsStore.save({ vaultRoot: root });
      await restartVaultServices(root);
      emitEvent('pulse');
    },
    homeDir,
    launch: () => ensureElectronNodeShim(userDataDir, prefsStore.get().vaultRoot),
    dshPluginPath: () => resolveBundledDshPlugin(),
    localHttpUrl: () => httpHandle?.getPublicUrl(),
    approvalCode: () => httpHandle?.approvalCode,
    pendingOAuthRequests: () => httpHandle?.pendingAuthRequests() ?? [],
    resolveOAuthRequest: (id, decision, label) => {
      const ok = httpHandle?.resolveAuthRequest(id, decision, label) ?? false;
      emitEvent('oauth-request', httpHandle?.pendingAuthRequests() ?? []);
      return ok;
    },
    authListTokens: () => httpHandle?.auth.list() ?? [],
    authCreatePersonal: (label) => {
      if (!httpHandle) throw new Error('本地 HTTP 服务未启动');
      return httpHandle.auth.createPersonal(label);
    },
    authRevoke: (idOrLabel) => httpHandle?.auth.revoke(idOrLabel) ?? 0,
    tunnelState: () => tunnel.getState(),
    configureTunnel: async (opts) => {
      const prefs = prefsStore.get();
      const port = httpHandle ? Number(new URL(httpHandle.url.replace(/^https?:\/\/[^:/]+/, 'http://127.0.0.1')).port || prefs.httpPort) : prefs.httpPort;
      prefsStore.save({
        tunnelMode: opts.mode,
        ...(opts.token !== undefined ? { cloudflareToken: opts.token } : {}),
        ...(opts.publicUrl !== undefined ? { cloudflarePublicUrl: opts.publicUrl } : {}),
      });
      const st = await tunnel.configure({
        mode: opts.mode,
        localPort: port,
        token: opts.token ?? prefs.cloudflareToken,
        publicUrl: opts.publicUrl ?? prefs.cloudflarePublicUrl,
      });
      if (httpHandle) httpHandle.setPublicUrl(st.publicUrl);
      return st;
    },
    proxyState: (): ProxyState => {
      const p = prefsStore.get();
      return {
        running: Boolean(proxyHandle),
        url: proxyHandle?.url,
        upstream: p.proxyUpstream,
        client: p.proxyClient,
        inject: p.proxyInject,
      };
    },
    configureProxy: async (opts) => {
      if (proxyHandle) {
        await proxyHandle.close().catch(() => {});
        proxyHandle = null;
      }
      const p = prefsStore.save({
        ...(opts.upstream !== undefined ? { proxyUpstream: opts.upstream } : {}),
        ...(opts.client !== undefined ? { proxyClient: opts.client } : {}),
        ...(opts.inject !== undefined ? { proxyInject: opts.inject } : {}),
      });
      if (opts.running) {
        proxyHandle = await startProxy({
          root: p.vaultRoot,
          upstream: p.proxyUpstream || 'https://api.openai.com/v1',
          client: p.proxyClient || 'proxy-app',
          inject: p.proxyInject,
          port: opts.port ?? 8788,
          onIngest: () => {
            if (isLlmConfigured() && !jobs.getState().busy) void jobs.enqueue(p.vaultRoot, homeDir(), 'process');
          },
        });
      }
      const next = hooks.proxyState!();
      emitEvent('proxy', next);
      return next;
    },
    workerState: () => jobs.getState(),
    runBackgroundJob: (kind, payload) => jobs.enqueue(prefsStore.get().vaultRoot, homeDir(), kind, payload),
    reconfigureExportWatcher,
    appPrefs: () => ({ ...prefsStore.get() }),
    saveAppPrefs: (patch) => {
      const next = prefsStore.save(patch as Partial<ReturnType<typeof prefsStore.get>>);
      if (Object.hasOwn(patch, 'launchAtLogin') && !headless) {
        try { app.setLoginItemSettings({ openAtLogin: Boolean(next.launchAtLogin) }); } catch { /* ignore */ }
      }
      return { ...next };
    },
    installCliSymlink: () => installLocalCliCommand(ensureElectronNodeShim(userDataDir, prefsStore.get().vaultRoot), homeDir()),
    openVaultFolder: () => {
      const root = prefsStore.get().vaultRoot;
      if (existsSync(root)) void shell.openPath(root);
      return existsSync(root);
    },
  };

  const api: AppApi = createAppApi(hooks);

  async function restartVaultServices(vaultRoot: string): Promise<void> {
    watcher.stop();
    exportWatcher.stop();
    if (httpHandle) {
      await httpHandle.close().catch(() => {});
      httpHandle = null;
    }
    if (!Vault.exists(vaultRoot)) return;

    const prefs = prefsStore.get();
    const startOpts = {
      root: vaultRoot,
      host: '127.0.0.1',
      embedder: embedderFromEnv(),
      onIngest: () => {
        if (isLlmConfigured() && !jobs.getState().busy) void jobs.enqueue(vaultRoot, homeDir(), 'process');
      },
      onAuthorizeRequest: (req: unknown) => {
        emitEvent('oauth-request', req);
        if (!headless && Notification.isSupported()) {
          try {
            new Notification({ title: 'Zhiwo 请求连接授权', body: '有 AI 客户端请求连接你的资料库，点击确认授权' }).show();
          } catch { /* ignore */ }
        }
        if (mainWin && !headless) {
          if (mainWin.isMinimized()) mainWin.restore();
          mainWin.show();
          mainWin.focus();
        }
      },
    };
    try {
      httpHandle = await startHttpServer({ ...startOpts, port: headless ? 0 : prefs.httpPort });
    } catch {
      httpHandle = await startHttpServer({ ...startOpts, port: 0 });
    }

    watcher.start(vaultRoot, () => {
      emitEvent('pulse');
      void refreshTrayLabel();
      if (pendingCaptures(vaultRoot).length > 0 && !jobs.getState().busy) {
        void jobs.enqueue(vaultRoot, homeDir(), 'process');
      }
    });
    reconfigureExportWatcher();
    void refreshTrayLabel();
  }

  async function refreshTrayLabel(): Promise<void> {
    if (!tray) return;
    try {
      const pulse = await api.getPulse();
      const label = !pulse.vaultExists
        ? '未建库'
        : pulse.pendingCount > 0
          ? `待处理 ${pulse.pendingCount}`
          : '采集中 · 空闲';
      tray.setToolTip(`Zhiwo 知我 — ${label}`);
      tray.setContextMenu(Menu.buildFromTemplate([
        { label: `状态：${label}`, enabled: false },
        { type: 'separator' },
        { label: '打开 Zhiwo', click: () => { mainWin?.show(); mainWin?.focus(); } },
        {
          label: '立即处理采集队列',
          enabled: pulse.vaultExists,
          click: () => { void jobs.enqueue(prefsStore.get().vaultRoot, homeDir(), 'process'); },
        },
        { type: 'separator' },
        { label: '退出 Zhiwo', click: () => { quitting = true; app.quit(); } },
      ]));
    } catch { /* ignore */ }
  }

  function createMainWindow(): InstanceType<typeof BrowserWindow> {
    const win = new BrowserWindow({
      width: 1120,
      height: 760,
      minWidth: 760,
      minHeight: 540,
      show: !headless,
      title: '知我 Zhiwo',
      titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
      },
    });

    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//.test(url)) void shell.openExternal(url);
      return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (ev, targetUrl) => {
      if (!targetUrl.startsWith('zhiwo-app://')) ev.preventDefault();
    });

    win.on('close', (ev) => {
      if (!quitting && !headless && prefsStore.get().closeToTray) {
        ev.preventDefault();
        win.hide();
      }
    });

    void win.loadURL('zhiwo-app://local/index.html');
    return win;
  }

  await app.whenReady();

  protocol.handle('zhiwo-app', (request) => {
    const u = new URL(request.url);
    const rel = normalize(decodeURIComponent(u.pathname)).replace(/^[/\\]+/, '') || 'index.html';
    const candidate = resolve(rendererDir, rel);
    const safeTarget = candidate.startsWith(rendererDir) && existsSync(candidate) && statSync(candidate).isFile()
      ? candidate
      : join(rendererDir, 'index.html');
    const body = readFileSync(safeTarget);
    const mime = MIME[extname(safeTarget)] ?? 'application/octet-stream';
    const csp = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; script-src 'self'";
    return new Response(body, {
      status: 200,
      headers: { 'content-type': mime, 'content-security-policy': csp },
    });
  });

  ipcMain.handle('zhiwo:invoke', async (_ev, action: AppAction, payload?: unknown) => {
    return dispatchAppAction(api, action, payload);
  });

  ipcMain.handle('zhiwo:chat-stream', async (ev, streamId: string, opts: Parameters<AppApi['streamAppChat']>[0]) => {
    return api.streamAppChat(opts, (delta) => {
      try { ev.sender.send('zhiwo:chat-delta', { streamId, delta }); } catch { /* ignore */ }
    });
  });

  ipcMain.handle('zhiwo:pick-path', async (_ev, mode: 'dir' | 'file') => {
    if (!mainWin) return null;
    const res = await dialog.showOpenDialog(mainWin, {
      properties: mode === 'dir' ? ['openDirectory', 'createDirectory'] : ['openFile'],
    });
    return res.canceled ? null : res.filePaths[0] ?? null;
  });

  ipcMain.handle('zhiwo:open-external', async (_ev, rawUrl: string) => {
    if (/^https?:\/\//.test(String(rawUrl ?? ''))) {
      await shell.openExternal(String(rawUrl));
    }
  });

  app.on('second-instance', () => {
    if (!mainWin) return;
    if (mainWin.isMinimized()) mainWin.restore();
    mainWin.show();
    mainWin.focus();
  });

  if (!headless) {
    const img = nativeImage.createFromBuffer(Buffer.from(TRAY_PNG_BASE64, 'base64'));
    if (process.platform === 'darwin') img.setTemplateImage(true);
    tray = new Tray(img);
    tray.on('click', () => { mainWin?.show(); mainWin?.focus(); });
  }

  await restartVaultServices(prefsStore.get().vaultRoot);
  mainWin = createMainWindow();

  if (headless) {
    mainWin.webContents.once('did-finish-load', () => {
      void mainWin?.webContents.executeJavaScript(
        "window.zhiwo.invoke('getPulse').then(r => ({ ipcOk: Boolean(r && r.vaultRoot), vaultExists: Boolean(r && r.vaultExists) }))",
      ).then((probe: unknown) => {
        process.stdout.write(`[zhiwo-desktop-ready] ${JSON.stringify({
          httpUrl: httpHandle?.url ?? null,
          vaultRoot: prefsStore.get().vaultRoot,
          pid: process.pid,
          ...(typeof probe === 'object' && probe ? probe : {}),
        })}\n`);
      }).catch((err: unknown) => {
        process.stdout.write(`[zhiwo-desktop-ready] ${JSON.stringify({
          httpUrl: httpHandle?.url ?? null,
          vaultRoot: prefsStore.get().vaultRoot,
          pid: process.pid,
          ipcOk: false,
          error: err instanceof Error ? err.message : String(err),
        })}\n`);
      });
    });
  }

  let cleaning = false;
  const shutdown = async () => {
    if (cleaning) return;
    cleaning = true;
    quitting = true;
    watcher.stop();
    exportWatcher.stop();
    await tunnel.stop().catch(() => {});
    if (proxyHandle) await proxyHandle.close().catch(() => {});
    if (httpHandle) await httpHandle.close().catch(() => {});
  };

  app.on('before-quit', (ev) => {
    if (cleaning) return;
    ev.preventDefault();
    void shutdown().finally(() => app.quit());
  });
  app.on('activate', () => { mainWin?.show(); });
  process.on('SIGINT', () => { void shutdown().finally(() => app.quit()); });
  process.on('SIGTERM', () => { void shutdown().finally(() => app.quit()); });
}
