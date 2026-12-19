import type { DeviceBrainId } from '@inkeep/openknowledge-core/names';
import { useLingui } from '@lingui/react/macro';
import { useRouter } from '@tanstack/react-router';
import { type ReactNode, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { brainCapabilities } from '@/lib/brain-capabilities';
import { settingsPageOpener } from '@/lib/data/settings-write-notice';
import {
  getAdvertisedServerCapabilities,
  isServerInfoRefused,
  subscribeToServerCapabilities,
} from '@/lib/server-capabilities-store';
import { useShownBrainName } from '@/lib/shown-brain-listing';
import { folderBrainSettingsPlace } from '@/settings/root/folder-brain-settings-place';
import { SettingsRoot } from '@/settings/root/settings-root';
import { SettingsSearchPage } from '@/settings/search/settings-search';
import type { SettingsSectionProblem } from '@/settings/sections/BrainGeneralSection';
import { BrainPreferencesSection } from '@/settings/sections/BrainPreferencesSection';
import { BrainTrashSection } from '@/settings/sections/BrainTrashSection';
import { LocalBrainFolderSection } from '@/settings/sections/LocalBrainFolderSection';
import { LocalBrainGeneralSection } from '@/settings/sections/LocalBrainGeneralSection';
import { BrainSettingsDialog } from './BrainSettingsDialog';
import { BrainSettingsLink } from './BrainSettingsLink';
import {
  closeBrainSettings,
  openBrainSettingsSection,
  replaceBrainSettingsSection,
  useBrainSettingsSectionHref,
  useRequestedBrainSettings,
} from './brain-settings-navigation';
import { openBrainSettingsFor } from './brain-switch';
import { SectionUnavailable } from './SettingsPages';
import { useSettingsLayerLabel } from './settings-layer-label';
import {
  type DeviceBrainSectionId,
  type DeviceBrainSettings,
  findSettingsSection,
  LOCAL_BRAIN_SETTINGS_LANDING,
  SETTINGS_FOLDER_SYNC_SECTION,
  type SettingsSection,
  settingsGroups,
  settingsSectionAccess,
} from './settings-sections';
import { localBrainPath, THIS_COMPUTER_SEGMENT } from './this-computer-paths';
import { useDeviceBrainSettings } from './use-device-brain-settings';

function brainFactsUnknown(): boolean {
  return getAdvertisedServerCapabilities() === null && !isServerInfoRefused();
}

function useBrainFactsUnknown(): boolean {
  return useSyncExternalStore(subscribeToServerCapabilities, brainFactsUnknown, brainFactsUnknown);
}

interface DeviceBrainScreen {
  readonly location: string;
  readonly open: () => void;
  readonly unavailable: (problem: SettingsSectionProblem) => ReactNode;
}

const DEVICE_BRAIN_SECTIONS = {
  general: (screen) => <LocalBrainGeneralSection {...screen} />,
  preferences: (screen) => (
    <BrainPreferencesSection
      location={screen.location}
      open={screen.open}
      unavailable={screen.unavailable}
    />
  ),
  trash: (screen) => <BrainTrashSection unavailable={screen.unavailable} />,
  [SETTINGS_FOLDER_SYNC_SECTION]: () => <LocalBrainFolderSection />,
} as const satisfies Readonly<
  Record<DeviceBrainSectionId, (screen: DeviceBrainScreen) => ReactNode>
>;

function isDeviceBrainSection(id: string): id is DeviceBrainSectionId {
  return Object.hasOwn(DEVICE_BRAIN_SECTIONS, id);
}

function shownSection(
  section: SettingsSection | null,
  reader: DeviceBrainSettings,
  factsUnknown: boolean,
): (SettingsSection & { readonly id: DeviceBrainSectionId }) | null {
  if (section === null || !isDeviceBrainSection(section.id)) return null;
  const waitsForFacts =
    factsUnknown &&
    (section.deviceBrain === 'kept-trash' || section.deviceBrain === 'git-repository');
  if (!waitsForFacts && settingsSectionAccess(section, reader, brainCapabilities()) !== 'readable')
    return null;
  return { ...section, id: section.id };
}

export function useLocalBrainSearchSections() {
  const reader = useDeviceBrainSettings();
  const factsUnknown = useBrainFactsUnknown();
  return settingsGroups('project', reader, brainCapabilities())
    .flatMap((group) => group.sections)
    .flatMap((candidate) => shownSection(candidate, reader, factsUnknown) ?? []);
}

function LocalBrainSearchPages({
  brainId,
  brainName,
}: {
  readonly brainId: DeviceBrainId;
  readonly brainName: string;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const layerLabel = useSettingsLayerLabel();
  const sections = useLocalBrainSearchSections();
  return sections.map((section) => {
    const open = settingsPageOpener(
      () => void openBrainSettingsFor(router, localBrainTarget(brainId, brainName), section.id),
    );
    return (
      <SettingsSearchPage
        key={section.id}
        section={section}
        meta={{
          level: layerLabel(section.layer),
          label: t(section.label),
          open,
          link: <BrainSettingsLink section={section.id} />,
        }}
      >
        {DEVICE_BRAIN_SECTIONS[section.id]({
          location: brainName,
          open,
          unavailable: (problem) => <SectionUnavailable {...problem} />,
        })}
      </SettingsSearchPage>
    );
  });
}

function localBrainTarget(brainId: DeviceBrainId, name: string) {
  return {
    workspace: THIS_COMPUTER_SEGMENT,
    brain: brainId,
    name,
    refreshBrains: () => undefined,
  };
}

function LocalBrainLandingRedirect() {
  const router = useRouter();
  useLayoutEffect(() => {
    void replaceBrainSettingsSection(router, LOCAL_BRAIN_SETTINGS_LANDING);
  }, [router]);
  return null;
}

export function LocalBrainSettingsDialog({ brainId }: { readonly brainId: DeviceBrainId }) {
  const { t } = useLingui();
  const router = useRouter();
  const brainPath = localBrainPath(brainId);
  const requested = useRequestedBrainSettings(brainPath);
  const sectionHref = useBrainSettingsSectionHref();
  const [shownId, setShownId] = useState(requested);
  if (requested !== null && requested !== shownId) setShownId(requested);
  const reader = useDeviceBrainSettings();
  const factsUnknown = useBrainFactsUnknown();
  const brainName = useShownBrainName() ?? t`this brain`;
  if (shownId === null) return null;
  const section = shownSection(findSettingsSection('project', shownId), reader, factsUnknown);
  if (section === null) return requested === null ? null : <LocalBrainLandingRedirect />;
  const sections = settingsGroups('project', reader, brainCapabilities())
    .flatMap((group) => group.sections)
    .flatMap((candidate) => shownSection(candidate, reader, factsUnknown) ?? []);
  const render = DEVICE_BRAIN_SECTIONS[section.id];
  const place = folderBrainSettingsPlace({ host: 'device', brainId });
  return (
    <BrainSettingsDialog
      open={requested !== null}
      brainName={brainName}
      sections={sections.some((candidate) => candidate.id === section.id) ? sections : [section]}
      section={section}
      sectionHref={sectionHref}
      onSelect={(sectionId) => void openBrainSettingsSection(router, sectionId)}
      onClose={() => closeBrainSettings(router, brainPath)}
      onClosed={() => setShownId(null)}
      searchResults={
        <SettingsRoot place={place}>
          <LocalBrainSearchPages brainId={brainId} brainName={brainName} />
        </SettingsRoot>
      }
    >
      <SettingsRoot place={place}>
        {render({
          location: brainName,
          open: settingsPageOpener(
            () =>
              void openBrainSettingsFor(router, localBrainTarget(brainId, brainName), section.id),
          ),
          unavailable: (problem) => <SectionUnavailable {...problem} />,
        })}
      </SettingsRoot>
    </BrainSettingsDialog>
  );
}
