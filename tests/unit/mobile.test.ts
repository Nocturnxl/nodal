import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Db } from '../../src/main/db';
import { MIGRATIONS } from '../../src/main/db/schema';
import { Store } from '../../src/main/db/store';
import { openSealedExport as desktopOpen, sealExport as desktopSeal } from '../../src/main/secrets/vault';
import { openSealedExport as mobileOpen, sealExport as mobileSeal } from '../../src/mobile/backend/sealed';
import { migrate, openMobileDb } from '../../src/mobile/backend/sqlite';
import { mockProvider } from './helpers';

// The Android build runs the desktop Store on SQLite compiled to WebAssembly.
// These tests run the same pieces in Node.

type Sqlite3 = Awaited<ReturnType<typeof sqlite3InitModule>>;
let sqlite3: Sqlite3;

beforeAll(async () => {
  sqlite3 = await sqlite3InitModule();
});

function freshStore(image: Uint8Array | null = null) {
  const db = openMobileDb(sqlite3, image);
  migrate(db, MIGRATIONS);
  return { db, store: new Store(db as unknown as Db) };
}

describe('mobile database', () => {
  it('runs the migrations and the Store on sqlite-wasm', () => {
    const { db, store } = freshStore();
    expect(db.pragma('user_version', { simple: true })).toBe(Math.max(...MIGRATIONS.map((m) => m.version)));
    const provider = store.saveProvider(mockProvider('https://api.example.com/v1'));
    const conv = store.createConversation({ providerId: provider.id, modelId: 'm1', title: 'Garden plans' });
    const user = store.insertMessage({ id: 'u1', conversationId: conv.id, parentId: null, role: 'user', content: [{ type: 'text', text: 'Which tomatoes grow best in shade?' }], providerId: null, modelId: null, status: 'complete' } as never);
    store.insertMessage({ id: 'a1', conversationId: conv.id, parentId: user.id, role: 'assistant', content: [{ type: 'text', text: 'Cherry varieties cope best.' }], providerId: provider.id, modelId: 'm1', status: 'complete' } as never);
    expect(store.listMessages(conv.id).map((m) => m.id)).toEqual(['u1', 'a1']);
    expect(store.pathTo('a1').map((m) => m.id)).toEqual(['u1', 'a1']);
  });

  it('finds messages with full-text search (FTS5)', () => {
    const { store } = freshStore();
    const provider = store.saveProvider(mockProvider('https://api.example.com/v1'));
    const a = store.createConversation({ providerId: provider.id, modelId: 'm1', title: 'One' });
    const b = store.createConversation({ providerId: provider.id, modelId: 'm1', title: 'Two' });
    store.insertMessage({ id: 'x', conversationId: a.id, parentId: null, role: 'user', content: [{ type: 'text', text: 'pomegranate molasses' }], providerId: null, modelId: null, status: 'complete' } as never);
    store.insertMessage({ id: 'y', conversationId: b.id, parentId: null, role: 'user', content: [{ type: 'text', text: 'nothing relevant' }], providerId: null, modelId: null, status: 'complete' } as never);
    expect(store.listConversations({ search: 'pomegranate' }).map((c) => c.id)).toEqual([a.id]);
  });

  it('survives a save and reload through the file image', () => {
    const first = freshStore();
    const provider = first.store.saveProvider(mockProvider('https://api.example.com/v1'));
    const conv = first.store.createConversation({ providerId: provider.id, modelId: 'm1', title: 'Kept' });
    const image = first.db.serialize();
    first.db.close();

    const second = freshStore(image);
    expect(second.store.getConversation(conv.id)?.title).toBe('Kept');
    expect(second.store.getProvider(provider.id)?.baseUrl).toBe('https://api.example.com/v1');
  });

  it('rolls a failed transaction back, including a nested one', () => {
    const { db, store } = freshStore();
    const provider = store.saveProvider(mockProvider('https://api.example.com/v1'));
    const outer = db.transaction(() => {
      store.createConversation({ providerId: provider.id, modelId: 'm1', title: 'Gone' });
      db.transaction(() => store.createConversation({ providerId: provider.id, modelId: 'm1', title: 'Also gone' }))();
      throw new Error('stop');
    });
    expect(() => outer()).toThrow('stop');
    expect(store.listConversations()).toHaveLength(0);
  });

  it('binds named parameters the way better-sqlite3 does', () => {
    const { db } = freshStore();
    db.exec('CREATE TABLE t (a TEXT, b INTEGER)');
    db.prepare('INSERT INTO t (a, b) VALUES (@a, :b)').run({ a: 'x', b: 2 });
    expect(db.prepare('SELECT a, b FROM t WHERE b = $b').get({ b: 2 })).toEqual({ a: 'x', b: 2 });
    expect(() => db.prepare('INSERT INTO t (a) VALUES (?)').run(undefined as never)).toThrow(/undefined/);
  });
});

describe('encrypted exports', () => {
  const cheap = { N: 1 << 10, r: 8, p: 1 };
  const data = new TextEncoder().encode('PK fake zip bytes for the test');

  it('opens on desktop what the phone sealed', async () => {
    const sealed = await mobileSeal(data, 'correct horse', cheap);
    const opened = await desktopOpen(sealed, 'correct horse');
    expect(opened && new Uint8Array(opened)).toEqual(data);
  });

  it('opens on the phone what desktop sealed', async () => {
    const sealed = await desktopSeal(data, 'correct horse', cheap);
    expect(await mobileOpen(sealed, 'correct horse')).toEqual(data);
    expect(await mobileOpen(sealed, 'wrong passphrase')).toBeNull();
  });
});
