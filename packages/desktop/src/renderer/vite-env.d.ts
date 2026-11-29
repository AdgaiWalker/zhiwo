declare module '*.css';

export interface DesktopBridge {
  invoke<T = unknown>(action: string, payload?: unknown): Promise<T>;
  streamChat<T = unknown>(opts: unknown, onDelta: (delta: string) => void): Promise<T>;
  onEvent(cb: (ev: { type: string; data?: unknown }) => void): () => void;
  pickPath(mode: 'dir' | 'file'): Promise<string | null>;
  openExternal(url: string): Promise<void>;
}

declare global {
  interface Window {
    zhiwo?: DesktopBridge;
  }
}
