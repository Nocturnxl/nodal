import type { FetchLike } from '../../main/net/http';
import { NodalNative, fromBase64, toBase64, type HttpEvent } from './native';

/**
 * A `fetch` for provider traffic that goes through the Android plugin instead
 * of the WebView. The WebView's own network access stays shut (its content
 * security policy allows only the app's files), provider servers need no CORS
 * headers, and the plugin is where a key reference becomes the real key.
 *
 * It returns a standard Response with a streaming body, so Http, readSse and
 * the adapters run exactly as they do on the desktop.
 */

interface Pending {
  onHead(e: HttpEvent): void;
  onData(bytes: Uint8Array): void;
  onEnd(): void;
  onError(e: HttpEvent): void;
}

const pending = new Map<string, Pending>();
let listening: Promise<unknown> | null = null;

function listen(): Promise<unknown> {
  listening ??= NodalNative.addListener('http', (e) => {
    const p = pending.get(e.id);
    if (!p) return;
    if (e.kind === 'head') p.onHead(e);
    else if (e.kind === 'data' && e.data) p.onData(fromBase64(e.data));
    else if (e.kind === 'end') p.onEnd();
    else if (e.kind === 'error') p.onError(e);
  });
  return listening;
}

const NULL_BODY = new Set([101, 103, 204, 205, 304]);

function abortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError');
}

async function bodyBytes(body: BodyInit | null | undefined): Promise<Uint8Array | undefined> {
  if (body == null) return undefined;
  if (typeof body === 'string') return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  throw new TypeError('Unsupported request body.');
}

function plainHeaders(h: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(h).forEach((v, k) => (out[k] = v));
  return out;
}

export interface NativeFetchOptions {
  /** Only hosts that belong to a configured provider may be contacted (the desktop's egress allowlist). */
  allowHost(host: string): boolean;
  /** Waits for key writes still on their way to the plugin, so a request never races its own key. */
  ready(): Promise<void>;
  /** Budget for the connection; the caller enforces its own header and body timers on top. */
  connectTimeoutMs: number;
}

export function createNativeFetch(opts: NativeFetchOptions): FetchLike {
  return async (url, init) => {
    const u = new URL(url);
    if (!opts.allowHost(u.host)) throw new TypeError('Blocked: not a configured provider host.');
    if (init.signal?.aborted) throw abortError();
    await listen();
    await opts.ready();

    const id = crypto.randomUUID();
    const body = await bodyBytes(init.body);
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let settled = false;

    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
      cancel() {
        pending.delete(id);
        void NodalNative.httpCancel({ id }).catch(() => {});
      },
    });

    return await new Promise<Response>((resolve, reject) => {
      const finish = () => {
        pending.delete(id);
        init.signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        void NodalNative.httpCancel({ id }).catch(() => {});
        if (!settled) {
          settled = true;
          reject(abortError());
        } else {
          try {
            controller.error(abortError());
          } catch {
            /* already closed */
          }
        }
        finish();
      };
      init.signal?.addEventListener('abort', onAbort, { once: true });

      pending.set(id, {
        onHead(e) {
          if (settled) return;
          settled = true;
          const status = e.status ?? 0;
          if (status >= 300 && status < 400) {
            // The desktop sends redirect: 'error'. A provider that redirects is refused, not followed.
            void NodalNative.httpCancel({ id }).catch(() => {});
            finish();
            reject(new TypeError('The server answered with a redirect, which NODAL does not follow.'));
            return;
          }
          const headers = new Headers(e.headers ?? {});
          if (NULL_BODY.has(status) || status < 200 || status > 599) {
            void NodalNative.httpCancel({ id }).catch(() => {});
            finish();
            resolve(new Response(null, { status: status < 200 || status > 599 ? 502 : status, headers }));
            return;
          }
          resolve(new Response(stream, { status, headers }));
        },
        onData(bytes) {
          try {
            controller.enqueue(bytes);
          } catch {
            /* the reader went away */
          }
        },
        onEnd() {
          try {
            controller.close();
          } catch {
            /* already closed */
          }
          finish();
        },
        onError(e) {
          const err = e.code === 'cancelled' ? abortError() : new TypeError(e.message || 'Network request failed.');
          if (!settled) {
            settled = true;
            reject(err);
          } else {
            try {
              controller.error(err);
            } catch {
              /* already closed */
            }
          }
          finish();
        },
      });

      NodalNative.httpStart({
        id,
        url: u.toString(),
        method: init.method ?? 'GET',
        headers: plainHeaders(init.headers),
        body: body ? toBase64(body) : undefined,
        timeoutMs: opts.connectTimeoutMs,
      }).catch((e: unknown) => {
        if (settled) return;
        settled = true;
        finish();
        reject(new TypeError(e instanceof Error ? e.message : String(e)));
      });
    });
  };
}
