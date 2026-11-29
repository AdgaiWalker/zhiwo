import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { WorkerState } from '@zhiwo/app-api';
import { runHeavyJob, type JobKind } from '../worker/job-worker.js';

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Serializes heavy Vault background jobs into Electron's `utilityProcess`
 * when running inside Electron so long SQLite/LLM batches never stall the window.
 */
export class JobScheduler {
  private state: WorkerState = { busy: false, queuedJobs: 0 };
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly onState: (st: WorkerState) => void) {}

  getState(): WorkerState {
    return { ...this.state };
  }

  enqueue(vaultRoot: string, homeDir: string, kind: JobKind, payload?: Record<string, unknown>): Promise<unknown> {
    this.state = { ...this.state, queuedJobs: this.state.queuedJobs + 1 };
    this.onState(this.getState());

    const run = async (): Promise<unknown> => {
      this.state = {
        busy: true,
        currentJob: kind,
        progress: `正在执行 ${kind}…`,
        queuedJobs: Math.max(0, this.state.queuedJobs - 1),
      };
      this.onState(this.getState());

      try {
        if (process.versions.electron) {
          return await this.runViaUtilityProcess(vaultRoot, homeDir, kind, payload);
        }
        return await runHeavyJob({ id: `${Date.now()}`, vaultRoot, homeDir, kind, payload }, (progress) => {
          this.state = { ...this.state, progress };
          this.onState(this.getState());
        });
      } finally {
        this.state = {
          busy: false,
          currentJob: undefined,
          progress: undefined,
          queuedJobs: this.state.queuedJobs,
        };
        this.onState(this.getState());
      }
    };

    const next = this.chain.then(run, run);
    this.chain = next.then(() => {}, () => {});
    return next;
  }

  private async runViaUtilityProcess(
    vaultRoot: string,
    homeDir: string,
    kind: JobKind,
    payload?: Record<string, unknown>,
  ): Promise<unknown> {
    const electron = await import('electron');
    const workerEntry = resolve(here, '../worker/job-worker.js');
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    return new Promise((resolveJob, rejectJob) => {
      const child = electron.utilityProcess.fork(workerEntry, [], { serviceName: `zhiwo-${kind}` });
      let settled = false;
      child.on('message', (msg: any) => {
        if (msg?.id !== id) return;
        if (msg.type === 'progress') {
          this.state = { ...this.state, progress: String(msg.progress ?? '') };
          this.onState(this.getState());
        } else if (msg.type === 'done') {
          settled = true;
          try { child.kill(); } catch { /* ignore */ }
          resolveJob(msg.result);
        } else if (msg.type === 'error') {
          settled = true;
          try { child.kill(); } catch { /* ignore */ }
          rejectJob(new Error(String(msg.error ?? 'worker failed')));
        }
      });
      child.once('exit', (code) => {
        if (!settled) rejectJob(new Error(`后台工作进程异常退出 (${code})`));
      });
      child.postMessage({ id, vaultRoot, homeDir, kind, payload });
    });
  }
}
