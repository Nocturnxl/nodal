/**
 * Type-checking only: shared main-process code names Electron's global
 * namespace in a few signatures. On Android that code runs against
 * electron-shim.ts, so these are opaque stand-ins.
 */
declare namespace Electron {
  type BrowserWindow = unknown;
}
