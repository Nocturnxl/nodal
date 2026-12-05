import type { Logger } from '../../main/log';
import { NodalNative, fromBase64, toBase64 } from './native';

export const DB_BLOB = 'nodal.db';

/**
 * Writes the in-memory database to the app's private storage, where the
 * plugin seals it with AES-256-GCM under an Android Keystore key.
 *
 * Writes are coalesced: a change schedules a save a moment later, so a
 * streaming reply (which is saved as it arrives) costs a write every
 * `delayMs`, not one per token. Leaving the app saves at once.
 */
export class Persister {
  private dirty = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private saving: Promise<void> = Promise.resolve();

  constructor(
    private readonly image: () => Uint8Array,
    private readonly log: Logger,
    private readonly delayMs = 1500,
  ) {}

  static async load(): Promise<Uint8Array | null> {
    const { data } = await NodalNative.blobRead({ name: DB_BLOB });
    return data ? fromBase64(data) : null;
  }

  markDirty(): void {
    this.dirty = true;
    if (!this.timer) this.timer = setTimeout(() => void this.flush(), this.delayMs);
  }

  /** Saves now if anything changed. Safe to call often. */
  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.dirty) return this.saving;
    this.dirty = false;
    let bytes: Uint8Array;
    try {
      bytes = this.image();
    } catch (e) {
      this.log.error('database snapshot failed', { error: e instanceof Error ? e.message : String(e) });
      return this.saving;
    }
    this.saving = this.saving
      .then(() => NodalNative.blobWrite({ name: DB_BLOB, data: toBase64(bytes) }))
      .catch((e: unknown) => {
        // Keep the change pending, so the next flush tries again.
        this.dirty = true;
        this.log.error('database save failed', { error: e instanceof Error ? e.message : String(e), bytes: bytes.byteLength });
      });
    return this.saving;
  }
}
