import {
  FOLDER_SYNC_SWITCH_TIMEOUT_MS,
  FolderSyncSwitchRefusalSchema,
} from '@inkeep/openknowledge-core/local-api';
import {
  classifyPublicApiError,
  publicApiChangeMayHaveApplied,
} from '@inkeep/openknowledge-core/public-api';
import {
  FOLDER_SYNC_ACTIONS,
  type FolderSync,
  type FolderSyncPause,
} from '@inkeep/openknowledge-core/schemas/cc1';
import { getBrainScopeGeneration } from './brain-scope';
import { setFolderSync } from './folder-sync-store';
import { connectLocalApi } from './local-api-client';

interface ConfirmedBranch {
  readonly path: string;
  readonly branch: string;
}

export type FolderSyncWayOut =
  | {
      readonly action: 'switch';
      readonly branches: readonly [string, ...string[]];
      readonly expected: string | undefined;
      readonly confirmed: readonly ConfirmedBranch[];
    }
  | {
      readonly action: 'repair';
      readonly branch: string | null;
      readonly expected: string | undefined;
      readonly confirmed: readonly ConfirmedBranch[];
    }
  | { readonly action: 'resume' };

export type FolderSyncSwitchAnswer =
  | { readonly kind: 'switched' }
  | { readonly kind: 'refused'; readonly reasons: readonly FolderSyncPause[] }
  | { readonly kind: 'not-checked-out'; readonly branch: string }
  | { readonly kind: 'may-have-applied' }
  | { readonly kind: 'failed' };

export function folderSyncWayOut(folderSync: FolderSync | null): FolderSyncWayOut | null {
  if (folderSync?.kind !== 'paused') return null;
  switch (FOLDER_SYNC_ACTIONS.find((known) => known === folderSync.action)) {
    case undefined:
      return null;
    case 'resume':
      return { action: 'resume' };
    case 'switch': {
      const checkedOut = distinct(folderSync.repositories.map((r) => r.checkedOutBranch));
      const moved = distinct(
        folderSync.repositories.map((r) =>
          r.checkedOutBranch === r.lockedBranch ? null : r.checkedOutBranch,
        ),
      );
      const [first, ...rest] = moved.length > 0 ? moved : checkedOut;
      if (first === undefined) return null;
      const [only, ...others] = checkedOut;
      const confirmed = folderSync.repositories.flatMap(({ path, checkedOutBranch }) =>
        checkedOutBranch === null ? [] : [{ path, branch: checkedOutBranch }],
      );
      if (folderSync.pauses.some(({ kind }) => kind === 'lock_unreadable'))
        return {
          action: 'repair',
          branch: folderSync.repositories.length > 1 ? null : first,
          expected: others.length === 0 ? only : undefined,
          confirmed,
        };
      return {
        action: 'switch',
        branches: [first, ...rest],
        expected: others.length === 0 ? only : undefined,
        confirmed,
      };
    }
  }
}

function distinct(branches: readonly (string | null)[]): string[] {
  return [...new Set(branches.filter((branch) => branch !== null))];
}

export function lockedBranchesOf(folderSync: FolderSync | null): readonly string[] {
  return distinct((folderSync?.repositories ?? []).map(({ lockedBranch }) => lockedBranch));
}

function switchRequest(wayOut: FolderSyncWayOut) {
  if (wayOut.action === 'resume') return {};
  if (wayOut.expected !== undefined) return { branch: wayOut.expected };
  const [first, ...rest] = wayOut.confirmed;
  return first === undefined ? {} : { repositories: [first, ...rest] };
}

function refusedAnswer(error: unknown): FolderSyncSwitchAnswer | undefined {
  const failure = classifyPublicApiError(error);
  if (!failure.defined || failure.code !== 'CONFLICT') return undefined;
  const refusal = FolderSyncSwitchRefusalSchema.safeParse(failure.data).data;
  switch (refusal?.reason) {
    case undefined:
      return undefined;
    case 'blocked_by_git':
      return { kind: 'refused', reasons: refusal.pauses };
    case 'not_checked_out':
      return { kind: 'not-checked-out', branch: refusal.branch };
  }
}

export async function requestFolderSyncSwitch(
  wayOut: FolderSyncWayOut,
): Promise<FolderSyncSwitchAnswer> {
  const generation = getBrainScopeGeneration();
  try {
    const api = await connectLocalApi({
      validation: 'full',
      timeoutMs: FOLDER_SYNC_SWITCH_TIMEOUT_MS,
    });
    if (api === undefined) return { kind: 'failed' };
    const answer = await api.folderSync.switch(switchRequest(wayOut));
    if (generation === getBrainScopeGeneration()) setFolderSync(answer.folderSync);
    return { kind: 'switched' };
  } catch (error) {
    const refused = refusedAnswer(error);
    if (refused !== undefined) return refused;
    console.warn('[folder-sync] switching the brain to the checked-out branch failed', { error });
    return publicApiChangeMayHaveApplied(classifyPublicApiError(error))
      ? { kind: 'may-have-applied' }
      : { kind: 'failed' };
  }
}

export function folderSyncFollowsGit(folderSync: FolderSync | null): boolean {
  return (
    folderSync !== null && (folderSync.repositories.length > 0 || folderSync.kind === 'paused')
  );
}
