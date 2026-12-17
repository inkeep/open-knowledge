import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { queryClient } from '@/lib/data/query-client';
import { readLastOpenBrains, readLastWorkspace, rememberedBrainOrder } from '@/lib/last-open-brain';
import type { BrainSwitchTarget } from './brain-switch';
import {
  type BrainListRead,
  classifyBrainsOpened,
  deriveLandingByOpenings,
  deriveLandingWorkspace,
  deriveWorkspaceLanding,
  type LandingBrainsRead,
  type LandingWorkspace,
  type ReadFreshness,
} from './doorway-state';
import { readShellQuery, shellQueries } from './shell-data';
import { type ShellBrain, type ShellWorkspace, shellBrain, shellBrains } from './shell-lists';

const REFUSED_STATUSES: ReadonlySet<number> = new Set([403, 404]);

function listFailed(workspace: ShellWorkspace, cause: unknown): BrainListRead {
  console.warn('[cloud-landing] project list unavailable', {
    workspaceId: workspace.workspaceId,
    error: cause,
  });
  return { kind: 'failed', status: classifyPublicApiError(cause).status, cause };
}

function completeBrainList(
  accountId: string,
  workspace: ShellWorkspace,
): readonly ShellBrain[] | undefined {
  const { queryKey, staleTime } = shellQueries(accountId).brains(workspace.workspaceId);
  const page = queryClient.getQueryData(queryKey);
  const query = queryClient.getQueryCache().find({ queryKey, exact: true });
  if (page === undefined || query === undefined) return undefined;
  return query.isStaleByTime(typeof staleTime === 'number' ? staleTime : 0)
    ? undefined
    : shellBrains(page);
}

function readRecentBrains(
  accountId: string,
  workspace: ShellWorkspace,
  freshness: ReadFreshness,
): Promise<BrainListRead> {
  const complete = freshness === 'cached' ? completeBrainList(accountId, workspace) : undefined;
  if (complete !== undefined) return Promise.resolve({ kind: 'listed', brains: complete });
  const options = shellQueries(accountId).lastOpenedReadyBrain(workspace.workspaceId);
  return readShellQuery(freshness === 'fresh' ? { ...options, staleTime: 0 } : options).then(
    (page): BrainListRead => ({ kind: 'listed', brains: shellBrains(page) }),
    (cause: unknown) => listFailed(workspace, cause),
  );
}

async function readRememberedBrain(
  accountId: string,
  workspace: ShellWorkspace,
  brainId: string,
  freshness: ReadFreshness,
): Promise<BrainListRead> {
  const options = shellQueries(accountId).brain(brainId);
  try {
    const brain = await readShellQuery(
      freshness === 'fresh' ? { ...options, staleTime: 0 } : options,
    );
    return {
      kind: 'listed',
      brains: brain.workspaceId === workspace.workspaceId ? [shellBrain(brain)] : [],
    };
  } catch (cause) {
    const { status } = classifyPublicApiError(cause);
    return status !== undefined && REFUSED_STATUSES.has(status)
      ? { kind: 'listed', brains: [] }
      : listFailed(workspace, cause);
  }
}

export async function readLandingBrains(
  accountId: string,
  workspace: ShellWorkspace,
  freshness: ReadFreshness,
): Promise<LandingBrainsRead> {
  const remembered = readLastOpenBrains({ accountId, workspaceId: workspace.workspaceId });
  const complete = freshness === 'cached' ? completeBrainList(accountId, workspace) : undefined;
  if (complete !== undefined) return { kind: 'listed', brains: complete, remembered };
  const reads = rememberedBrainOrder(remembered).map((brainId) =>
    readRememberedBrain(accountId, workspace, brainId, freshness),
  );
  reads.push(readRecentBrains(accountId, workspace, freshness));
  const brains: ShellBrain[] = [];
  for (const pending of reads) {
    const read = await pending;
    if (read.kind === 'failed') return read;
    brains.push(...read.brains);
    if (read.brains.some((brain) => brain.availability === 'ready')) break;
  }
  return { kind: 'listed', brains, remembered };
}

export async function findWorkspaceLanding(
  accountId: string,
  workspace: ShellWorkspace,
  freshness: ReadFreshness,
): Promise<BrainSwitchTarget | null> {
  const landing = deriveWorkspaceLanding(await readLandingBrains(accountId, workspace, freshness));
  if (landing.kind === 'home') return null;
  const { queryKey } = shellQueries(accountId).brains(workspace.workspaceId);
  return {
    workspace: workspace.alias,
    brain: landing.brain.alias,
    name: landing.brain.name,
    refreshBrains: () => void queryClient.invalidateQueries({ queryKey }),
    focus: 'stay',
  };
}

export async function findLandingWorkspace(
  accountId: string,
  workspaces: readonly ShellWorkspace[],
): Promise<LandingWorkspace> {
  const choice = deriveLandingWorkspace(
    workspaces.filter((workspace) => workspace.kind !== undefined),
    readLastWorkspace(accountId),
  );
  if (choice.kind !== 'compare-openings') return choice;
  return deriveLandingByOpenings(
    await Promise.all(
      choice.workspaces.map(async (workspace) => ({
        workspace,
        opened: classifyBrainsOpened(await readRecentBrains(accountId, workspace, 'cached')),
      })),
    ),
  );
}
