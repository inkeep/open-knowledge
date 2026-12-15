import { useRouter } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { urlNamesAnotherBrain } from '@/lib/doc-hash';
import { BrainSettingsOpenerContext, type OpenBrainSettings } from '@/settings/open-brain-settings';
import { openBrainSettingsSection } from './brain-settings-navigation';
import { shellBrainPath } from './shell-paths';

export function BrainSettingsDialogOpener({
  workspace,
  brain,
  children,
}: {
  readonly workspace: string;
  readonly brain: string;
  readonly children: ReactNode;
}) {
  const router = useRouter();
  const open: OpenBrainSettings = (section) => {
    if (urlNamesAnotherBrain(shellBrainPath(workspace, brain))) return;
    void openBrainSettingsSection(router, section);
  };
  return <BrainSettingsOpenerContext value={open}>{children}</BrainSettingsOpenerContext>;
}
