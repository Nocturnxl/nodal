import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';

/**
 * The app's own Android plugin (android/app/src/main/java/app/nodal/NodalNativePlugin.java).
 * It owns everything the desktop main process gets from the operating system:
 * the key store, encrypted files, network requests and file pickers.
 *
 * API keys go in through `keysSet` and never come back out. Requests name a
 * key with a reference (see KEY_REF) and the plugin puts the key into the
 * header itself, only for the host the key was saved for.
 */
export interface StoredKey {
  providerId: string;
  host: string;
  last4?: string;
}

export interface HttpEvent {
  id: string;
  kind: 'head' | 'data' | 'end' | 'error';
  status?: number;
  headers?: Record<string, string>;
  /** Base64 body bytes, for `data`. */
  data?: string;
  message?: string;
  /** For `error`: 'timeout' | 'blocked' | 'network' | 'cancelled'. */
  code?: string;
}

export interface NodalNativePlugin {
  keysList(): Promise<{ keys: StoredKey[]; available: boolean; reason?: string }>;
  keysSet(opts: { providerId: string; host: string; key: string }): Promise<void>;
  keysClear(opts: { providerId: string }): Promise<void>;

  blobRead(opts: { name: string }): Promise<{ data: string | null }>;
  blobWrite(opts: { name: string; data: string }): Promise<void>;
  blobDelete(opts: { name: string }): Promise<void>;
  blobList(opts: { prefix: string }): Promise<{ items: { name: string; mtime: number }[] }>;

  httpStart(opts: { id: string; url: string; method: string; headers: Record<string, string>; body?: string; timeoutMs: number }): Promise<void>;
  httpCancel(opts: { id: string }): Promise<void>;
  addListener(event: 'http', fn: (e: HttpEvent) => void): Promise<PluginListenerHandle>;

  saveDocument(opts: { name: string; mime: string; data: string }): Promise<{ saved: boolean; name?: string }>;
  openDocument(opts: { mimes: string[] }): Promise<{ cancelled: boolean; name?: string; size?: number; data?: string }>;
  openUrl(opts: { url: string }): Promise<void>;
  shareText(opts: { title: string; text: string }): Promise<void>;
  copyText(opts: { text: string }): Promise<void>;
  appInfo(): Promise<{ version: string; build: string; sdk: number; device: string; webview: string }>;
}

export const NodalNative = registerPlugin<NodalNativePlugin>('NodalNative');

/** Stands in for an API key inside request headers. The plugin swaps it for the key. */
export const KEY_REF = 'nodal-key-ref:';

// ---- base64 for bytes crossing the bridge ----

export function toBase64(bytes: Uint8Array): string {
  let s = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) s += String.fromCharCode.apply(null, bytes.subarray(i, i + step) as unknown as number[]);
  return btoa(s);
}

export function fromBase64(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
