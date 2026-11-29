import { join } from 'node:path';

/**
 * Where Zhiwo keeps everything that is not the user's Markdown: indexes,
 * caches, logs, locks, config. The directory name is decided here and nowhere
 * else; what each file in it is, and which module owns it, is listed in
 * docs/architecture.md ("状态归谁管").
 */
export const STATE_DIR = '.zhiwo';

/** Path of a state file or directory: `statePath(root, 'index.sqlite')`, `statePath(root, 'queue', 'failed')`. */
export function statePath(root: string, ...parts: string[]): string {
  return join(root, STATE_DIR, ...parts);
}

/** Where the DeepSeek Harness plugin leaves the turns it sees, one JSONL file per session, until they are ingested. */
export function dshTranscriptsPath(root: string): string {
  return statePath(root, 'transcripts', 'dsh');
}

/** The file one dsh session's turns go to. */
export function dshTranscriptFile(root: string, sessionId: string): string {
  return join(dshTranscriptsPath(root), `${sessionId.replace(/[^A-Za-z0-9._-]/g, '-')}.jsonl`);
}

/** The lock every mutation of the vault holds (see lock.ts). One path, so every writer contends on the same file. */
export function writeLockPath(root: string): string {
  return statePath(root, 'write.lock');
}
