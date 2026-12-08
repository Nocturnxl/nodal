import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'app.nodal',
  appName: 'NODAL',
  webDir: 'out/mobile',
  // Capacitor's default logs every plugin call with its arguments in debug
  // builds, and keysSet's arguments include the API key. NODAL has its own log.
  loggingBehavior: 'none',
  android: {
    // The WebView only loads the app's own files; providers are reached through the native plugin.
    allowMixedContent: false,
    captureInput: false,
    webContentsDebuggingEnabled: false,
  },
  plugins: {
    // The HTTP requests to providers go through NodalNative, not Capacitor's fetch patch.
    CapacitorHttp: { enabled: false },
    CapacitorCookies: { enabled: false },
  },
};

export default config;
