import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { CH } from '@shared/api';
import type { AppInfo, ChatEventBatch } from '@shared/types';
import type { AttachmentStore } from '../../main/attachments';
import { StreamManager } from '../../main/chat/streams';
import type { Db } from '../../main/db';
import { MIGRATIONS } from '../../main/db/schema';
import { Store } from '../../main/db/store';
import { registerChatIpc } from '../../main/ipc/chat';
import { registerProviderIpc } from '../../main/ipc/providers';
import type { AppContext } from '../../main/ipc/register';
import { registerVoiceIpc } from '../../main/ipc/voice';
import { ModelService } from '../../main/models';
import { DEFAULT_TIMEOUTS, Http, type Timeouts } from '../../main/net/http';
import type { KeyStore } from '../../main/secrets/keystore';
import { MobileAttachmentStore } from './attachments';
import { MOBILE_ORIGIN, sendToWindow } from './electron-shim';
import { createNativeFetch } from './fetch';
import { registerMobileDataIpc, registerMobileVaultIpc } from './ipc';
import { MobileKeyStore } from './keystore';
import { createMobileLogger } from './log';
import { NodalNative } from './native';
import { Persister } from './persist';
import { migrate, openMobileDb } from './sqlite';

declare const __NODAL_VERSION__: string;

/**
 * The Android counterpart of src/main/index.ts: opens the database, wires the
 * desktop's StreamManager, ModelService and IPC handlers to the Android
 * implementations of storage, keys and networking, and registers everything
 * before the interface asks for anything.
 */
export async function bootBackend(): Promise<void> {
  const log = createMobileLogger();
  await log.load();
  const trustedOrigins = [MOBILE_ORIGIN];

  window.addEventListener('unhandledrejection', (e) => {
    log.error('unhandled rejection', { message: e.reason instanceof Error ? e.reason.message : String(e.reason) });
  });
  window.addEventListener('error', (e) => {
    log.error('uncaught exception', { message: e.message });
  });

  // The vault channels answer even if the database fails to open, as on the desktop.
  registerMobileVaultIpc({ trustedOrigins, log });

  const sqlite3 = await sqlite3InitModule();
  let persister: Persister | null = null;
  const image = await Persister.load();
  const mdb = openMobileDb(sqlite3, image, () => persister?.markDirty());
  persister = new Persister(() => mdb.serialize(), log);
  const before = mdb.pragma('user_version', { simple: true }) as number;
  const version = migrate(mdb, MIGRATIONS);
  if (version !== before) {
    log.info('database migrated', { from: before, to: version });
    await persister.flush();
  }

  // The desktop Store, unchanged, over the WebAssembly database.
  const store = new Store(mdb as unknown as Db);
  const interrupted = store.markInterrupted();
  if (interrupted) log.info('marked interrupted replies', { count: interrupted });

  const keys = new MobileKeyStore(store, log);
  await keys.load();
  const attachments = new MobileAttachmentStore(log);
  await attachments.load();
  const orphans = attachments.gc(store.attachmentHashesInUse(), 24 * 60 * 60 * 1000);
  if (orphans) log.info('removed unreferenced attachments', { count: orphans });

  const native = await NodalNative.appInfo();
  const fetchImpl = createNativeFetch({
    // The egress allowlist: only hosts of configured providers.
    allowHost: (host) =>
      store.listProviders().some((p) => {
        try {
          return new URL(p.baseUrl).host === host;
        } catch {
          return false;
        }
      }),
    ready: () => keys.settled(),
    connectTimeoutMs: DEFAULT_TIMEOUTS.connectMs,
  });
  const http = new Http(fetchImpl, `NODAL/${__NODAL_VERSION__} (Android)`);
  const timeouts = (): Timeouts => ({ ...DEFAULT_TIMEOUTS, firstByteMs: store.getSettings().firstByteTimeoutSec * 1000 });

  const asAttachments = attachments as unknown as AttachmentStore;
  const asKeys = keys as unknown as KeyStore;
  const streams = new StreamManager({
    store,
    keys,
    http,
    attachments: asAttachments,
    log,
    timeouts,
    emit: (batch: ChatEventBatch) => sendToWindow(CH.chatEvent, batch),
  });

  const ctx: AppContext = {
    store,
    keys: asKeys,
    attachments: asAttachments,
    streams,
    models: new ModelService(store, asKeys, http, timeouts),
    log,
    paths: { userData: 'App-private storage', logs: 'Settings → About → Share log' },
    trustedOrigins,
    window: () => null,
    // The proxy and update check are desktop settings; Android uses the system's network settings.
    applyNetworkSettings: () => {},
  };

  const chromeVersion = /Chrome\/([\d.]+)/.exec(navigator.userAgent)?.[1] ?? native.webview;
  const info: AppInfo = {
    name: 'NODAL',
    version: __NODAL_VERSION__,
    electron: `Android app ${native.version} (build ${native.build})`,
    chrome: chromeVersion,
    node: 'not used on Android',
    platform: `Android (API ${native.sdk}) · ${native.device}`,
    userDataPath: ctx.paths.userData,
    logPath: ctx.paths.logs,
    packaged: import.meta.env.PROD,
  };

  registerProviderIpc(ctx);
  registerChatIpc(ctx);
  registerVoiceIpc(ctx);
  registerMobileDataIpc(ctx, log, info);

  // Leaving the app (home, switching apps, locking the phone) saves everything at once.
  // Android may end a background app without warning, so this is the save that matters.
  const saveAll = () => {
    void persister?.flush();
    void log.flush();
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') saveAll();
  });
  document.addEventListener('pause', saveAll);
  window.addEventListener('pagehide', saveAll);

  log.info('started', { version: __NODAL_VERSION__, android: native.sdk, webview: chromeVersion });
}
