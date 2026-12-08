import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { KeyStatus, KeyStoreStatus } from '@shared/types';
import { nodalError } from '../net/errors';

/** The slice of Electron's safeStorage this module needs (injected for tests). */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(cipher: Buffer): string;
  getSelectedStorageBackend?(): string;
}

/** One saved key and the address it was entered for. */
interface KeyEntry {
  /** Scheme, host and port of the provider's base URL when the key was saved. */
  origin: string;
  /** Base64 ciphertext from the OS. */
  key: string;
}

interface KeyFile {
  version: 2;
  // Version 1 files map providerId -> base64 ciphertext with no address; such
  // an entry is bound to the provider's address the first time it is used.
  keys: Record<string, KeyEntry | string>;
}

/** The origin a key is bound to: scheme, host and port, nothing else. */
export function keyOrigin(baseUrl: string): string {
  return new URL(baseUrl).origin;
}

/**
 * API keys encrypted by the OS (DPAPI / Keychain / libsecret) and stored as
 * ciphertext in keys.json. Nothing else in the app persists a key, and no
 * method here is reachable from the renderer except `status`.
 *
 * Each key is stored with the origin it was entered for, and `get` refuses to
 * hand it out for any other origin. A provider's address lives in the
 * database, so without this, anyone able to edit the data folder could point
 * an existing provider at their own server and collect its key.
 */
/**
 * What the IPC handlers need from a key store. Android's key changes finish in
 * the native plugin, so there `set` and `clear` return a promise that settles
 * only once the change is saved (or rejects if it could not be).
 */
export interface KeyStoreLike {
  storeStatus(): KeyStoreStatus;
  set(providerId: string, key: string, baseUrl: string): void | Promise<void>;
  get(providerId: string, baseUrl: string): string | undefined;
  clear(providerId: string): void | Promise<void>;
  status(providerId: string): KeyStatus;
}

export class KeyStore implements KeyStoreLike {
  constructor(
    private readonly file: string,
    private readonly safe: SafeStorageLike,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  storeStatus(): KeyStoreStatus {
    const backend = this.platform === 'linux' ? (this.safe.getSelectedStorageBackend?.() ?? 'unknown') : this.platform === 'win32' ? 'dpapi' : 'keychain';
    if (this.platform === 'linux' && backend === 'basic_text') {
      return {
        available: false,
        backend,
        reason:
          'No system keyring (libsecret or kwallet) is available, so keys could only be stored unencrypted. NODAL refuses to do that. Install and unlock a keyring, then restart.',
      };
    }
    if (!this.safe.isEncryptionAvailable()) {
      return { available: false, backend, reason: 'OS-level encryption is not available on this system, so keys cannot be stored safely.' };
    }
    return { available: true, backend };
  }

  private read(): KeyFile {
    if (!existsSync(this.file)) return { version: 2, keys: {} };
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as KeyFile;
      if (parsed && typeof parsed.keys === 'object' && parsed.keys) return { version: 2, keys: parsed.keys };
    } catch {
      /* fall through: treat a corrupt file as empty */
    }
    return { version: 2, keys: {} };
  }

  private write(data: KeyFile): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  /** Saves a key for the provider at `baseUrl`. It will only ever be sent back to that origin. */
  set(providerId: string, key: string, baseUrl: string): void {
    const status = this.storeStatus();
    if (!status.available) throw nodalError('blocked', status.reason ?? 'Key storage is unavailable.');
    const data = this.read();
    data.keys[providerId] = { origin: keyOrigin(baseUrl), key: this.safe.encryptString(key).toString('base64') };
    this.write(data);
  }

  private decrypt(ct: string): string | undefined {
    try {
      return this.safe.decryptString(Buffer.from(ct, 'base64'));
    } catch {
      return undefined;
    }
  }

  /**
   * Decrypts for one request to `baseUrl`. Callers keep the result in a local
   * variable only. Throws when the key was saved for a different origin.
   */
  get(providerId: string, baseUrl: string): string | undefined {
    const data = this.read();
    const entry = data.keys[providerId];
    if (!entry) return undefined;
    const origin = keyOrigin(baseUrl);
    if (typeof entry === 'string') {
      // Saved by an older version, before keys carried their origin.
      const key = this.decrypt(entry);
      if (key) {
        data.keys[providerId] = { origin, key: entry };
        this.write(data);
      }
      return key;
    }
    if (entry.origin !== origin) {
      throw nodalError('blocked', `The saved API key was entered for ${entry.origin}, and this provider now points at ${origin}. Enter the key again to use it there.`);
    }
    return this.decrypt(entry.key);
  }

  clear(providerId: string): void {
    const data = this.read();
    if (providerId in data.keys) {
      delete data.keys[providerId];
      this.write(data);
    }
  }

  status(providerId: string): KeyStatus {
    const entry = this.read().keys[providerId];
    const key = entry ? this.decrypt(typeof entry === 'string' ? entry : entry.key) : undefined;
    if (!key) return { present: false };
    // Never reveal more than a third of a short key.
    return { present: true, last4: key.length >= 12 ? key.slice(-4) : undefined };
  }
}
