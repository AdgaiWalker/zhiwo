import type { Item, Launch } from '@zhiwo/core';
import type { PendingAuthRequest, TokenInfo } from '@zhiwo/server';

export interface TunnelState {
  mode: 'off' | 'tailscale' | 'cloudflare-token' | 'cloudflare-quick';
  status: 'stopped' | 'starting' | 'running' | 'error';
  publicUrl?: string;
  error?: string;
  tailscaleAvailable: boolean;
  cloudflaredAvailable: boolean;
}

export interface ProxyState {
  running: boolean;
  url?: string;
  upstream?: string;
  client?: string;
  inject?: boolean;
}

export interface WorkerState {
  busy: boolean;
  currentJob?: string;
  progress?: string;
  queuedJobs: number;
}

export interface AppRuntimeHooks {
  vaultRoot?: () => string;
  setVaultRoot?: (root: string, createIfMissing?: boolean) => Promise<void> | void;
  homeDir?: () => string;
  launch?: () => Launch;
  dshPluginPath?: () => string;
  localHttpUrl?: () => string | undefined;
  approvalCode?: () => string | undefined;
  pendingOAuthRequests?: () => PendingAuthRequest[];
  resolveOAuthRequest?: (id: string, decision: 'approve' | 'deny', label?: string) => boolean;
  authListTokens?: () => TokenInfo[];
  authCreatePersonal?: (label: string) => { token: string; id: string };
  authRevoke?: (idOrLabel: string) => number;
  tunnelState?: () => TunnelState;
  configureTunnel?: (opts: { mode: TunnelState['mode']; token?: string; publicUrl?: string }) => Promise<TunnelState>;
  proxyState?: () => ProxyState;
  configureProxy?: (opts: { running: boolean; upstream?: string; client?: string; inject?: boolean; port?: number }) => Promise<ProxyState>;
  workerState?: () => WorkerState;
  runBackgroundJob?: (
    kind: 'process' | 'backfill' | 'import' | 'import-docs' | 'feishu-sync' | 'watch-scan' | 'internalize' | 'embed' | 'reindex' | 'sync',
    payload?: Record<string, unknown>,
  ) => Promise<unknown>;
  reconfigureExportWatcher?: () => void;
  appPrefs?: () => Record<string, unknown>;
  saveAppPrefs?: (patch: Record<string, unknown>) => Record<string, unknown>;
  installCliSymlink?: () => { ok: boolean; path?: string; error?: string };
  openVaultFolder?: () => boolean;
  fetchImpl?: typeof fetch;
}

export interface ChatMessageInput {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChatTurnResult {
  conversationId: string;
  reply: string;
  usedMemories: Item[];
  savedCards: Item[];
  hypothesisCards: Item[];
  offlineMode: boolean;
  incognito: boolean;
  degraded?: string;
}
