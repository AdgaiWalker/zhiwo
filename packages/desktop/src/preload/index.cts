import electron = require('electron');

const { contextBridge, ipcRenderer } = electron;

export interface DesktopBridge {
  invoke<T = unknown>(action: string, payload?: unknown): Promise<T>;
  streamChat<T = unknown>(opts: unknown, onDelta: (delta: string) => void): Promise<T>;
  onEvent(cb: (ev: { type: string; data?: unknown }) => void): () => void;
  pickPath(mode: 'dir' | 'file'): Promise<string | null>;
  openExternal(url: string): Promise<void>;
}

const bridge: DesktopBridge = {
  invoke: (action, payload) => ipcRenderer.invoke('zhiwo:invoke', action, payload),
  streamChat: async (opts, onDelta) => {
    const streamId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const listener = (_event: unknown, msg: { streamId?: string; delta?: string }) => {
      if (msg?.streamId === streamId && typeof msg.delta === 'string') {
        onDelta(msg.delta);
      }
    };
    ipcRenderer.on('zhiwo:chat-delta', listener);
    try {
      return await ipcRenderer.invoke('zhiwo:chat-stream', streamId, opts);
    } finally {
      ipcRenderer.removeListener('zhiwo:chat-delta', listener);
    }
  },
  onEvent: (cb) => {
    const listener = (_event: unknown, payload: { type: string; data?: unknown }) => {
      if (payload && typeof payload.type === 'string') cb(payload);
    };
    ipcRenderer.on('zhiwo:event', listener);
    return () => { ipcRenderer.removeListener('zhiwo:event', listener); };
  },
  pickPath: (mode) => ipcRenderer.invoke('zhiwo:pick-path', mode),
  openExternal: (url) => ipcRenderer.invoke('zhiwo:open-external', url),
};

contextBridge.exposeInMainWorld('zhiwo', bridge);
