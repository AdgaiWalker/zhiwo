import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * The AI tools Zhiwo connects to on the user's own machine. One list: what
 * `zhiwo connect` can set up, whose sessions can be captured and backfilled,
 * and — together with the CLI itself — which clients are trusted by default.
 * Adding a tool starts here; the compiler then points at every place that
 * must learn about it (its config writer in the CLI, its session parser).
 */
export const LOCAL_TOOLS = ['claude-code', 'codex', 'cursor', 'gemini-cli', 'antigravity', 'dsh'] as const;
export type LocalTool = (typeof LOCAL_TOOLS)[number];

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
  dsh: (): string => process.env.DSH_HOME || join(homedir(), '.dsh'),
};

/** Antigravity lives under `~/.gemini` in one of these directories, depending on the edition. */
export const ANTIGRAVITY_DIRS = ['antigravity', 'antigravity-cli', 'antigravity-ide'] as const;
