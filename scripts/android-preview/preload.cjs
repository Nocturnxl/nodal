// Stands in for NODAL's Android plugin (NodalNative) so the Android build can
// run in a desktop window for screenshots. Stored data goes to the folder in
// NODAL_PREVIEW_DATA, so it survives a reload. Keys are kept in memory only
// and, like the real plugin, are put into a request only for the host they
// were saved for.
const fs = require('node:fs');
const http = require('node:http');
const { join } = require('node:path');

const dir = process.env.NODAL_PREVIEW_DATA;
if (!dir) throw new Error('Set NODAL_PREVIEW_DATA to a folder for the preview data.');
fs.mkdirSync(join(dir, 'blobs'), { recursive: true });
const blobFile = (name) => join(dir, 'blobs', encodeURIComponent(name));
const keyFile = join(dir, 'keys.json');
const keys = new Map(fs.existsSync(keyFile) ? JSON.parse(fs.readFileSync(keyFile, 'utf8')) : []);
const saveKeys = () => fs.writeFileSync(keyFile, JSON.stringify([...keys]));
const listeners = new Map();
const requests = new Map();
let seq = 0;
const emit = (event, data) => {
  for (const fn of (listeners.get(event) ?? new Map()).values()) fn(data);
};

const impl = {
  NodalNative: {
    async keysList() {
      return { available: true, keys: [...keys].map(([providerId, k]) => ({ providerId, host: k.host, last4: k.last4 })) };
    },
    async keysSet({ providerId, host, key }) {
      keys.set(providerId, { host, key, last4: key.length >= 12 ? key.slice(-4) : undefined });
      saveKeys();
    },
    async keysClear({ providerId }) {
      keys.delete(providerId);
      saveKeys();
    },
    async blobRead({ name }) {
      return { data: fs.existsSync(blobFile(name)) ? fs.readFileSync(blobFile(name), 'utf8') : null };
    },
    async blobWrite({ name, data }) {
      fs.writeFileSync(blobFile(name), data);
    },
    async blobDelete({ name }) {
      fs.rmSync(blobFile(name), { force: true });
    },
    async blobList({ prefix }) {
      return {
        items: fs
          .readdirSync(join(dir, 'blobs'))
          .map(decodeURIComponent)
          .filter((n) => n.startsWith(prefix))
          .map((name) => ({ name, mtime: fs.statSync(blobFile(name)).mtimeMs })),
      };
    },
    async httpStart({ id, url, method, headers, body }) {
      const u = new URL(url);
      if (u.protocol !== 'http:') throw new Error('The preview only reaches local demo servers.');
      for (const [name, value] of Object.entries(headers)) {
        const m = /nodal-key-ref:([A-Za-z0-9._:-]+)/.exec(value);
        if (!m) continue;
        const k = keys.get(m[1]);
        if (!k || k.host !== u.host) return void setTimeout(() => emit('http', { id, kind: 'error', code: 'blocked', message: 'The key was saved for another host.' }));
        headers[name] = value.replace(m[0], k.key);
      }
      const req = http.request(url, { method, headers }, (res) => {
        const h = {};
        for (const [k, v] of Object.entries(res.headers)) h[k] = Array.isArray(v) ? v.join(', ') : String(v);
        emit('http', { id, kind: 'head', status: res.statusCode, headers: h });
        res.on('data', (c) => emit('http', { id, kind: 'data', data: Buffer.from(c).toString('base64') }));
        res.on('end', () => {
          requests.delete(id);
          emit('http', { id, kind: 'end' });
        });
      });
      req.on('error', (e) => {
        requests.delete(id);
        emit('http', { id, kind: 'error', code: req.cancelled ? 'cancelled' : 'network', message: String(e) });
      });
      requests.set(id, req);
      if (body) req.write(Buffer.from(body, 'base64'));
      req.end();
    },
    async httpCancel({ id }) {
      const req = requests.get(id);
      if (req) {
        req.cancelled = true;
        req.destroy();
      }
    },
    async saveDocument({ name }) {
      return { saved: true, name };
    },
    async openDocument() {
      return { cancelled: true };
    },
    async openUrl() {},
    async shareText() {},
    // Kept on the page so a test can read what was copied.
    async copyText({ text }) {
      window.__previewClipboard = text;
    },
    async appInfo() {
      return { version: require('../../package.json').version, build: '1', sdk: 36, device: 'Preview', webview: process.versions.chrome };
    },
  },
  App: { async minimizeApp() {}, async exitApp() {} },
};

window.Capacitor = {
  PluginHeaders: Object.entries(impl).map(([name, methods]) => ({
    name,
    methods: [...Object.keys(methods).map((m) => ({ name: m, rtype: 'promise' })), { name: 'addListener', rtype: 'callback' }, { name: 'removeListener', rtype: 'promise' }],
  })),
  nativePromise(plugin, method, options) {
    if (method === 'removeListener') {
      listeners.get(options.eventName)?.delete(options.callbackId);
      return Promise.resolve();
    }
    const fn = impl[plugin]?.[method];
    return fn ? Promise.resolve().then(() => fn(options ?? {})) : Promise.reject(new Error(`${plugin}.${method} is not in the preview`));
  },
  nativeCallback(plugin, method, options, callback) {
    const id = `${plugin}-${++seq}`;
    if (!listeners.has(options.eventName)) listeners.set(options.eventName, new Map());
    listeners.get(options.eventName).set(id, callback);
    return id;
  },
};
