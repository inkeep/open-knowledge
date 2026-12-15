import { useRouter } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { FilesToolbarActionContext } from '@/components/files-toolbar-action';
import { BrainSettingsOpenerContext, type OpenBrainSettings } from '@/settings/open-brain-settings';
import { BrainSettingsIconLink } from './BrainSettingsLink';
import { openBrainSettingsSection } from './brain-settings-navigation';
import { LOCAL_BRAIN_SETTINGS_LANDING } from './settings-sections';

export function LocalBrainSettingsOpener({ children }: { readonly children: ReactNode }) {
  const router = useRouter();
  const open: OpenBrainSettings = (section) => {
    void openBrainSettingsSection(router, section);
  };
  return (
    <BrainSettingsOpenerContext value={open}>
      <FilesToolbarActionContext
        value={<BrainSettingsIconLink section={LOCAL_BRAIN_SETTINGS_LANDING} />}
      >
        {children}
      </FilesToolbarActionContext>
    </BrainSettingsOpenerContext>
  );
}
