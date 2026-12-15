import { useQuery } from '@tanstack/react-query';
import type { CloudBrainRef } from '@/lib/data/clients/clients';
import { clients } from '@/lib/data/clients/installed-clients';
import { answeredCloudBrain } from './brain-entry-state';
import { usePresentedBrainAccessAt } from './file-access';
import { shellQueries } from './shell-data';
import { type ShellBrain, type ShellWorkspace, shellBrains, shellWorkspaces } from './shell-lists';
import { shellBrainPath } from './shell-paths';
import type { ShellPlace } from './shell-place-state';

export type AddressCloudBrain =
  | { readonly kind: 'unanswered' }
  | { readonly kind: 'no-brain' }
  | {
      readonly kind: 'brain';
      readonly brain: CloudBrainRef;
      readonly name: string;
      readonly workspace: ShellWorkspace | undefined;
      readonly listed: ShellBrain | undefined;
    };

export function useAddressCloudBrain(
  place: ShellPlace,
  workspaceAlias: string | null,
  brainAlias: string | null,
): AddressCloudBrain {
  const onBrain = place.kind === 'project';
  const access = usePresentedBrainAccessAt(
    onBrain && workspaceAlias !== null && brainAlias !== null
      ? shellBrainPath(workspaceAlias, brainAlias)
      : null,
  );
  const answered = access === null ? null : answeredCloudBrain(access, clients().cloudServer);
  const queries = shellQueries(answered?.brain.account.accountId ?? '');
  const workspaces = useQuery({ ...queries.workspaces(), enabled: answered !== null });
  const brains = useQuery({
    ...queries.brains(answered?.brain.workspaceId ?? ''),
    enabled: answered !== null,
  });
  if (access === null) return { kind: 'unanswered' };
  if (answered === null) return { kind: 'no-brain' };
  const { brain, name } = answered;
  return {
    kind: 'brain',
    brain,
    name,
    workspace:
      workspaces.data === undefined
        ? undefined
        : shellWorkspaces(workspaces.data).find(
            (listed) => listed.workspaceId === brain.workspaceId,
          ),
    listed:
      brains.data === undefined
        ? undefined
        : shellBrains(brains.data).find((listed) => listed.brainId === brain.brainId),
  };
}
