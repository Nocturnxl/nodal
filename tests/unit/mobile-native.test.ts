import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HttpEvent } from '../../src/mobile/backend/native';

// A stand-in for the Android plugin, so the web side's handling of it can be tested here.
const native = vi.hoisted(() => {
  const state = {
    keys: [] as { providerId: string; host: string; last4?: string }[],
    failNext: null as string | null,
    listener: null as ((e: HttpEvent) => void) | null,
    started: [] as string[],
    cancelled: [] as string[],
  };
  const maybeFail = async () => {
    if (state.failNext) {
      const msg = state.failNext;
      state.failNext = null;
      throw new Error(msg);
    }
  };
  const plugin = {
    keysList: async () => ({ available: true, keys: state.keys }),
    keysSet: vi.fn(maybeFail),
    keysClear: vi.fn(maybeFail),
    addListener: async (_: string, fn: (e: HttpEvent) => void) => {
      state.listener = fn;
      return { remove: async () => {} };
    },
    httpStart: async ({ id }: { id: string }) => {
      state.started.push(id);
      // Headers arrive, then the server goes quiet.
      setTimeout(() => state.listener?.({ id, kind: 'head', status: 200, headers: { 'content-type': 'application/json' } }), 0);
    },
    httpCancel: async ({ id }: { id: string }) => {
      state.cancelled.push(id);
    },
  };
  return { state, plugin };
});

vi.mock('../../src/mobile/backend/native', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/mobile/backend/native')>()),
  NodalNative: native.plugin,
}));

const { MobileKeyStore } = await import('../../src/mobile/backend/keystore');
const { createNativeFetch } = await import('../../src/mobile/backend/fetch');
const { Http, readBody } = await import('../../src/main/net/http');
const { nullLogger } = await import('../../src/main/log');

const store = { getProvider: (id: string) => (id === 'p1' ? { id } : undefined) } as never;

beforeEach(() => {
  native.state.keys = [];
  native.state.failNext = null;
  native.state.started = [];
  native.state.cancelled = [];
});

describe('Android key storage', () => {
  it('keeps showing a key whose removal failed, and says so', async () => {
    native.state.keys = [{ providerId: 'p1', host: 'api.example.com', last4: 'abcd' }];
    const keys = new MobileKeyStore(store, nullLogger);
    await keys.load();
    native.state.failNext = 'Could not remove the key: disk full';
    await expect(keys.clear('p1')).rejects.toThrow('Could not remove the key: disk full');
    expect(keys.status('p1')).toEqual({ present: true, last4: 'abcd' });
    await keys.clear('p1');
    expect(keys.status('p1')).toEqual({ present: false });
  });

  it('only shows a key as saved once the plugin has saved it', async () => {
    const keys = new MobileKeyStore(store, nullLogger);
    await keys.load();
    native.state.failNext = 'Could not save the key: disk full';
    await expect(keys.set('p1', 'sk-0123456789wxyz', 'https://api.example.com/v1')).rejects.toThrow('Could not save the key');
    expect(keys.status('p1')).toEqual({ present: false });
    await keys.set('p1', 'sk-0123456789wxyz', 'https://api.example.com/v1');
    expect(keys.status('p1')).toEqual({ present: true, last4: 'wxyz' });
  });

  it('removes a key left behind by a provider that no longer exists', async () => {
    native.state.keys = [
      { providerId: 'p1', host: 'api.example.com' },
      { providerId: 'gone', host: 'old.example.com' },
    ];
    native.plugin.keysClear.mockClear();
    const keys = new MobileKeyStore(store, nullLogger);
    await keys.load();
    expect(native.plugin.keysClear).toHaveBeenCalledWith({ providerId: 'gone' });
    expect(keys.status('gone')).toEqual({ present: false });
    expect(keys.status('p1').present).toBe(true);
  });
});

describe('Android requests', () => {
  it('cancels the native request when a body read times out', async () => {
    const http = new Http(createNativeFetch({ allowHost: () => true, ready: async () => {}, connectTimeoutMs: 1000 }), 'test');
    const res = await http.request('https://api.example.com/v1/models', { timeoutMs: 1000 });
    await expect(readBody(res, 30)).rejects.toThrow('stopped sending');
    await vi.waitFor(() => expect(native.state.cancelled).toEqual(native.state.started));
    expect(native.state.started).toHaveLength(1);
  });
});
