import { sha256 as nobleSha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { AttachmentRef } from '@shared/types';
import type { AttachmentStore } from '../../main/attachments';
import type { Logger } from '../../main/log';
import { nodalError } from '../../main/net/errors';
import { NodalNative, fromBase64, toBase64 } from './native';

type AttachmentApi = Pick<AttachmentStore, 'add' | 'read' | 'remove' | 'gc' | 'restore'>;

const SIGNATURES: Record<string, (b: Uint8Array) => boolean> = {
  'image/png': (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/gif': (b) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38,
  'image/webp': (b) => b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50,
};

const HASH = /^[a-f0-9]{64}$/;
const PREFIX = 'att-';

const sha256 = (data: Uint8Array) => bytesToHex(nobleSha256(data));

/** Image bytes with the one Buffer method the desktop code calls on them: toString('base64'). */
class Bytes extends Uint8Array {
  override toString(encoding?: string): string {
    return encoding === 'base64' ? toBase64(this) : super.toString();
  }
}

/**
 * Attached images, deduplicated by content hash as on the desktop. Each one
 * is its own file in app-private storage, sealed by the plugin like the
 * database. The desktop's readers are synchronous, so the images are loaded
 * into memory when the app starts and written through to storage.
 */
export class MobileAttachmentStore implements AttachmentApi {
  private files = new Map<string, { data: Bytes; mtime: number }>();
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly log: Logger) {}

  async load(): Promise<void> {
    const { items } = await NodalNative.blobList({ prefix: PREFIX });
    for (const item of items) {
      const hash = item.name.slice(PREFIX.length);
      if (!HASH.test(hash)) continue;
      try {
        const { data } = await NodalNative.blobRead({ name: item.name });
        if (!data) continue;
        const bytes = fromBase64(data);
        // The content must be the image this name stands for.
        if (sha256(bytes) === hash) this.files.set(hash, { data: new Bytes(bytes), mtime: item.mtime });
      } catch (e) {
        this.log.warn('an attachment could not be read', { error: e instanceof Error ? e.message : String(e) });
      }
    }
  }

  /** Resolves once every change so far is in storage. */
  settled(): Promise<void> {
    return this.writes;
  }

  private queue(what: string, op: () => Promise<void>): void {
    this.writes = this.writes.then(op).catch((e: unknown) => {
      this.log.error(`attachment ${what} failed`, { error: e instanceof Error ? e.message : String(e) });
    });
  }

  private write(hash: string, data: Uint8Array): void {
    if (this.files.has(hash)) return;
    const copy = new Bytes(data);
    this.files.set(hash, { data: copy, mtime: Date.now() });
    this.queue('save', () => NodalNative.blobWrite({ name: PREFIX + hash, data: toBase64(copy) }));
  }

  add(mime: string, data: Uint8Array): AttachmentRef {
    const check = SIGNATURES[mime];
    if (!check || !check(data)) throw nodalError('invalid_request', 'That file is not a valid PNG, JPEG, GIF or WebP image.');
    const hash = sha256(data);
    this.write(hash, data);
    return { sha256: hash, mime, bytes: data.byteLength };
  }

  read(hash: string): Buffer | undefined {
    if (!HASH.test(hash)) return undefined;
    // Callers use Uint8Array methods and toString('base64'), which Bytes provides.
    return this.files.get(hash)?.data as unknown as Buffer | undefined;
  }

  remove(hash: string): void {
    if (!HASH.test(hash) || !this.files.delete(hash)) return;
    this.queue('removal', () => NodalNative.blobDelete({ name: PREFIX + hash }));
  }

  gc(inUse: Set<string>, minAgeMs = 0, now = Date.now()): number {
    let removed = 0;
    for (const [hash, f] of [...this.files]) {
      if (inUse.has(hash)) continue;
      if (minAgeMs > 0 && now - f.mtime < minAgeMs) continue;
      this.remove(hash);
      removed++;
    }
    return removed;
  }

  restore(hash: string, data: Uint8Array): boolean {
    if (sha256(data) !== hash) return false;
    this.write(hash, data);
    return true;
  }
}
