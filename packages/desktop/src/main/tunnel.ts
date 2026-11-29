import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { TunnelState } from '@zhiwo/app-api';

function findBinary(candidates: string[]): string | null {
  for (const p of candidates) if (existsSync(p)) return p;
  return null;
}

const tailscaleBin = () => findBinary([
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  '/opt/homebrew/bin/tailscale',
  '/usr/local/bin/tailscale',
  '/usr/bin/tailscale',
]);

const cloudflaredBin = () => findBinary([
  '/opt/homebrew/bin/cloudflared',
  '/usr/local/bin/cloudflared',
  '/usr/bin/cloudflared',
]);

/** Method A managed local tunnel controller (`tailscale funnel` or `cloudflared`). */
export class TunnelManager {
  private proc: ChildProcess | null = null;
  private state: TunnelState = {
    mode: 'off',
    status: 'stopped',
    tailscaleAvailable: Boolean(tailscaleBin()),
    cloudflaredAvailable: Boolean(cloudflaredBin()),
  };

  constructor(private readonly onChange: (state: TunnelState) => void) {}

  getState(): TunnelState {
    return {
      ...this.state,
      tailscaleAvailable: Boolean(tailscaleBin()),
      cloudflaredAvailable: Boolean(cloudflaredBin()),
    };
  }

  async stop(): Promise<TunnelState> {
    if (this.proc) {
      this.proc.kill('SIGTERM');
      this.proc = null;
    }
    if (this.state.mode === 'tailscale') {
      const ts = tailscaleBin();
      if (ts) {
        try { execFileSync(ts, ['funnel', '--bg', 'off'], { stdio: 'ignore', timeout: 5000 }); } catch { /* ignore */ }
      }
    }
    this.state = {
      mode: 'off',
      status: 'stopped',
      publicUrl: undefined,
      error: undefined,
      tailscaleAvailable: Boolean(tailscaleBin()),
      cloudflaredAvailable: Boolean(cloudflaredBin()),
    };
    this.onChange(this.getState());
    return this.getState();
  }

  async configure(opts: {
    mode: TunnelState['mode'];
    localPort: number;
    token?: string;
    publicUrl?: string;
  }): Promise<TunnelState> {
    await this.stop();
    if (opts.mode === 'off') return this.getState();

    if (opts.mode === 'tailscale') {
      const ts = tailscaleBin();
      if (!ts) {
        this.state = { ...this.getState(), mode: 'tailscale', status: 'error', error: '未检测到 Tailscale，请先安装并登录 Tailscale。' };
        this.onChange(this.getState());
        return this.getState();
      }
      try {
        const statusJson = JSON.parse(execFileSync(ts, ['status', '--json'], { encoding: 'utf8', timeout: 5000 })) as {
          Self?: { DNSName?: string };
        };
        const dnsName = statusJson.Self?.DNSName?.replace(/\.+$/, '');
        if (!dnsName) throw new Error('Tailscale 尚未登录或未分配 MagicDNS 域名');
        execFileSync(ts, ['funnel', '--bg', String(opts.localPort)], { stdio: 'ignore', timeout: 10_000 });
        this.state = {
          ...this.getState(),
          mode: 'tailscale',
          status: 'running',
          publicUrl: `https://${dnsName}`,
          error: undefined,
        };
      } catch (err) {
        this.state = { ...this.getState(), mode: 'tailscale', status: 'error', error: (err as Error).message };
      }
      this.onChange(this.getState());
      return this.getState();
    }

    const cf = cloudflaredBin();
    if (!cf) {
      this.state = { ...this.getState(), mode: opts.mode, status: 'error', error: '未检测到 cloudflared（可运行 brew install cloudflared）。' };
      this.onChange(this.getState());
      return this.getState();
    }

    if (opts.mode === 'cloudflare-token') {
      if (!opts.token?.trim()) {
        this.state = { ...this.getState(), mode: 'cloudflare-token', status: 'error', error: '请填写 Cloudflare Tunnel Token' };
        this.onChange(this.getState());
        return this.getState();
      }
      const child = spawn(cf, ['tunnel', '--no-autoupdate', 'run', '--token', opts.token.trim()], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.proc = child;
      this.state = {
        ...this.getState(),
        mode: 'cloudflare-token',
        status: 'running',
        publicUrl: opts.publicUrl?.trim() || undefined,
        error: undefined,
      };
      child.once('exit', (code) => {
        if (this.proc === child) {
          this.proc = null;
          this.state = { ...this.getState(), status: 'stopped', error: code ? `cloudflared 退出 (${code})` : undefined };
          this.onChange(this.getState());
        }
      });
      this.onChange(this.getState());
      return this.getState();
    }

    // cloudflare-quick
    this.state = { ...this.getState(), mode: 'cloudflare-quick', status: 'starting', error: undefined };
    this.onChange(this.getState());
    return new Promise((resolve) => {
      const child = spawn(cf, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${opts.localPort}`], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.proc = child;
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        this.state = { ...this.getState(), mode: 'cloudflare-quick', status: 'error', error: '等待 Cloudflare 临时地址超时' };
        this.onChange(this.getState());
        resolve(this.getState());
      }, 15_000);

      const handleChunk = (chunk: Buffer) => {
        const text = chunk.toString();
        const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i.exec(text);
        if (m && !done) {
          done = true;
          clearTimeout(timer);
          this.state = { ...this.getState(), mode: 'cloudflare-quick', status: 'running', publicUrl: m[0], error: undefined };
          this.onChange(this.getState());
          resolve(this.getState());
        }
      };
      child.stdout?.on('data', handleChunk);
      child.stderr?.on('data', handleChunk);
      child.once('exit', (code) => {
        if (this.proc === child) this.proc = null;
        if (!done) {
          done = true;
          clearTimeout(timer);
          this.state = { ...this.getState(), mode: 'cloudflare-quick', status: 'error', error: `cloudflared 退出 (${code ?? 0})` };
          this.onChange(this.getState());
          resolve(this.getState());
        }
      });
    });
  }
}
