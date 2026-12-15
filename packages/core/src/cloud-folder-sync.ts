import type {
  CloudFolderGitAssociationEligibility,
  CloudFolderGitEligibilityState,
  CloudFolderSafetyHold,
} from './desktop-bridge.ts';
import { folderSyncAction } from './folder-sync-advice.ts';
import {
  FOLDER_SYNC_MAX_REPOSITORIES,
  type FolderSyncAction,
  type KnownFolderSync,
  type KnownFolderSyncPause,
} from './schemas/folder-sync.ts';

export type CloudFolderSyncRow = Pick<
  CloudFolderGitAssociationEligibility,
  'coverageRoot' | 'state' | 'expectedRef' | 'actualRef' | 'cause'
>;

interface ReportedCloudFolderSyncRow extends Omit<CloudFolderSyncRow, 'state'> {
  readonly state: string;
}

const GIT_ROW_STATES = {
  eligible: true,
  'selection-required': true,
  'branch-mismatch': true,
  detached: true,
  'established-ref-missing': true,
  'repository-unavailable': true,
  unverified: true,
  'submodule-unsupported': true,
} as const satisfies Record<CloudFolderGitEligibilityState, true>;

function isGitRowState(state: string): state is CloudFolderGitEligibilityState {
  return Object.hasOwn(GIT_ROW_STATES, state);
}

function knownRows(rows: readonly ReportedCloudFolderSyncRow[]): CloudFolderSyncRow[] {
  return rows.flatMap((row) => {
    const { state } = row;
    return isGitRowState(state) ? [{ ...row, state }] : [];
  });
}

export interface CloudFolderSyncRepository {
  readonly coverageRoot: string;
  readonly head: { readonly kind: 'branch'; readonly ref: string } | { readonly kind: string };
  readonly chosenRef: string | null;
}

const BRANCH_REF_PREFIX = 'refs/heads/';

function branchLabel(ref: string | null): string | null {
  if (ref === null) return null;
  return ref.startsWith(BRANCH_REF_PREFIX) ? ref.slice(BRANCH_REF_PREFIX.length) : ref;
}

function comparePaths(a: { readonly path: string }, b: { readonly path: string }): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

export function cloudFolderSyncPause(row: CloudFolderSyncRow): KnownFolderSyncPause | null {
  const base = {
    path: row.coverageRoot ?? '',
    lockedBranch: branchLabel(row.expectedRef),
    checkedOutBranch: branchLabel(row.actualRef),
  };
  switch (row.state) {
    case 'branch-mismatch':
      return { kind: 'mismatch', ...base };
    case 'detached':
      return { kind: 'detached', ...base };
    case 'established-ref-missing':
      return { kind: 'ref_missing', ...base };
    case 'selection-required':
      return { kind: 'repository_changed', ...base };
    case 'repository-unavailable':
      return { kind: 'git_removed', ...base };
    case 'submodule-unsupported':
      return { kind: 'submodule', ...base };
    case 'unverified':
      if (row.cause === 'git-settling') return null;
      return { kind: row.cause === 'operation-in-progress' ? 'busy' : 'unreadable', ...base };
    case 'eligible':
      return null;
    default:
      return assertNever(row.state);
  }
}

function assertNever(state: never): never {
  throw new TypeError(`unhandled Git eligibility state: ${String(state)}`);
}

function pausesOf(rows: readonly CloudFolderSyncRow[]): KnownFolderSyncPause[] {
  return rows
    .flatMap((row) => cloudFolderSyncPause(row) ?? [])
    .sort(comparePaths)
    .slice(0, FOLDER_SYNC_MAX_REPOSITORIES);
}

export function cloudFolderSyncOf(coverage: {
  readonly repositories: readonly CloudFolderSyncRepository[];
  readonly associations: readonly ReportedCloudFolderSyncRow[];
}): KnownFolderSync {
  const repositories = coverage.repositories
    .map((repository) => ({
      path: repository.coverageRoot,
      lockedBranch: branchLabel(repository.chosenRef),
      checkedOutBranch:
        repository.head.kind === 'branch' && 'ref' in repository.head
          ? branchLabel(repository.head.ref)
          : null,
    }))
    .sort(comparePaths)
    .slice(0, FOLDER_SYNC_MAX_REPOSITORIES);
  const [first, ...rest] = pausesOf(knownRows(coverage.associations));
  if (first === undefined) return { kind: 'syncing', repositories };
  const pauses = [first, ...rest];
  const action = folderSyncAction(pauses, coverage.repositories.length);
  return { kind: 'paused', repositories, pauses, action };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nullableText(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function holdRows(hold: CloudFolderSafetyHold): CloudFolderSyncRow[] {
  const raw = hold.detail.associations;
  if (typeof raw !== 'string') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((entry: unknown) =>
    isRecord(entry) && typeof entry.state === 'string' && isGitRowState(entry.state)
      ? [
          {
            coverageRoot: nullableText(entry.coverageRoot),
            state: entry.state,
            expectedRef: nullableText(entry.expectedRef),
            actualRef: nullableText(entry.actualRef),
            cause: nullableText(entry.cause),
          },
        ]
      : [],
  );
}

export interface CloudFolderGitPause {
  readonly pauses: readonly KnownFolderSyncPause[];
  readonly action: FolderSyncAction | null;
}

export function cloudFolderGitPause(hold: CloudFolderSafetyHold): CloudFolderGitPause | null {
  const rows = holdRows(hold);
  const pauses = pausesOf(rows);
  if (pauses.length === 0) return null;
  const repositories = new Set(
    rows.flatMap(({ coverageRoot, state }) =>
      coverageRoot === null || state === 'repository-unavailable' ? [] : [coverageRoot],
    ),
  );
  return { pauses, action: folderSyncAction(pauses, repositories.size) };
}

export function isCloudFolderLockUnreadable(hold: CloudFolderSafetyHold): boolean {
  return (
    hold.kind === 'state-repair-needed' &&
    [hold, ...(hold.causes ?? [])].some(
      ({ detail }) => detail.source === 'git-coverage' && detail.cause === 'git-policy-unreadable',
    )
  );
}
