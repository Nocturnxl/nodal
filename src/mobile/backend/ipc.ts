import { CH } from '@shared/api';
import { schemas } from '@shared/schemas';
import type { AppInfo, Settings, VaultStatus } from '@shared/types';
import { exportAllZip, exportConversationJson, exportConversationMarkdown, importBytes } from '../../main/data/exporter';
import { nodalError } from '../../main/net/errors';
import { handle, type AppContext } from '../../main/ipc/register';
import type { MobileLogger } from './log';
import { NodalNative, fromBase64, toBase64 } from './native';
import { isSealedExport, openSealedExport, sealExport } from './sealed';

function safeName(title: string): string {
  return title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'conversation';
}

const MAX_IMPORT = 512 * 1024 * 1024;
/** A ZIP can claim to unpack to far more than it weighs; a phone takes less than the desktop. */
const MAX_UNZIPPED_ON_PHONE = 256 * 1024 * 1024;

/**
 * The Android counterparts of src/main/ipc/data.ts: settings, export and
 * import through Android's own file pickers, attachments, app info and links.
 */
export function registerMobileDataIpc(ctx: AppContext, log: MobileLogger, info: AppInfo): void {
  const { store, attachments } = ctx;

  handle(ctx, CH.settingsGet, schemas.none, () => store.getSettings());
  handle(ctx, CH.settingsSet, schemas.settingsSet, (patch) => store.setSettings(patch as Partial<Settings>));

  // Android's "save to" picker; the returned name is what the user chose, as the picker reports it.
  const save = async (name: string, mime: string, data: Uint8Array): Promise<string | null> => {
    const res = await NodalNative.saveDocument({ name, mime, data: toBase64(data) });
    return res.saved ? (res.name ?? name) : null;
  };

  handle(ctx, CH.exportConversation, schemas.exportConversation, async ({ id, format }) => {
    const conv = store.requireConversation(id);
    const text = format === 'markdown' ? exportConversationMarkdown(store, id) : exportConversationJson(store, id);
    return save(`${safeName(conv.title)}.${format === 'markdown' ? 'md' : 'json'}`, format === 'markdown' ? 'text/markdown' : 'application/json', new TextEncoder().encode(text));
  });

  handle(ctx, CH.copyConversation, schemas.copyConversation, async ({ id }) => {
    await NodalNative.copyText({ text: exportConversationMarkdown(store, id) });
  });

  handle(ctx, CH.exportAll, schemas.exportAll, async ({ passphrase }) => {
    const zip = exportAllZip(store, attachments);
    const date = new Date().toISOString().slice(0, 10);
    return passphrase
      ? save(`nodal-export-${date}.nodalx`, 'application/octet-stream', await sealExport(zip, passphrase))
      : save(`nodal-export-${date}.zip`, 'application/zip', zip);
  });

  let pending: { token: string; bytes: Uint8Array } | null = null;

  handle(ctx, CH.importFile, schemas.importFile, async ({ unlock }) => {
    if (unlock) {
      if (!pending || pending.token !== unlock.token) throw nodalError('invalid_request', 'Choose the file again.');
      const zip = await openSealedExport(pending.bytes, unlock.passphrase);
      if (!zip) throw nodalError('invalid_request', 'That passphrase does not open this export.');
      pending = null;
      return importBytes(store, attachments, zip, MAX_UNZIPPED_ON_PHONE);
    }
    // Android does not know .nodalx, so the picker offers every file and the content decides.
    const res = await NodalNative.openDocument({ mimes: ['application/zip', 'application/json', 'application/octet-stream', '*/*'] });
    if (res.cancelled || !res.data) return null;
    if ((res.size ?? 0) > MAX_IMPORT) throw nodalError('invalid_request', 'That file is too large to import.');
    const bytes = fromBase64(res.data);
    if (isSealedExport(bytes)) {
      pending = { token: crypto.randomUUID(), bytes };
      return { locked: true as const, token: pending.token };
    }
    pending = null;
    return importBytes(store, attachments, bytes, MAX_UNZIPPED_ON_PHONE);
  });

  handle(ctx, CH.attachmentAdd, schemas.attachmentAdd, ({ mime, data }) => attachments.add(mime, data));
  handle(ctx, CH.attachmentGet, schemas.attachmentGet, ({ sha256 }) => {
    const buf = attachments.read(sha256);
    if (!buf) return null;
    const row = store.db.prepare('SELECT mime FROM attachments WHERE sha256 = ? LIMIT 1').get(sha256) as { mime: string } | undefined;
    return { mime: row?.mime ?? 'image/png', data: new Uint8Array(buf) };
  });

  handle(ctx, CH.appInfo, schemas.none, (): AppInfo => info);

  // Android keeps the app's data private, so there is no folder to open. The log can be shared instead.
  handle(ctx, CH.appOpenDataFolder, schemas.none, () => {
    throw nodalError('blocked', 'Android keeps NODAL’s data private to the app. Use Export to take a copy.');
  });
  handle(ctx, CH.appOpenLogFolder, schemas.none, async () => {
    await NodalNative.shareText({ title: 'NODAL log', text: log.text() || 'The log is empty.' });
  });

  handle(ctx, CH.appCopyText, schemas.copyText, async ({ text }) => {
    await NodalNative.copyText({ text });
  });

  // Links from model output: http(s) only, and only after the user has seen the full URL.
  handle(ctx, CH.appOpenExternal, schemas.openExternal, async ({ url }) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw nodalError('invalid_request', 'That link is not a valid URL.');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw nodalError('blocked', `NODAL only opens http and https links, not "${parsed.protocol}".`);
    }
    // The WebView turns confirm() into a native Android dialog.
    if (!window.confirm(`Open this link in your browser?\n\n${parsed.toString()}\n\nSite: ${parsed.hostname}`)) return false;
    await NodalNative.openUrl({ url: parsed.toString() });
    return true;
  });
}

/**
 * Passphrase encryption is a desktop feature for now. On Android the chats are
 * always sealed with a key the Android Keystore holds, so the profile is never
 * "locked": status reports it open, and the switches explain why they are off.
 */
export function registerMobileVaultIpc(ctx: Pick<AppContext, 'trustedOrigins' | 'log'>): void {
  const status = (): VaultStatus => ({ enabled: false, unlocked: true, wipeAfter: 0, failures: 0 });
  const unavailable = () => {
    throw nodalError(
      'blocked',
      'Passphrase encryption is not available on Android yet. Your chats on this phone are already encrypted with a key kept in the Android Keystore.',
    );
  };
  handle(ctx, CH.vaultStatus, schemas.none, status);
  handle(ctx, CH.vaultUnlock, schemas.passphrase, () => ({ ok: true, wiped: false, remaining: null }));
  handle(ctx, CH.vaultEnable, schemas.passphrase, unavailable);
  handle(ctx, CH.vaultChange, schemas.passphraseChange, unavailable);
  handle(ctx, CH.vaultDisable, schemas.passphrase, unavailable);
  handle(ctx, CH.vaultSetWipe, schemas.vaultSetWipe, unavailable);
  handle(ctx, CH.vaultLock, schemas.none, () => {
    throw nodalError('invalid_request', 'Encryption is off, so there is nothing to lock.');
  });
}
