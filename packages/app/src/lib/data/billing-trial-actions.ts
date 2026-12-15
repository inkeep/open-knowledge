import type { PublicApiInputs, PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import type { QueryClient, QueryKey, UseMutationOptions } from '@tanstack/react-query';
import { type SettingsLayerScope, settingsScopeKey, workspaceReads } from './settings-keys';
import type { SettingsWriteClients } from './settings-write';

type WorkspaceScope = SettingsLayerScope<'workspace'>;
type WorkspaceTrial = PublicApiOutputs['workspaces']['trial']['update'];

export type BillingTrialChange = PublicApiInputs['workspaces']['trial']['update']['status'];

async function refreshReads(client: QueryClient, reads: readonly QueryKey[]): Promise<void> {
  await Promise.all(
    reads.map(async (queryKey) => {
      await client.cancelQueries({ queryKey });
      await client.invalidateQueries({ queryKey });
    }),
  );
}

export function billingTrialChangeOptions(
  host: SettingsWriteClients,
  scope: WorkspaceScope,
  change: BillingTrialChange,
): UseMutationOptions<WorkspaceTrial, Error, void> {
  const reads = workspaceReads(scope.accountId);
  return {
    mutationKey: [...settingsScopeKey(scope), 'billing-trial', change],
    networkMode: 'offlineFirst',
    retry: false,
    meta: { failureReads: () => reads },
    mutationFn: async (_variables, { client }) => {
      const trial = await host.accountApi.workspaces.trial.update({
        workspaceId: scope.workspaceId,
        status: change,
      });
      await refreshReads(client, reads);
      return trial;
    },
  };
}
