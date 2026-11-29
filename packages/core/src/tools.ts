import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * The AI tools Zhiwo connects to on the user's own machine.
 *
 * - `LOCAL_TOOLS`: tools whose local session transcripts Zhiwo can capture and backfill.
 * - `CONNECT_TARGETS`: all local targets `zhiwo connect` (and the desktop app) can configure,
 *   which includes `claude-desktop` (local stdio MCP without disk transcripts).
 */
export const LOCAL_TOOLS = ['claude-code', 'codex', 'cursor', 'gemini-cli', 'antigravity', 'dsh'] as const;
export type LocalTool = (typeof LOCAL_TOOLS)[number];

export const CONNECT_TARGETS = [...LOCAL_TOOLS, 'claude-desktop'] as const;
export type ConnectTarget = (typeof CONNECT_TARGETS)[number];

/**
 * Where each tool keeps its own files. `home` replaces the user's home
 * directory (tests, reading another machine's files); without it the tool's
 * own override variable is honoured where it has one.
 */
export const toolHome = {
  claude: (home: string = homedir()): string => join(home, '.claude'),
  /** `$CODEX_HOME`, else `~/.codex`. */
  codex: (home?: string): string => (home ? join(home, '.codex') : (process.env.CODEX_HOME || join(homedir(), '.codex'))),
  cursor: (home: string = homedir()): string => join(home, '.cursor'),
  /** Gemini CLI, and Antigravity beneath it. */
  gemini: (home: string = homedir()): string => join(home, '.gemini'),
  /** `$DSH_HOME`, else `~/.dsh`. */
  dsh: (home?: string): string => (home ? join(home, '.dsh') : (process.env.DSH_HOME || join(homedir(), '.dsh'))),
  /** Claude Desktop (`Claude.app`) config directory. */
  claudeDesktop: (home: string = homedir(), platform: NodeJS.Platform = process.platform): string => (
    platform === 'darwin'
      ? join(home, 'Library', 'Application Support', 'Claude')
      : platform === 'win32'
        ? join(home, 'AppData', 'Roaming', 'Claude')
        : join(home, '.config', 'Claude')
  ),
};

/** Antigravity lives under `~/.gemini` in one of these directories, depending on the edition. */
export const ANTIGRAVITY_DIRS = ['antigravity', 'antigravity-cli', 'antigravity-ide'] as const;
