import type { LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { Copy, ExternalLink, FolderOpen, SettingsIcon, Trash2 } from 'lucide-react';
import { renderEntityName } from '@/components/entity-name';
import type { BrainCardMenu, BrainCardMenuItem } from '@/components/home/BrainCard';
import { copyFullPathWithToast } from '@/lib/copy-text-with-toast';
import { revealInFileManagerLabel } from '@/lib/platform-labels';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';
import { mayOpenInNewWindow } from './new-window-gesture';
import { brainAvailabilityShape } from './this-mac-brain-availability';
import type { ThisMacBrainMenuActions } from './this-mac-home-inputs';

export function useThisMacBrainMenu({
  openBrainSettings,
  deleteMissingBrain,
  revealBrainFolder,
  openInNewWindow,
  platform,
}: ThisMacBrainMenuActions) {
  const { t } = useLingui();
  return (brain: LocalListedBrain): BrainCardMenu => {
    const { id: brainId, name, folder, availability } = brain;
    const folderMissing = brainAvailabilityShape(availability).badge === 'not-found';
    const copyPath: BrainCardMenuItem[] =
      folder === null
        ? []
        : [
            {
              label: t`Copy path`,
              icon: <Copy aria-hidden="true" className="text-muted-foreground" />,
              onSelect: () => copyFullPathWithToast(folder),
            },
          ];
    const openInNewWindowItem: BrainCardMenuItem[] =
      openInNewWindow === undefined || !mayOpenInNewWindow(brain)
        ? []
        : [
            {
              label: t`Open in New Window`,
              icon: (
                <ExternalLink
                  aria-hidden="true"
                  className="text-muted-foreground rtl:-scale-x-100"
                />
              ),
              onSelect: () => openInNewWindow(brainId),
            },
          ];
    const settingsItem: BrainCardMenuItem = {
      label: t`Settings`,
      icon: <SettingsIcon aria-hidden="true" className="text-muted-foreground" />,
      onSelect: () => openBrainSettings(brainId),
    };
    const revealItem: BrainCardMenuItem[] =
      folder === null || revealBrainFolder === undefined
        ? []
        : [
            {
              label: revealInFileManagerLabel(platform),
              icon: <FolderOpen aria-hidden="true" className="text-muted-foreground" />,
              onSelect: () => {
                void revealBrainFolder(brainId).then((outcome) => {
                  if (outcome === 'not-found')
                    toast.show({
                      title: renderLocalizedMessage(
                        msg({ message: "Couldn't find the folder for {name}." }),
                        { name: renderEntityName(name) },
                      ),
                      tone: 'error',
                    });
                });
              },
            },
          ];
    const deleteItem: BrainCardMenuItem[] =
      deleteMissingBrain === undefined
        ? []
        : [
            {
              label: t`Delete brain`,
              icon: <Trash2 aria-hidden="true" />,
              destructive: true,
              onSelect: () => deleteMissingBrain(brainId),
            },
          ];
    if (folderMissing) return [copyPath, deleteItem];
    if (folder === null) return [[settingsItem, ...openInNewWindowItem]];
    return [[settingsItem], [...revealItem, ...copyPath], openInNewWindowItem];
  };
}
