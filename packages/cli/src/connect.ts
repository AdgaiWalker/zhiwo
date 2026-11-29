import { fileURLToPath } from 'node:url';

/**
 * CLI-only helper locating `@zhiwo/dsh-plugin`. All connection logic lives in
 * `@zhiwo/core` so both the CLI and `@zhiwo/app-api` share a single implementation.
 */
export function resolveDshPluginPath(): string {
  try { return fileURLToPath(import.meta.resolve('@zhiwo/dsh-plugin')); } catch { return ''; }
}
