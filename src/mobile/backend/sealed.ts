import { scryptAsync } from '@noble/hashes/scrypt.js';
import { nodalError } from '../../main/net/errors';

/**
 * Passphrase-protected exports (.nodalx), byte-for-byte the desktop format
 * (src/main/secrets/vault.ts), so an export made on one opens on the other:
 *
 *   "NODALX1\n" | N (u32 BE) | r (u8) | p (u8) | salt (16) | nonce (12) | tag (16) | ciphertext
 *
 * scrypt stretches the passphrase; AES-256-GCM with AAD "nodal-export-v1" seals the ZIP.
 */

const MAGIC = new TextEncoder().encode('NODALX1\n');
const AAD = new TextEncoder().encode('nodal-export-v1');
const MIN_PASSPHRASE = 8;
const DEFAULT_KDF = { N: 1 << 17, r: 8, p: 1 };

export function isSealedExport(bytes: Uint8Array): boolean {
  if (bytes.length <= MAGIC.length) return false;
  for (let i = 0; i < MAGIC.length; i++) if (bytes[i] !== MAGIC[i]) return false;
  return true;
}

function stretch(passphrase: string, salt: Uint8Array, kdf: { N: number; r: number; p: number }): Promise<Uint8Array> {
  return scryptAsync(passphrase.normalize('NFKC'), salt, { N: kdf.N, r: kdf.r, p: kdf.p, dkLen: 32, maxmem: 256 * kdf.N * kdf.r + 1024 });
}

async function aesKey(raw: Uint8Array, usage: KeyUsage): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', raw as BufferSource, 'AES-GCM', false, [usage]);
}

export async function sealExport(data: Uint8Array, passphrase: string, cost = DEFAULT_KDF): Promise<Uint8Array> {
  if (passphrase.length < MIN_PASSPHRASE) throw nodalError('invalid_request', `Use a passphrase of at least ${MIN_PASSPHRASE} characters.`);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const key = await aesKey(await stretch(passphrase, salt, cost), 'encrypt');
  // WebCrypto returns ciphertext with the 16-byte tag appended; the file keeps the tag before the ciphertext.
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: AAD, tagLength: 128 }, key, data as BufferSource));
  const body = sealed.subarray(0, sealed.length - 16);
  const tag = sealed.subarray(sealed.length - 16);
  const params = new Uint8Array(6);
  new DataView(params.buffer).setUint32(0, cost.N);
  params[4] = cost.r;
  params[5] = cost.p;
  const out = new Uint8Array(MAGIC.length + 6 + 16 + 12 + 16 + body.length);
  let at = 0;
  for (const part of [MAGIC, params, salt, nonce, tag, body]) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** The export inside, or null when the passphrase is wrong or the file was altered. */
export async function openSealedExport(bytes: Uint8Array, passphrase: string): Promise<Uint8Array | null> {
  let at = MAGIC.length;
  if (!isSealedExport(bytes) || bytes.length < at + 6 + 16 + 12 + 16) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const N = view.getUint32(at);
  const r = bytes[at + 4];
  const p = bytes[at + 5];
  at += 6;
  // Refuse absurd costs from a crafted file before spending memory on them.
  // scrypt needs about 128 * N * r bytes. A phone gets a lower ceiling than the
  // desktop (256 MiB, twice what NODAL's own exports need).
  if (N < 1 << 10 || N > 1 << 22 || (N & (N - 1)) !== 0 || r < 1 || r > 32 || p < 1 || p > 16 || 128 * N * r > 1 << 28) return null;
  const salt = bytes.subarray(at, (at += 16));
  const nonce = bytes.subarray(at, (at += 12));
  const tag = bytes.subarray(at, (at += 16));
  const body = bytes.subarray(at);
  const key = await aesKey(await stretch(passphrase, salt, { N, r, p }), 'decrypt');
  const joined = new Uint8Array(body.length + 16);
  joined.set(body);
  joined.set(tag, body.length);
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce as BufferSource, additionalData: AAD, tagLength: 128 }, key, joined as BufferSource));
  } catch {
    return null;
  }
}
