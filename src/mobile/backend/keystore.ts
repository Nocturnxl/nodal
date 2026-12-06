import type { KeyStatus, KeyStoreStatus } from '@shared/types';
import type { Store } from '../../main/db/store';
import { nodalError } from '../../main/net/errors';
import type { KeyStore } from '../../main/secrets/keystore';
import type { Logger } from '../../main/log';
import { KEY_REF, NodalNative } from './native';

type KeyStoreApi = Pick<KeyStore, 'storeStatus' | 'set' | 'get' | 'clear' | 'status'>;

/**
 * API keys on Android live in the plugin, sealed with a key held by the
 * Android Keystore (hardware-backed where the phone has it). The WebView keeps
 * only which providers have a key and its last four characters.
 *
 * `get` returns a reference, not the key: adapters put it in the header they
 * build, and the plugin replaces it with the key just before the request
 * leaves, only when the request goes to the host the key was saved for.
 */
export class MobileKeyStore implements KeyStoreApi {
  private known = new Map<string, { host: string; last4?: string }>();
  private availability: KeyStoreStatus = { available: false, backend: 'android-keystore', reason: 'Key storage is still starting.' };
  private writes: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: Store,
    private readonly log: Logger,
  ) {}

  async load(): Promise<void> {
    const res = await NodalNative.keysList();
    this.availability = res.available
      ? { available: true, backend: 'android-keystore' }
      : { available: false, backend: 'android-keystore', reason: res.reason ?? 'The Android Keystore is not available on this phone, so keys cannot be stored safely.' };
    this.known = new Map(res.keys.map((k) => [k.providerId, { host: k.host, last4: k.last4 }]));
  }

  /** Resolves once every key change so far has reached the plugin. */
  settled(): Promise<void> {
    return this.writes;
  }

  storeStatus(): KeyStoreStatus {
    return this.availability;
  }

  private queue(what: string, op: () => Promise<void>): void {
    this.writes = this.writes.then(op).catch((e: unknown) => {
      this.log.error(`key ${what} failed`, { error: e instanceof Error ? e.message : String(e) });
    });
  }

  set(providerId: string, key: string, baseUrl: string): void {
    if (!this.availability.available) throw nodalError('blocked', this.availability.reason ?? 'Key storage is unavailable.');
    if (!this.store.getProvider(providerId)) throw nodalError('invalid_request', 'That provider no longer exists.');
    const host = new URL(baseUrl).host;
    this.known.set(providerId, { host, last4: key.length >= 12 ? key.slice(-4) : undefined });
    this.queue('save', () => NodalNative.keysSet({ providerId, host, key }));
  }

  // The plugin checks the destination itself, so the address is not needed here.
  get(providerId: string, _baseUrl?: string): string | undefined {
    return this.known.has(providerId) ? `${KEY_REF}${providerId}` : undefined;
  }

  clear(providerId: string): void {
    if (!this.known.delete(providerId)) return;
    this.queue('removal', () => NodalNative.keysClear({ providerId }));
  }

  status(providerId: string): KeyStatus {
    const k = this.known.get(providerId);
    return k ? { present: true, last4: k.last4 } : { present: false };
  }
}
