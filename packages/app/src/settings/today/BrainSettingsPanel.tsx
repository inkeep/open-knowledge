import { Trans, useLingui } from '@lingui/react/macro';
import { type ReactNode, type Ref, useId, useRef } from 'react';
import { ShellDirection } from '@/cloud-web/ShellDirection';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { useBrowserBrainName } from '@/lib/brain-capabilities';
import { useContentTrashRetentionDays, useDeleteUndo } from '@/lib/content-trash';
import { useFolderSync } from '@/lib/folder-sync-store';
import { folderSyncFollowsGit } from '@/lib/folder-sync-switch';
import { SettingsSectionStack } from '@/settings/kit/settings-section-layout';
import type { SettingsSectionProblem } from '@/settings/sections/BrainGeneralSection';
import { BrainPreferencesSection } from '@/settings/sections/BrainPreferencesSection';
import { BrainTrashSection } from '@/settings/sections/BrainTrashSection';
import { LocalFolderSyncSection } from '@/settings/sections/LocalFolderSyncSection';
import {
  closeBrainSettingsPanel,
  openBrainSettingsPanel,
  useBrainSettingsPanel,
} from './brain-settings-panel-store';

function SectionUnavailable({ retry }: SettingsSectionProblem) {
  return (
    <div className="flex flex-col items-start gap-2 text-sm">
      <p role="alert">
        <Trans>This section couldn't be loaded.</Trans>
      </p>
      <Button size="sm" variant="outline-mono" onClick={retry}>
        <Trans>Try again</Trans>
      </Button>
    </div>
  );
}

function PanelSection({
  heading,
  headingRef,
  children,
}: {
  readonly heading: ReactNode;
  readonly headingRef?: Ref<HTMLHeadingElement>;
  readonly children: ReactNode;
}) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-6">
      <h2
        id={headingId}
        ref={headingRef}
        tabIndex={-1}
        className="font-heading text-base font-medium outline-none"
      >
        {heading}
      </h2>
      {children}
    </section>
  );
}

export function BrainSettingsPanel() {
  const { t } = useLingui();
  const { open, landing } = useBrainSettingsPanel();
  const browserBrainName = useBrowserBrainName();
  const trashRetentionDays = useContentTrashRetentionDays();
  const deleteUndo = useDeleteUndo();
  const trashHeading = useRef<HTMLHeadingElement>(null);
  const folderSyncHeading = useRef<HTMLHeadingElement>(null);
  const brainName = browserBrainName ?? t`this brain`;
  const keepsTrash = trashRetentionDays !== undefined || deleteUndo;
  const syncsWithGit = folderSyncFollowsGit(useFolderSync());
  const unavailable = (problem: SettingsSectionProblem) => <SectionUnavailable {...problem} />;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) closeBrainSettingsPanel();
      }}
    >
      <DialogContent
        className="sm:max-w-2xl"
        initialFocus={
          landing === 'trash'
            ? trashHeading
            : landing === 'folder-sync'
              ? folderSyncHeading
              : undefined
        }
      >
        <ShellDirection>
          <DialogHeader>
            <DialogTitle>
              <Trans>Brain settings</Trans>
            </DialogTitle>
          </DialogHeader>
          <DialogBody>
            <SettingsSectionStack>
              <PanelSection heading={<Trans>Files and links</Trans>}>
                <BrainPreferencesSection
                  location={brainName}
                  open={() => openBrainSettingsPanel('preferences')}
                  unavailable={unavailable}
                />
              </PanelSection>
              {keepsTrash ? (
                <PanelSection heading={<Trans>Trash</Trans>} headingRef={trashHeading}>
                  <BrainTrashSection unavailable={unavailable} />
                </PanelSection>
              ) : null}
              {syncsWithGit ? (
                <PanelSection heading={<Trans>Folder sync</Trans>} headingRef={folderSyncHeading}>
                  <LocalFolderSyncSection />
                </PanelSection>
              ) : null}
            </SettingsSectionStack>
          </DialogBody>
        </ShellDirection>
      </DialogContent>
    </Dialog>
  );
}
