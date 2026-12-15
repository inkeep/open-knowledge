import {
  type CloudFolderGitCoverage,
  type CloudFolderSafety,
  cloudFolderSyncOf,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { Trans, useLingui } from '@lingui/react/macro';
import { useEffect, useState } from 'react';
import {
  CloudFolderBranchesDialog,
  checkedOutBranches,
} from '@/components/cloud/CloudFolderBranchDialog';
import { GitRepositoryBranchList } from '@/components/cloud/GitRepositoryBranchList';
import { SyncBranchesInsteadLabel } from '@/components/folder-sync/folder-sync-copy';
import { Button } from '@/components/ui/base-button';
import { branchName } from '@/lib/cloud-folder-safety';
import { fetchCloudFolderGitCoverage } from '@/lib/cloud-folder-state';
import { SettingsActionRow, SettingsRowLabel } from '@/settings/kit/settings-action-row';
import { SETTINGS_ROW_DESCRIPTION_CLASS } from '@/settings/kit/settings-row-classes';

async function readCoverage(brainUrl: string): Promise<CloudFolderGitCoverage | null> {
  const result = await fetchCloudFolderGitCoverage(brainUrl);
  return result.ok ? result.coverage : null;
}

function branchHolds(safety: CloudFolderSafety | null | undefined) {
  return (
    safety?.holds.filter(
      ({ kind }) => kind === 'branch-selection-required' || kind === 'branch-mismatch',
    ) ?? []
  );
}

function branchHoldsSignature(safety: CloudFolderSafety | null | undefined): string {
  return JSON.stringify(branchHolds(safety));
}

export function CloudFolderBranchesRow({
  projectUrl: brainUrl,
  busy,
  safety,
}: {
  readonly projectUrl: string;
  readonly busy: boolean;
  readonly safety: CloudFolderSafety | null | undefined;
}) {
  const { t } = useLingui();
  const [coverage, setCoverage] = useState<CloudFolderGitCoverage | null>(null);
  const [open, setOpen] = useState(false);
  const [confirmedReads, setConfirmedReads] = useState(0);
  const branchHeld = branchHolds(safety).length > 0;
  const heldSignature = branchHoldsSignature(safety);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Branch holds changing outside this row, or a confirmed branch choice, invalidate the bridge read.
  useEffect(() => {
    let active = true;
    void readCoverage(brainUrl).then((read) => {
      if (active && read !== null) setCoverage(read);
    });
    return () => {
      active = false;
    };
  }, [brainUrl, heldSignature, confirmedReads]);

  if (coverage === null || coverage.repositories.length === 0) return null;
  const chosen = coverage.repositories.flatMap((repository) => {
    const branch = branchName(repository.chosenRef);
    return branch === null
      ? []
      : [{ coverageRoot: repository.coverageRoot, worktreeRoot: repository.worktreeRoot, branch }];
  });
  return (
    <SettingsActionRow
      entry={null}
      action={
        branchHeld || coverage.eligibility === 'eligible' ? null : (
          <Button variant="outline-mono" size="sm" disabled={busy} onClick={() => setOpen(true)}>
            <SyncBranchesInsteadLabel branches={checkedOutBranches(cloudFolderSyncOf(coverage))} />
          </Button>
        )
      }
    >
      <SettingsRowLabel label={<Trans>Git branches</Trans>} />
      <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>
        <Trans>
          This brain syncs from the branch each repository had checked out when sync started.
          Switching any of them pauses sync for the whole folder until you switch the brain to the
          new branch or switch back.
        </Trans>
      </p>
      {chosen.length === 0 ? (
        <p className="text-sm">
          <Trans>Doesn't sync from a branch yet</Trans>
        </p>
      ) : (
        <div className="mt-2">
          <GitRepositoryBranchList
            entries={chosen}
            label={t`Git repositories in this folder`}
            testIdPrefix="settings-cloud-folder-branch"
            listTestId="settings-cloud-folder-branches-list"
            framed={false}
          />
        </div>
      )}
      <CloudFolderBranchesDialog
        projectUrl={brainUrl}
        open={open}
        onOpenChange={setOpen}
        onConfirmed={(status) => {
          if (branchHoldsSignature(status) === heldSignature) {
            setConfirmedReads((reads) => reads + 1);
          }
        }}
      />
    </SettingsActionRow>
  );
}
