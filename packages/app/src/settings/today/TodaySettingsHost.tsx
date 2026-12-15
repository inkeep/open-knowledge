import { type ReactNode, useState } from 'react';
import { FilesToolbarActionContext } from '@/components/files-toolbar-action';
import { BrainSettingsOpenerContext } from '@/settings/open-brain-settings';
import { SettingsRoot } from '@/settings/root/settings-root';
import { BrainSettingsLink } from './BrainSettingsLink';
import { BrainSettingsPanel } from './BrainSettingsPanel';
import { openBrainSettingsPanel } from './brain-settings-panel-store';
import { windowSettingsPlace } from './connection';

export function TodaySettingsHost({ children }: { readonly children: ReactNode }) {
  const [place] = useState(windowSettingsPlace);
  return (
    <SettingsRoot place={place}>
      <BrainSettingsOpenerContext value={openBrainSettingsPanel}>
        <FilesToolbarActionContext value={<BrainSettingsLink />}>
          {children}
        </FilesToolbarActionContext>
        <BrainSettingsPanel />
      </BrainSettingsOpenerContext>
    </SettingsRoot>
  );
}
