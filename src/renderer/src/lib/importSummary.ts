import type { ImportResult, Settings } from '@shared/types';

const SETTING_NAMES: Partial<Record<keyof Settings, string>> = {
  theme: 'theme',
  defaultSystemPrompt: 'default system prompt',
  defaultParams: 'default sampling settings',
  defaultExtensions: 'default provider options',
  firstByteTimeoutSec: 'response timeout',
  mathEnabled: 'math rendering',
  voiceInstructions: 'voice instructions',
};

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * One line saying what an import changed. Providers and settings that came
 * from the file are named, because they affect where requests go and what is
 * sent with them.
 */
export function importSummary(r: ImportResult): string {
  const parts = [`Imported ${plural(r.conversations, 'conversation')} and ${plural(r.messages, 'message')}${r.skipped ? `; ${r.skipped} skipped` : ''}.`];
  if (r.addedProviders.length) parts.push(`Added ${r.addedProviders.length === 1 ? 'provider' : 'providers'}: ${r.addedProviders.join(', ')}.`);
  const settings = r.addedSettings.map((k) => SETTING_NAMES[k]).filter((n): n is string => !!n);
  if (settings.length) parts.push(`Took from the file: ${settings.join(', ')}.`);
  return parts.join(' ');
}
