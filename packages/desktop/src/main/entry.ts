import { startDesktopApp } from './app.js';

export { PrefsStore } from './prefs.js';
export { ensureElectronNodeShim, installLocalCliCommand } from './cli-shim.js';

startDesktopApp().catch((err: unknown) => {
  console.error('Zhiwo Desktop fatal:', err);
  process.exit(1);
});
