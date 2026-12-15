import { useSyncExternalStore } from 'react';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import type { BrainSettingsSection } from '@/settings/open-brain-settings';

export interface BrainSettingsPanelState {
  readonly open: boolean;
  readonly landing: BrainSettingsSection | null;
}

const CLOSED: BrainSettingsPanelState = { open: false, landing: null };

let panel = CLOSED;
const listeners = new Set<() => void>();

function setPanel(next: BrainSettingsPanelState): void {
  if (next.open === panel.open && next.landing === panel.landing) return;
  panel = next;
  for (const listener of listeners) listener();
}

export function openBrainSettingsPanel(landing: BrainSettingsSection | null = null): void {
  setPanel({ open: true, landing });
}

export function closeBrainSettingsPanel(): void {
  setPanel(CLOSED);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useBrainSettingsPanel(): BrainSettingsPanelState {
  return useSyncExternalStore(
    subscribe,
    () => panel,
    () => CLOSED,
  );
}

registerBrainScopeReset(closeBrainSettingsPanel);
