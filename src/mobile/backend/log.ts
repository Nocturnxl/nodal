import type { Logger } from '../../main/log';
import { redact } from '../../main/net/http';
import { NodalNative, fromBase64, toBase64 } from './native';

const MAX_LINES = 4000;
export const LOG_BLOB = 'nodal.log';

export interface MobileLogger extends Logger {
  text(): string;
  /** Picks up the lines saved by the previous run. */
  load(): Promise<void>;
  flush(): Promise<void>;
}

/**
 * The same metadata-only log as the desktop, kept as a ring of recent lines
 * and saved (sealed, like everything else) when the app goes to the
 * background. Every line passes through `redact`.
 */
export function createMobileLogger(): MobileLogger {
  const lines: string[] = [];
  let changed = false;

  const write = (level: string, msg: string, meta?: Record<string, unknown>) => {
    try {
      const line = redact(`${new Date().toISOString()} ${level} ${msg}${meta ? ' ' + JSON.stringify(meta) : ''}`);
      lines.push(line);
      if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
      changed = true;
      if (import.meta.env.DEV) console.log(line);
    } catch {
      /* logging must never break the app */
    }
  };

  return {
    info: (m, meta) => write('INFO', m, meta),
    warn: (m, meta) => write('WARN', m, meta),
    error: (m, meta) => write('ERROR', m, meta),
    text: () => lines.join('\n'),
    async load() {
      try {
        const { data } = await NodalNative.blobRead({ name: LOG_BLOB });
        if (!data) return;
        const before = new TextDecoder().decode(fromBase64(data)).split('\n').filter(Boolean);
        const room = MAX_LINES - lines.length;
        if (room > 0) lines.unshift(...before.slice(-room));
      } catch {
        /* start a fresh log */
      }
    },
    async flush() {
      if (!changed) return;
      changed = false;
      try {
        await NodalNative.blobWrite({ name: LOG_BLOB, data: toBase64(new TextEncoder().encode(lines.join('\n'))) });
      } catch {
        changed = true;
      }
    },
  };
}
