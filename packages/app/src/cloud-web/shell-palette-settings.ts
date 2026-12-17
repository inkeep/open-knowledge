import { useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { useSyncExternalStore } from 'react';
import type { PaletteSettingsEntry } from '@/components/palette-brain-switch';
import { brainCapabilities } from '@/lib/brain-capabilities';
import { subscribeShownBrain } from '@/lib/brain-scope';
import { allowsStoppingDocumentShares } from '@/lib/data/settings-access';
import { accountReturnState, useAccountReturn } from './account-return';
import { openShellPage } from './brain-switch';
import { openWorkspaceSettings } from './open-workspace-settings';
import { useSettingsViewer } from './ShellSettingsNav';
import { useSettingsLayerLabel } from './settings-layer-label';
import { settingsSearchKey, settingsSearchTerms } from './settings-search-terms';
import { type SettingsLayer, type SettingsSection, settingsGroups } from './settings-sections';
import { shellQueries, skippedAccountQuery, useSignedInAccount } from './shell-data';
import { useAccountSettingsPages } from './use-account-settings-pages';
import { usePaletteWorkspaceAlias } from './use-palette-workspace';
import { useRouteWorkspace } from './use-route-workspace';
import { usePresentedRoute, useShellListLocation } from './use-shell-location';

const WORKSPACE_LAYERS: readonly SettingsLayer[] = ['workspace', 'you-in-workspace'];

export function useShellPaletteSettings(): readonly PaletteSettingsEntry[] {
  const { t } = useLingui();
  const router = useRouter();
  const layerLabel = useSettingsLayerLabel();
  const account = useSignedInAccount();
  const { brainAlias } = usePresentedRoute();
  const accountId = account.data?.id ?? null;
  const workspaceAlias = usePaletteWorkspaceAlias(accountId).alias;
  const openBrain = useShellListLocation(accountId).brain;
  const { workspace, brains } = useRouteWorkspace(workspaceAlias);
  const viewer = useSettingsViewer(workspaceAlias, workspace);
  const brain =
    brainAlias === null
      ? null
      : (brains?.find((candidate) => candidate.alias === brainAlias) ?? null);
  const names = {
    workspace: workspace?.name ?? viewer.guestName,
    project: brain?.name ?? brainAlias,
  };
  const accountReturn = useAccountReturn({
    workspaceAlias,
    workspaceName: names.workspace,
    brainAlias,
    brainName: brain?.name ?? null,
  });
  const billingConfigured =
    useQuery({
      ...(accountId === null ? skippedAccountQuery : shellQueries(accountId).planOffers()),
      enabled: false,
    }).data?.billingConfigured === true;
  const accountPages = useAccountSettingsPages();
  const capabilities = useSyncExternalStore(
    subscribeShownBrain,
    brainCapabilities,
    brainCapabilities,
  );
  const access = {
    member: viewer.member,
    ...(workspace?.kind === undefined ? {} : { kind: workspace.kind }),
    canUpdate: workspace?.canUpdate === true,
    billingConfigured,
    brainShares: allowsStoppingDocumentShares(brain?.capabilities),
  };

  const layerPlace = (layer: SettingsLayer): string => {
    if (layer === 'workspace') return names.workspace ?? layerLabel(layer);
    if (layer === 'project') return names.project ?? layerLabel(layer);
    return layerLabel(layer);
  };
  const settingsLabel = t`Settings`;
  const entries: PaletteSettingsEntry[] = [];
  const add = (section: SettingsSection, open: (label: string) => void, brainKey?: string) => {
    const sectionLabel = t(section.label);
    const layer = layerPlace(section.layer);
    const key = settingsSearchKey(section.layer, section.id);
    const shared = {
      keywords: ['settings', settingsLabel],
      ...(brainKey === undefined ? {} : { brainKey }),
    };
    entries.push({
      ...shared,
      key,
      label: sectionLabel,
      place: layer,
      open: () => open(sectionLabel),
    });
    for (const term of settingsSearchTerms(key, workspace?.kind)) {
      entries.push({
        ...shared,
        key: `${key}:${term.id}`,
        label: t(term),
        place: `${layer} · ${sectionLabel}`,
        keywords: ['settings', settingsLabel, sectionLabel],
        open: () => open(sectionLabel),
      });
    }
  };
  const openPage = (name: string, path: string, navigate: () => Promise<void>) =>
    void openShellPage(router, { name, arrivalPath: path, focus: 'heading', navigate });

  for (const page of accountPages) {
    add(page, (name) =>
      openPage(name, page.path, () =>
        router.navigate({ to: page.path, state: accountReturnState(accountReturn) }),
      ),
    );
  }
  if (workspaceAlias !== null) {
    for (const group of settingsGroups('workspace', access, capabilities)) {
      if (!WORKSPACE_LAYERS.includes(group.layer)) continue;
      for (const section of group.sections) {
        add(
          section,
          () =>
            void openWorkspaceSettings(router, { workspace: workspaceAlias, section: section.id }),
        );
      }
    }
    if (brainAlias !== null) {
      for (const group of settingsGroups('project', access, capabilities)) {
        for (const section of group.sections) {
          add(
            section,
            () =>
              void router.navigate({
                to: '/$workspace/$brain/~/settings/$',
                params: { workspace: workspaceAlias, brain: brainAlias, _splat: section.id },
              }),
            openBrain !== null && 'brainId' in openBrain
              ? openBrain.brainId
              : (brain?.brainId ?? brainAlias),
          );
        }
      }
    }
  }
  return entries;
}
