import { createContext, use } from 'react';
import type { BrainScreenSectionId } from '@/cloud-web/settings-sections';

export type BrainSettingsSection = BrainScreenSectionId;

export type OpenBrainSettings = (section: BrainSettingsSection) => void;

export const BrainSettingsOpenerContext = createContext<OpenBrainSettings | null>(null);

export function useOpenBrainSettings(): OpenBrainSettings {
  const open = use(BrainSettingsOpenerContext);
  if (open === null)
    throw new Error("A brain's settings are opened inside a host that shows them.");
  return open;
}
