import { t } from '@lingui/core/macro';
import type { SettingsNoticePlace } from '@/lib/data/settings-write-notice';

const listeners = new Set<() => void>();

export function requestFilesSectionReveal(): void {
  for (const listener of listeners) listener();
}

export function subscribeToFilesSectionReveal(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function filesSettingNotice(setting: string): SettingsNoticePlace {
  return {
    setting,
    location: t`Files`,
    open: requestFilesSectionReveal,
    completionNotice: 'failure-only',
  };
}
