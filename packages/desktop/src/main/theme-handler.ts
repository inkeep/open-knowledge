import type { OkThemeSource } from '../shared/bridge-contract.ts';
import { getLogger } from './desktop-logger.ts';

export type ThemeSourceTrigger = 'startup' | 'settings';

export type ThemeSourceRecord = {
  readonly event: 'theme-source-set';
  readonly source: OkThemeSource;
  readonly prevSource: OkThemeSource;
  readonly trigger: ThemeSourceTrigger;
  readonly senderWindowId: null;
};

export function emitThemeSourceRecord(record: ThemeSourceRecord): void {
  console.warn(JSON.stringify(record));
  getLogger('theme').info(record, record.event);
}

interface ApplyThemeSourceDeps {
  getThemeSource: () => OkThemeSource;
  setThemeSource: (source: OkThemeSource) => void;
  emit: (record: ThemeSourceRecord) => void;
}

export function applyThemeSource(
  deps: ApplyThemeSourceDeps,
  source: OkThemeSource,
  trigger: ThemeSourceTrigger,
): void {
  const prevSource = deps.getThemeSource();
  deps.setThemeSource(source);
  deps.emit({ event: 'theme-source-set', source, prevSource, trigger, senderWindowId: null });
}
