import type { useRouter } from '@tanstack/react-router';
import { queryClient } from '@/lib/data/query-client';
import { openBrainSettingsById, switchToBrain } from './brain-switch';
import { openWorkspaceSettings } from './open-workspace-settings';
import { SETTINGS_PEOPLE_SECTION, SETTINGS_STORAGE_SECTION } from './settings-sections';
import { readShellQuery, shellQueries } from './shell-data';
import type { ShellWorkspace } from './shell-lists';

interface ListedBrain {
  readonly alias: string;
  readonly name: string;
}

export async function findListedBrain(
  accountId: string,
  workspace: ShellWorkspace,
  brainId: string,
  freshness: { readonly staleTime?: number } = {},
): Promise<ListedBrain | undefined> {
  const listed = await readShellQuery({
    ...shellQueries(accountId).brains(workspace.workspaceId),
    ...freshness,
  });
  return listed.items.find((candidate) => candidate.id === brainId);
}

export function openBrainPeople(
  router: ReturnType<typeof useRouter>,
  accountId: string,
  workspace: ShellWorkspace,
  brain: ListedBrain,
): Promise<void> {
  const read = shellQueries(accountId).brains(workspace.workspaceId);
  return switchToBrain(router, {
    workspace: workspace.alias,
    brain: brain.alias,
    name: brain.name,
    refreshBrains: () => queryClient.invalidateQueries({ queryKey: read.queryKey }),
    focus: 'heading',
    settingsSection: SETTINGS_PEOPLE_SECTION,
  });
}

export function openListedBrainSettings(
  router: ReturnType<typeof useRouter>,
  accountId: string,
  workspace: ShellWorkspace,
  brainId: string,
  section: string,
): Promise<void> {
  const { queryKey } = shellQueries(accountId).brains(workspace.workspaceId);
  return openBrainSettingsById(router, brainId, section, {
    find: async () => {
      try {
        const brain = await findListedBrain(accountId, workspace, brainId, { staleTime: 0 });
        return (
          brain && {
            workspace: workspace.alias,
            brain: brain.alias,
            name: brain.name,
            refreshBrains: () => queryClient.invalidateQueries({ queryKey }),
          }
        );
      } catch (error) {
        console.warn('[brain-settings] brain lookup failed', {
          workspaceId: workspace.workspaceId,
          brainId,
          error,
        });
        return undefined;
      }
    },
    notFound: () =>
      openWorkspaceSettings(router, {
        workspace: workspace.alias,
        section: SETTINGS_STORAGE_SECTION,
      }),
  });
}
