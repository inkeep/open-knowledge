import type {
  CloudFolderBranchProblem,
  CloudFolderBranchProposal,
  CloudFolderBranchSelection,
  CloudFolderGitRepository,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { Trans, useLingui } from '@lingui/react/macro';
import { useId } from 'react';
import { GitName } from '@/components/folder-sync/folder-sync-copy';
import {
  blockerCopy,
  branchName,
  branchProblemCopy,
  repositoryLabel,
} from '@/lib/cloud-folder-safety';

export type BranchChoices = ReadonlyMap<string, string>;

export function initialBranchChoices(proposal: CloudFolderBranchProposal | null): BranchChoices {
  const choices = new Map<string, string>();
  for (const repository of proposal?.repositories ?? []) {
    if (repository.suggestedRef !== null)
      choices.set(repository.coverageRoot, repository.suggestedRef);
  }
  return choices;
}

export function branchSelections(
  proposal: CloudFolderBranchProposal,
  choices: BranchChoices,
): CloudFolderBranchSelection[] | null {
  const selections: CloudFolderBranchSelection[] = [];
  for (const repository of proposal.repositories) {
    const branchRef = choices.get(repository.coverageRoot);
    if (branchRef === undefined) return null;
    selections.push({ coverageRoot: repository.coverageRoot, branchRef });
  }
  return selections;
}

export function branchChoicesComplete(
  proposal: CloudFolderBranchProposal | null,
  choices: BranchChoices,
): boolean {
  if (proposal?.confirmable !== true) return false;
  return branchSelections(proposal, choices) !== null;
}

function RepositoryRow({
  repository,
  chosen,
}: {
  repository: CloudFolderGitRepository;
  chosen: string | undefined;
}) {
  const labelId = useId();
  const repo = repositoryLabel(repository.coverageRoot);
  const branch = chosen === undefined ? null : branchName(chosen);
  return (
    <li
      className="flex min-w-0 flex-col gap-1.5 rounded-md border p-3"
      data-testid="cloud-folder-branch-repository"
      data-coverage-root={repository.coverageRoot}
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <span id={labelId} className="text-sm font-medium">
          {repo}
        </span>
        <span
          className="truncate font-mono text-xs text-muted-foreground"
          title={repository.worktreeRoot}
        >
          {repository.worktreeRoot}
        </span>
      </div>
      <p className="text-sm" data-testid="cloud-folder-branch-synced-from">
        {branch === null ? (
          <span>
            <Trans>No branch is checked out. Check one out in Git, then try again.</Trans>
          </span>
        ) : (
          <span>
            <Trans>
              Syncs from <GitName name={branch} />
            </Trans>
          </span>
        )}
      </p>
    </li>
  );
}

export function CloudFolderBranchPicker({
  proposal,
  choices,
  problems = [],
}: {
  proposal: CloudFolderBranchProposal;
  choices: BranchChoices;
  problems?: readonly CloudFolderBranchProblem[];
}) {
  const { t } = useLingui();
  const blockers = proposal.blockers.filter(
    (blocker) => blocker.kind !== 'detached' || !choices.has(blocker.coverageRoot),
  );
  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="cloud-folder-branch-picker">
      {proposal.repositories.length > 0 ? (
        <ul className="flex min-w-0 flex-col gap-2" aria-label={t`Git repositories in this folder`}>
          {proposal.repositories.map((repository) => (
            <RepositoryRow
              key={repository.coverageRoot}
              repository={repository}
              chosen={choices.get(repository.coverageRoot)}
            />
          ))}
        </ul>
      ) : null}
      {blockers.length > 0 ? (
        <ul
          className="flex flex-col gap-1 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm"
          aria-label={t`Problems to fix first`}
          data-testid="cloud-folder-branch-blockers"
        >
          {blockers.map((blocker) => (
            <li
              key={`${blocker.kind}:${'path' in blocker ? blocker.path : ''}:${'coverageRoot' in blocker ? blocker.coverageRoot : ''}`}
            >
              {blockerCopy(blocker)}
            </li>
          ))}
        </ul>
      ) : null}
      {problems.length > 0 ? (
        <div role="alert" data-testid="cloud-folder-branch-problems">
          <ul className="flex flex-col gap-1 text-sm text-destructive">
            {problems.map((problem) => (
              <li key={`${problem.kind}:${problem.coverageRoot ?? ''}:${problem.branchRef ?? ''}`}>
                {branchProblemCopy(problem)}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
