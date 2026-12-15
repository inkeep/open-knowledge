import { useMutationState } from '@tanstack/react-query';
import { useState } from 'react';
import { brainRemovalFilters } from '@/lib/data/brain-actions';
import type { ShellBrain, ShellWorkspace } from './shell-lists';
import { shellBrainPath } from './shell-paths';

const NO_REMOVAL = { predicate: () => false } as const;

function sameListing(listed: ShellBrain, shown: ShellBrain | undefined): boolean {
  return (
    shown !== undefined &&
    listed.brainId === shown.brainId &&
    listed.name === shown.name &&
    listed.alias === shown.alias &&
    listed.availability === shown.availability
  );
}

export function useBrainThroughRemoval(
  accountId: string | undefined,
  workspace: ShellWorkspace | null,
  listed: ShellBrain | undefined,
): ShellBrain | undefined {
  const [shown, setShown] = useState(listed);
  if (listed !== undefined && !sameListing(listed, shown)) setShown(listed);
  const removals = useMutationState({
    filters:
      accountId === undefined || workspace === null || shown === undefined
        ? NO_REMOVAL
        : brainRemovalFilters({
            layer: 'project',
            accountId,
            workspaceId: workspace.workspaceId,
            brainId: shown.brainId,
            brainPath: shellBrainPath(workspace.alias, shown.alias),
          }),
    select: () => true,
  });
  return listed ?? (removals.length > 0 ? shown : undefined);
}
