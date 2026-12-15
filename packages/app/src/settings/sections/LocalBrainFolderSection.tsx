import { Trans, useLingui } from '@lingui/react/macro';
import { revealInFileManagerLabel } from '@/lib/platform-labels';
import { useBrain } from '@/lib/use-brain';
import { SettingsActionGroup } from '@/settings/kit/settings-action-row';
import {
  SettingsSectionLayout,
  SettingsSectionStack,
} from '@/settings/kit/settings-section-layout';
import { BrainFolderSyncPlaceholder } from './BrainSectionPlaceholders';
import { FolderPathRow } from './FolderLinkRow';
import { LocalFolderSyncSection } from './LocalFolderSyncSection';

export function LocalBrainFolderSection() {
  const { t } = useLingui();
  const brain = useBrain();
  const bridge = window.okDesktop;
  if (bridge === undefined) return <LocalFolderSyncSection />;
  return (
    <SettingsSectionStack>
      <SettingsSectionLayout
        entry="folderSync.folder"
        searchUnit="whole"
        hideTitle
        description={<Trans>This brain is kept as files in this folder on this device.</Trans>}
      >
        {brain === null ? (
          <BrainFolderSyncPlaceholder />
        ) : (
          <SettingsActionGroup>
            <FolderPathRow
              folder={brain.contentDir}
              open={{
                label: revealInFileManagerLabel(bridge.platform, t),
                run: () => void bridge.shell.showItemInFolder(brain.contentDir),
              }}
            />
          </SettingsActionGroup>
        )}
        <LocalFolderSyncSection />
      </SettingsSectionLayout>
    </SettingsSectionStack>
  );
}
