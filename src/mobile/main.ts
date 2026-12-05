import { App as CapApp } from '@capacitor/app';
import { bootBackend } from './backend/boot';

// Shared code written for Node uses setImmediate; the WebView has setTimeout.
(globalThis as { setImmediate?: unknown }).setImmediate ??= (fn: (...a: unknown[]) => void, ...args: unknown[]) => setTimeout(fn, 0, ...args);

function showFatal(message: string): void {
  const root = document.getElementById('root')!;
  root.replaceChildren();
  const box = document.createElement('div');
  box.className = 'fatal';
  const h = document.createElement('h1');
  h.textContent = 'NODAL cannot start';
  const p = document.createElement('p');
  p.textContent = message;
  box.append(h, p);
  root.append(box);
}

/**
 * Android's back button: close whatever is on top (a dialog, the menu, the
 * inspector), and only leave the app when nothing is open.
 */
function handleBackButton(): void {
  void CapApp.addListener('backButton', () => {
    if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]')) {
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return;
    }
    if (window.dispatchEvent(new CustomEvent('nodal:back', { cancelable: true }))) void CapApp.minimizeApp();
  });
}

async function start(): Promise<void> {
  try {
    await bootBackend();
  } catch (e) {
    showFatal(e instanceof Error ? e.message : String(e));
    return;
  }
  // The preload bridge puts window.nodal in place; the interface reads it as it loads, so it comes after.
  await import('../preload/index');
  const { render } = await import('./render');
  render();
  handleBackButton();
}

void start();
