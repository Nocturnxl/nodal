// Opens the Android build (out/mobile) in a phone-sized Electron window, with
// preload.cjs standing in for the app's native side. Used by
// `node scripts/screenshots.mjs --android` to take the Android screenshots; it
// is not part of the app.
const { app, BrowserWindow, net, protocol } = require('electron');
const { join, normalize, sep } = require('node:path');
const { pathToFileURL } = require('node:url');

const root = join(__dirname, '../../out/mobile');
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
if (process.getuid?.() === 0) app.commandLine.appendSwitch('no-sandbox');

app.whenReady().then(() => {
  protocol.handle('app', (req) => {
    const file = normalize(join(root, decodeURIComponent(new URL(req.url).pathname)));
    if (!file.startsWith(root + sep)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });
  const win = new BrowserWindow({
    width: Number(process.env.NODAL_PREVIEW_WIDTH ?? 412),
    height: Number(process.env.NODAL_PREVIEW_HEIGHT ?? 892),
    useContentSize: true,
    webPreferences: { preload: join(__dirname, 'preload.cjs'), contextIsolation: false, sandbox: false },
  });
  // A phone's WebView draws thin overlay scrollbars that fade out, not the
  // desktop ones, so the preview leaves them out.
  win.webContents.on('dom-ready', () => void win.webContents.insertCSS('* { scrollbar-width: none !important; }'));
  void win.loadURL('app://nodal/index.html');
});
app.on('window-all-closed', () => app.quit());
