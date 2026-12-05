/**
 * Stands in for the `electron` module in the Android build. On the desktop the
 * window and the main process are two processes joined by IPC; on Android both
 * run in the app's WebView, so "IPC" is a function call. Keeping the same
 * shape lets the desktop handlers (src/main/ipc/*) and the preload bridge
 * (src/preload/index.ts) run unchanged.
 *
 * Only what those modules touch is implemented. Anything else from `electron`
 * is a build error, on purpose.
 */

type Handler = (event: IpcMainInvokeEvent, payload: unknown) => unknown;
type Listener = (event: unknown, ...args: unknown[]) => void;

/** The origin the IPC sender check in register.ts accepts on Android. */
export const MOBILE_ORIGIN = 'app://nodal';

const frame = { url: `${MOBILE_ORIGIN}/index.html` };
const sender = { mainFrame: frame };

export interface IpcMainInvokeEvent {
  senderFrame: typeof frame | null;
  sender: typeof sender;
}

const handlers = new Map<string, Handler>();
const listeners = new Map<string, Set<Listener>>();

export const ipcMain = {
  handle(channel: string, fn: Handler): void {
    if (handlers.has(channel)) throw new Error(`Attempted to register a second handler for '${channel}'`);
    handlers.set(channel, fn);
  },
  removeHandler(channel: string): void {
    handlers.delete(channel);
  },
};

/** Round-trips a value the way structured clone across IPC would, so the window never shares objects with the backend. */
function cloneAcross<T>(v: T): T {
  return v === undefined ? v : structuredClone(v);
}

export const ipcRenderer = {
  async invoke(channel: string, payload?: unknown): Promise<unknown> {
    const fn = handlers.get(channel);
    if (!fn) throw new Error(`No handler registered for '${channel}'`);
    const result = await fn({ senderFrame: frame, sender }, cloneAcross(payload));
    return cloneAcross(result);
  },
  on(channel: string, listener: Listener): void {
    let set = listeners.get(channel);
    if (!set) listeners.set(channel, (set = new Set()));
    set.add(listener);
  },
  removeListener(channel: string, listener: Listener): void {
    listeners.get(channel)?.delete(listener);
  },
};

/** What `webContents.send` does on the desktop: push an event to the window. */
export function sendToWindow(channel: string, ...args: unknown[]): void {
  for (const l of listeners.get(channel) ?? []) {
    try {
      l({}, ...args.map(cloneAcross));
    } catch (e) {
      console.error('window listener failed', e);
    }
  }
}

export const contextBridge = {
  exposeInMainWorld(key: string, api: unknown): void {
    Object.defineProperty(window, key, { value: Object.freeze(api), writable: false, configurable: false });
  },
};
