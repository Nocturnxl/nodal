import type { KeyStatus, KeyStoreStatus } from '@shared/types';
import type { Store } from '../../main/db/store';
import { nodalError } from '../../main/net/errors';
import type { KeyStoreLike } from '../../main/secrets/keystore';
import type { Logger } from '../../main/log';
import { KEY_REF, NodalNative } from './native';

/**
 * API keys on Android live in the plugin, sealed with a key held by the
 * Android Keystore (hardware-backed where the phone has it). The WebView keeps
 * only which providers have a key and its last four characters.
 *
 * `get` returns a reference, not the key: adapters put it in the header they
 * build, and the plugin replaces it with the key just before the request
 * leaves, only when the request goes to the host the key was saved for.
 *
 * `set` and `clear` settle only once the plugin has saved the change, and
 * what the app shows changes only then: a removal that failed must not look
 * done, or the key would come back at the next start.
 */
export class MobileKeyStore implements KeyStoreLike {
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
    // A key left behind by a provider whose removal did not finish.
    for (const providerId of [...this.known.keys()]) {
      if (!this.store.getProvider(providerId)) await this.clear(providerId).catch(() => {});
    }
  }

  /** Resolves once every key change so far has reached the plugin. */
  settled(): Promise<void> {
    return this.writes;
  }

  storeStatus(): KeyStoreStatus {
    return this.availability;
  }

  /** Runs key changes one after another, in the order they were asked for. */
  private change(what: string, op: () => Promise<void>): Promise<void> {
    const done = this.writes.then(op);
    this.writes = done.catch(() => {});
    return done.catch((e: unknown) => {
      const detail = e instanceof Error ? e.message : String(e);
      this.log.error(`key ${what} failed`, { error: detail });
      // The plugin's message already says what failed ("Could not remove the key: …").
      throw nodalError('internal', detail || `The key ${what} did not finish.`);
    });
  }

  async set(providerId: string, key: string, baseUrl: string): Promise<void> {
    if (!this.availability.available) throw nodalError('blocked', this.availability.reason ?? 'Key storage is unavailable.');
    if (!this.store.getProvider(providerId)) throw nodalError('invalid_request', 'That provider no longer exists.');
    const host = new URL(baseUrl).host;
    await this.change('save', () => NodalNative.keysSet({ providerId, host, key }));
    this.known.set(providerId, { host, last4: key.length >= 12 ? key.slice(-4) : undefined });
  }

  // The plugin checks the destination itself, so the address is not needed here.
  get(providerId: string, _baseUrl?: string): string | undefined {
    return this.known.has(providerId) ? `${KEY_REF}${providerId}` : undefined;
  }

  async clear(providerId: string): Promise<void> {
    if (!this.known.has(providerId)) return;
    await this.change('removal', () => NodalNative.keysClear({ providerId }));
    this.known.delete(providerId);
  }

  status(providerId: string): KeyStatus {
    const k = this.known.get(providerId);
    return k ? { present: true, last4: k.last4 } : { present: false };
  }
}
