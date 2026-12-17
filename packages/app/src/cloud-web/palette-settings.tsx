import type { BackgroundHostIconPlace } from '@inkeep/openknowledge-core/desktop-bridge';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { SettingsIcon } from 'lucide-react';
import { useEffect } from 'react';
import {
  COMMAND_RANK_LABEL_WORD_START,
  rankCommandQuery,
} from '@/components/command-palette-search';
import type { PaletteSettingsProps } from '@/components/palette-settings';
import { CommandGroup, CommandItem } from '@/components/ui/command';
import {
  hasBackgroundHost,
  useBackgroundHostIconPlaceRead,
  useBackgroundHostStatusRead,
  useStartAtLoginComputer,
} from '@/lib/background-host-status';
import {
  brainSettingsAccess,
  type KnownBrainSettingsAccess,
  managesWorkspaceBilling,
  offersBrainDeletion,
  offersBrainInvitations,
  offersBrainSharedFiles,
  offersBrainTransferTo,
  offersCompanyAccess,
  offersWorkspaceDeletion,
  workspaceSettingsAccess,
} from '@/lib/data/settings-access';
import { brainReadOptions, workspaceListReadOptions } from '@/lib/data/settings-reads';
import { usePresentedPendingBrain } from '@/lib/pending-brain-presentation';
import {
  settingsSearchEntry,
  settingsSearchPageKey,
  useSettingsSearch,
} from '@/settings/search/settings-search';
import type { SettingsSearchEntryId } from '@/settings/search/settings-search-entries';
import {
  isSettingsSearchQuery,
  matchesSettingsSearch,
} from '@/settings/search/settings-search-match';
import {
  SETTINGS_SEARCH_RESULT_ENTRY_IDS,
  type SettingsSearchResultEntryId,
  settingsSearchEntryPage,
  settingsSearchSectionHeading,
} from '@/settings/search/settings-search-pages';
import { backgroundIconEntry } from '@/settings/sections/background-icon-entry';
import { profilePictureChoice } from '@/settings/sections/profile-picture';
import { offersSpellingLanguages } from '@/settings/sections/spelling-languages';
import { offersWindowsTerminalShell } from '@/settings/sections/windows-terminal-shell';
import { type AccountReturn, accountReturnState, useAccountReturn } from './account-return';
import { openBrainSettingsSection } from './brain-settings-navigation';
import { openShellPage } from './brain-switch';
import { useLocalBrainSearchSections } from './LocalBrainSettingsDialog';
import {
  brainReaderAccess,
  brainSearchSections,
  useSettingsBrain,
  workspaceSearchSections,
} from './SettingsPages';
import { useSettingsLayerLabel } from './settings-layer-label';
import type { SettingsSection } from './settings-sections';
import { type SignedInAccount, shellSettingsWriteHost, useSignedInAccount } from './shell-data';
import { workspaceSettingsPath } from './shell-paths';
import { useAccountSettingsPages } from './use-account-settings-pages';
import { useBillingConfigured } from './use-billing-configured';
import { usePresentedRoute } from './use-shell-location';

type WorkspaceEntry = PublicApiOutputs['workspaces']['list']['items'][number];

interface PaletteBackground {
  readonly iconPlace: BackgroundHostIconPlace | null;
  readonly startAtLogin: boolean;
}

interface PaletteGate {
  readonly cloudBrain: boolean;
  readonly brain: KnownBrainSettingsAccess | null;
  readonly workspaceId: string | null;
  readonly workspaces: readonly WorkspaceEntry[] | undefined;
  readonly account: SignedInAccount | null;
  readonly background: PaletteBackground | null | undefined;
  readonly platform: string | undefined;
}

type Offered = (gate: PaletteGate) => boolean;

const always: Offered = () => true;
const cloudBrainOnly: Offered = (gate) => gate.cloudBrain;
const inWorkspace =
  (offered: (workspace: WorkspaceEntry) => boolean): Offered =>
  (gate) => {
    const workspace = gate.workspaces?.find((candidate) => candidate.id === gate.workspaceId);
    return workspace !== undefined && offered(workspace);
  };
const teamBrain = inWorkspace((workspace) => workspace.kind === 'team');
const personalWorkspace = inWorkspace((workspace) => workspace.kind === 'personal');
const showsPicture: Offered = (gate) =>
  gate.account !== null && profilePictureChoice(gate.account.imageSource) !== null;
const transfers: Offered = (gate) =>
  gate.brain !== null &&
  gate.workspaceId !== null &&
  offersBrainTransferTo(gate.brain, gate.workspaces, gate.workspaceId);
const deletesBrain: Offered = (gate) => gate.brain !== null && offersBrainDeletion(gate.brain);
const invites: Offered = (gate) =>
  teamBrain(gate) && gate.brain !== null && offersBrainInvitations(gate.brain);
const listsSharedFiles: Offered = (gate) =>
  personalWorkspace(gate) ||
  (teamBrain(gate) && gate.brain !== null && offersBrainSharedFiles(gate.brain));
const deletesWorkspace = inWorkspace((workspace) =>
  offersWorkspaceDeletion(workspaceSettingsAccess(workspace)),
);
const startsAtLogin: Offered = (gate) => gate.background?.startAtLogin === true;
const showsIcon =
  (entry: SettingsSearchEntryId): Offered =>
  (gate) => {
    const place = gate.background?.iconPlace;
    return place != null && backgroundIconEntry(place) === entry;
  };

const OFFERED: Record<SettingsSearchResultEntryId, Offered> = {
  'profile.picture': showsPicture,
  'profile.name': always,
  'profile.email': always,
  'profile.sessions': always,
  'profile.deleteAccount': always,
  'appearance.theme': always,
  'appearance.colorThemes': always,
  'appearance.language': always,
  'appearance.wordWrap': always,
  'appearance.previewTabs': always,
  'appearance.followAgent': always,
  'hotkeys.general': always,
  'hotkeys.workspace': always,
  'hotkeys.search': always,
  'hotkeys.wysiwyg': always,
  'hotkeys.source': always,
  'hotkeys.navigation': always,
  'accountAgents.mcpAddress': always,
  'workspaces.list': always,
  'accountDiagnostics.record': always,
  'accountDiagnostics.clear': always,
  'deviceAgents.tools': always,
  'deviceAgents.terminal': always,
  'deviceAgents.terminalShell': (gate) => offersWindowsTerminalShell(gate.platform),
  'deviceAgents.mode': () => window.okDesktop?.config?.cloudServer === null,
  'deviceAgents.cloud': () => window.okDesktop?.config?.cloudServer !== null,
  'deviceAgents.local': always,
  'deviceAgents.menus': always,
  'background.startAtLogin': startsAtLogin,
  'background.showIconMenuBar': showsIcon('background.showIconMenuBar'),
  'background.showIconTray': showsIcon('background.showIconTray'),
  'background.keepRunning': showsIcon('background.keepRunning'),
  'plugins.slidev': always,
  'plugins.slidevStatus': always,
  'localDiagnostics.record': always,
  'spelling.checkWhileTyping': always,
  'spelling.languages': (gate) => offersSpellingLanguages(gate.platform),
  'about.version': always,
  'about.updates': always,
  'about.autoUpdate': () => window.okDesktop?.config?.updateEligibility !== 'self-managed',
  'workspaceGeneral.name': always,
  'workspaceGeneral.description': always,
  'workspaceGeneral.url': always,
  'workspaceGeneral.plan': always,
  'workspaceGeneral.delete': deletesWorkspace,
  'members.companyAccess': inWorkspace(offersCompanyAccess),
  'members.people': inWorkspace((workspace) => workspace.kind !== 'personal'),
  'members.personal': personalWorkspace,
  'storage.planLimits': always,
  'storage.byBrain': always,
  'billing.plan': always,
  'billing.brainsLimit': always,
  'billing.storage': always,
  'billing.plans': always,
  'billing.cancelPlan': inWorkspace(managesWorkspaceBilling),
  'brainGeneral.name': always,
  'brainGeneral.description': always,
  'brainGeneral.url': cloudBrainOnly,
  'brainGeneral.mcpAddress': cloudBrainOnly,
  'brainGeneral.transfer': transfers,
  'brainGeneral.delete': deletesBrain,
  'brainPeople.generalAccess': teamBrain,
  'brainPeople.people': teamBrain,
  'brainPeople.invited': invites,
  'brainPeople.sharedFiles': listsSharedFiles,
  'published.pages': always,
  'filesAndLinks.brokenLinks': always,
  'filesAndLinks.attachmentLocation': always,
  'filesAndLinks.attachmentFolder': always,
  'brainStorage.brainCapacity': always,
  'brainStorage.workspaceCapacity': always,
  'brainStorage.largest': always,
  'trash.deleted': always,
  'folderSync.folder': always,
  'folderSync.backgroundSync': cloudBrainOnly,
  'folderSync.stuckFiles': cloudBrainOnly,
  'folderSync.notices': cloudBrainOnly,
  'folderSync.dangerZone': cloudBrainOnly,
};

export const OFFERED_WHATEVER_THE_PAGE_STATE: ReadonlySet<SettingsSearchResultEntryId> = new Set([
  'members.companyAccess',
  'billing.brainsLimit',
  'billing.storage',
  'billing.plans',
  'billing.cancelPlan',
  'brainPeople.invited',
  'deviceAgents.terminal',
  'deviceAgents.menus',
  'plugins.slidevStatus',
  'about.updates',
  'about.autoUpdate',
] as const);

interface PalettePage {
  readonly section: SettingsSection;
  readonly show: (entry: SettingsSearchEntryId) => void;
}

const NO_GATE: PaletteGate = {
  cloudBrain: false,
  brain: null,
  workspaceId: null,
  workspaces: undefined,
  account: null,
  background: null,
  platform: undefined,
};

function usePaletteBackground(): PaletteBackground | null | undefined {
  const host = useBackgroundHostStatusRead();
  const iconPlace = useBackgroundHostIconPlaceRead();
  const computer = useStartAtLoginComputer();
  if (!hasBackgroundHost()) return null;
  if (!host.answered || iconPlace === undefined) return undefined;
  if (host.status !== 'running') return null;
  if (computer === undefined) return undefined;
  return { iconPlace, startAtLogin: computer !== null };
}

function PaletteSettingsItems({
  query,
  brainPages: _brainPages,
  pages,
  gate,
  onChosen,
  onCount,
}: PaletteSettingsProps & {
  readonly pages: readonly PalettePage[];
  readonly gate: PaletteGate;
}) {
  const { t } = useLingui();
  const layerLabel = useSettingsLayerLabel();
  const listing = isSettingsSearchQuery(query) && gate.background !== undefined;
  const items = listing
    ? pages.flatMap((page) => {
        const key = settingsSearchPageKey(page.section);
        const label = t(page.section.label);
        const named = rankCommandQuery(label, query) === COMMAND_RANK_LABEL_WORD_START;
        const matches = (entry: SettingsSearchEntryId) =>
          matchesSettingsSearch(query, settingsSearchEntry(entry), t);
        return SETTINGS_SEARCH_RESULT_ENTRY_IDS.filter((entry) => {
          if (settingsSearchPageKey(settingsSearchEntryPage(entry)) !== key) return false;
          if (!OFFERED[entry](gate)) return false;
          const heading = settingsSearchSectionHeading(entry);
          return named || matches(entry) || (heading !== undefined && matches(heading));
        }).map((entry) => ({
          key: `${key}:${entry}`,
          entry,
          page,
          level: layerLabel(page.section.layer),
          label,
        }));
      })
    : [];
  const count = items.length;
  useEffect(() => {
    onCount(count);
    return () => onCount(0);
  }, [onCount, count]);
  if (count === 0) return null;
  return (
    <CommandGroup heading={t`Settings`}>
      {items.map(({ key, entry, page, level, label }) => (
        <CommandItem
          key={key}
          value={`settings:${key}`}
          onSelect={() => {
            onChosen();
            page.show(entry);
          }}
        >
          <SettingsIcon />
          <span className="truncate">{t(settingsSearchEntry(entry).label)}</span>
          <span className="ms-auto truncate text-muted-foreground text-xs">
            {t`${level} › ${label}`}
          </span>
        </CommandItem>
      ))}
    </CommandGroup>
  );
}

function usePalettePages() {
  const { t } = useLingui();
  const router = useRouter();
  const shell = useSettingsSearch();
  const layerLabel = useSettingsLayerLabel();
  const reveal = (
    entry: SettingsSearchEntryId,
    section: SettingsSection,
    navigate: () => Promise<void>,
  ): void => {
    shell?.showSetting(entry, {
      key: settingsSearchPageKey(section),
      level: layerLabel(section.layer),
      label: t(section.label),
      open: () => void navigate(),
    });
  };
  return {
    inBrain: (section: SettingsSection, navigate: () => Promise<void>): PalettePage => ({
      section,
      show: (entry) => reveal(entry, section, navigate),
    }),
    outOfBrain: (
      section: SettingsSection,
      arrivalPath: string,
      navigate: () => Promise<void>,
    ): PalettePage => ({
      section,
      show: (entry) =>
        void openShellPage(router, {
          name: t(section.label),
          arrivalPath,
          focus: 'heading',
          navigate: async () => reveal(entry, section, navigate),
        }),
    }),
  };
}

function useAccountPalettePages(origin: AccountReturn | null): readonly PalettePage[] {
  const router = useRouter();
  const pages = usePalettePages();
  return useAccountSettingsPages().map((page) =>
    pages.outOfBrain(page, page.path, () =>
      router.navigate({ to: page.path, state: accountReturnState(origin) }),
    ),
  );
}

function CloudBrainPaletteSettings({
  account,
  workspace: workspaceAlias,
  brain: brainAlias,
  ...props
}: PaletteSettingsProps & {
  readonly account: SignedInAccount;
  readonly workspace: string;
  readonly brain: string;
}) {
  const accountId = account.id;
  const router = useRouter();
  const pages = usePalettePages();
  const brain = useSettingsBrain(workspaceAlias, brainAlias);
  const billingConfigured = useBillingConfigured();
  const pendingBrain = usePresentedPendingBrain();
  const host = shellSettingsWriteHost(accountId);
  const brainRead = useQuery({
    ...brainReadOptions(host, { accountId, brainId: brain.entry?.brainId ?? '' }),
    enabled: brain.entry !== undefined,
  });
  const workspaces = useQuery(workspaceListReadOptions(host, { accountId }));
  const brainAccess = brainSettingsAccess(brainRead.data);
  const background = usePaletteBackground();
  const origin = useAccountReturn({
    workspaceAlias,
    workspaceName: brain.workspace?.name ?? null,
    brainAlias,
    brainName: brain.brainName,
  });
  const accountPages = useAccountPalettePages(origin);
  const settingUp = pendingBrain !== null || brain.entry?.availability === 'setting-up';
  const brainPages =
    brain.workspace === null || brain.entry === undefined
      ? []
      : brainSearchSections(brainReaderAccess(brain.workspace, brain.entry), settingUp).map(
          (section) => pages.inBrain(section, () => openBrainSettingsSection(router, section.id)),
        );
  const workspacePages =
    brain.workspace === null
      ? []
      : workspaceSearchSections(brain.workspace, billingConfigured === true).map((section) =>
          pages.outOfBrain(section, workspaceSettingsPath(workspaceAlias, section.id), () =>
            router.navigate({
              to: '/$workspace/~/settings/$',
              params: { workspace: workspaceAlias, _splat: section.id },
            }),
          ),
        );
  return (
    <PaletteSettingsItems
      {...props}
      pages={[
        ...(props.brainPages === false ? [] : brainPages),
        ...workspacePages,
        ...accountPages,
      ]}
      gate={{
        cloudBrain: true,
        brain: brainAccess.status === 'known' ? brainAccess : null,
        workspaceId: brain.workspace?.workspaceId ?? null,
        workspaces: workspaces.data?.items,
        account,
        background,
        platform: window.okDesktop?.platform,
      }}
    />
  );
}

function LocalBrainPaletteSettings({
  account,
  ...props
}: PaletteSettingsProps & { readonly account: SignedInAccount | null }) {
  const router = useRouter();
  const pages = usePalettePages();
  const background = usePaletteBackground();
  const accountPages = useAccountPalettePages(null);
  const brainPages = useLocalBrainSearchSections().map((section) =>
    pages.inBrain(section, () => openBrainSettingsSection(router, section.id)),
  );
  return (
    <PaletteSettingsItems
      {...props}
      pages={[...brainPages, ...accountPages]}
      gate={{ ...NO_GATE, account, background, platform: window.okDesktop?.platform }}
    />
  );
}

export function PaletteSettings(props: PaletteSettingsProps) {
  const { place, workspaceAlias, brainAlias } = usePresentedRoute();
  const account = useSignedInAccount().data ?? null;
  const localBrain =
    place.kind === 'local-brain' && parseDeviceBrainId(place.brainId) !== undefined;
  if (place.kind === 'project' && workspaceAlias !== null && brainAlias !== null) {
    if (account === null) return <PaletteSettingsItems {...props} pages={[]} gate={NO_GATE} />;
    return (
      <CloudBrainPaletteSettings
        {...props}
        account={account}
        workspace={workspaceAlias}
        brain={brainAlias}
      />
    );
  }
  if (localBrain) return <LocalBrainPaletteSettings {...props} account={account} />;
  return <PaletteSettingsItems {...props} pages={[]} gate={NO_GATE} />;
}
