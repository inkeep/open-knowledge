import type { FolderSyncPause } from '@inkeep/openknowledge-core/schemas/cc1';
import { Trans, useLingui } from '@lingui/react/macro';
import { i18n } from '@/lib/i18n';

export function GitName({ name }: { readonly name: string }) {
  return (
    <code className="font-mono font-medium normal-case wrap-anywhere" dir="ltr" translate="no">
      {name}
    </code>
  );
}

export function BranchList({ branches }: { readonly branches: readonly string[] }) {
  const parts = new Intl.ListFormat(i18n.locale, { style: 'long', type: 'conjunction' })
    .formatToParts(branches)
    .map((part, index) => ({ ...part, key: `${index}:${part.value}` }));
  return parts.map((part) =>
    part.type === 'element' ? <GitName key={part.key} name={part.value} /> : part.value,
  );
}

export function SyncBranchesInsteadLabel({ branches }: { readonly branches: readonly string[] }) {
  return branches.length === 0 ? (
    <Trans>Sync from the checked-out branches</Trans>
  ) : (
    <Trans>
      Sync <BranchList branches={branches} /> instead
    </Trans>
  );
}

export function SyncBranchesInsteadTitle({ branches }: { readonly branches: readonly string[] }) {
  return branches.length === 0 ? (
    <Trans>Sync from the checked-out branches?</Trans>
  ) : (
    <Trans>
      Sync <BranchList branches={branches} /> instead?
    </Trans>
  );
}

export function lockUnreadablePause(
  pauses: readonly FolderSyncPause[],
): FolderSyncPause | undefined {
  return pauses.find(({ kind }) => kind === 'lock_unreadable');
}

export function LockUnreadableText({
  pause,
  canSwitch,
}: {
  readonly pause: FolderSyncPause;
  readonly canSwitch: boolean;
}) {
  return (
    <>
      <FolderSyncPauseText pause={pause} />
      {canSwitch ? null : (
        <span>
          {' '}
          <Trans>Check out a branch to resume sync.</Trans>
        </span>
      )}
    </>
  );
}

function useWhere(path: string): string {
  const { t } = useLingui();
  return path === '' ? t`The folder` : t`The repository at ${path}`;
}

export function FolderSyncPauseText({ pause }: { readonly pause: FolderSyncPause }) {
  const where = useWhere(pause.path);
  const { lockedBranch, checkedOutBranch } = pause;
  switch (pause.kind) {
    case 'lock_unreadable':
      return (
        <Trans>
          Sync is paused. This brain's record of which branch it syncs from can't be read.
        </Trans>
      );
    case 'mismatch':
      return lockedBranch === null || checkedOutBranch === null ? (
        <Trans>{where} is on another branch than the one this brain syncs from.</Trans>
      ) : (
        <Trans>
          {where} is on <GitName name={checkedOutBranch} />; this brain syncs from{' '}
          <GitName name={lockedBranch} />.
        </Trans>
      );
    case 'ref_missing':
      return lockedBranch === null ? (
        <Trans>{where} no longer has the branch this brain syncs from.</Trans>
      ) : (
        <Trans>
          <GitName name={lockedBranch} /> no longer exists.
        </Trans>
      );
    case 'detached':
      return <Trans>{where} has no branch checked out. Check out a branch to resume sync.</Trans>;
    case 'repository_changed':
      return (
        <Trans>{where} is now a different Git repository than the one this brain syncs from.</Trans>
      );
    case 'git_removed':
      return <Trans>{where} no longer has a Git repository.</Trans>;
    case 'busy':
      return (
        <Trans>
          {where} has a Git operation in progress, such as a merge or rebase. Sync resumes when it
          ends.
        </Trans>
      );
    case 'unreadable':
      return <Trans>{where} has Git data that can't be read.</Trans>;
    case 'submodule':
      return (
        <Trans>
          The folder holds a Git submodule at <GitName name={pause.path} />, which folder sync can't
          follow. Remove the submodule to resume sync.
        </Trans>
      );
  }
}
