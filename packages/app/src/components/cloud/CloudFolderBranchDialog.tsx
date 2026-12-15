import {
  type CloudFolderBranchProblem,
  type CloudFolderBranchProposal,
  type CloudFolderBranchRequest,
  type CloudFolderBranchSelection,
  type CloudFolderSafety,
  cloudFolderSyncOf,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { FolderSync } from '@inkeep/openknowledge-core/schemas/cc1';
import { Trans, useLingui } from '@lingui/react/macro';
import { type ReactNode, useEffect, useReducer, useRef, useState } from 'react';
import { useFailureToast } from '@/components/failure-toast';
import {
  SyncBranchesInsteadLabel,
  SyncBranchesInsteadTitle,
} from '@/components/folder-sync/folder-sync-copy';
import { DialogFailureMessage } from '@/components/notice-message';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Spinner } from '@/components/ui/spinner';
import { headLabel, repositoryLabel, safetyRefusalCopy } from '@/lib/cloud-folder-safety';
import {
  answerCloudFolderBranchRequest,
  confirmCloudFolderBranches,
  fetchCloudFolderGitCoverage,
  subscribeCloudFolderBranchRequests,
} from '@/lib/cloud-folder-state';
import {
  type BranchChoices,
  branchChoicesComplete,
  branchSelections,
  CloudFolderBranchPicker,
  initialBranchChoices,
} from './CloudFolderBranchPicker';
import {
  type BranchDialogLabel,
  branchDialogLabel,
  branchDialogRefusal,
  canConfirmBranches,
  LOADING_BRANCHES,
  transitionBranchDialog,
} from './cloud-folder-branch-state';

const NO_CHOICES: BranchChoices = new Map();

export function checkedOutBranches(folderSync: FolderSync | null): string[] {
  return [
    ...new Set(
      folderSync?.repositories.flatMap(({ checkedOutBranch }) =>
        checkedOutBranch === null ? [] : [checkedOutBranch],
      ) ?? [],
    ),
  ];
}

function coverageChanges(
  before: CloudFolderBranchProposal,
  after: CloudFolderBranchProposal,
): string[] {
  const lines: string[] = [];
  const previous = new Map(before.repositories.map((repo) => [repo.coverageRoot, repo]));
  const next = new Map(after.repositories.map((repo) => [repo.coverageRoot, repo]));
  for (const [root, repo] of next) {
    const label = repositoryLabel(root);
    const old = previous.get(root);
    if (old === undefined) {
      lines.push(`+ ${label}`);
      continue;
    }
    const was = headLabel(old.head);
    const now = headLabel(repo.head);
    if (was !== now) lines.push(`${label}: ${was} → ${now}`);
  }
  for (const root of previous.keys()) if (!next.has(root)) lines.push(`− ${repositoryLabel(root)}`);
  return lines;
}

function BranchDialogView({
  open,
  title,
  description,
  state,
  proposal,
  loading,
  busy,
  confirmable,
  error,
  notice,
  changes,
  problems,
  choices,
  confirmLabel,
  onConfirm,
  onCancel,
  onRetry,
}: {
  open: boolean;
  title: ReactNode;
  description: string;
  state?: BranchDialogLabel;
  proposal: CloudFolderBranchProposal | null;
  loading: boolean;
  busy: boolean;
  confirmable: boolean;
  error: string | null;
  notice: string | null;
  changes: readonly string[];
  problems: readonly CloudFolderBranchProblem[];
  choices: BranchChoices;
  confirmLabel: ReactNode;
  onConfirm: () => void;
  onCancel: () => void;
  onRetry?: () => void;
}) {
  const titleRef = useRef<HTMLHeadingElement>(null);
  const blocked = proposal !== null && !proposal.confirmable;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onCancel();
      }}
    >
      <DialogContent
        className="sm:max-w-lg"
        data-testid="cloud-folder-branch-dialog"
        data-cloud-folder-branch-state={state}
      >
        <DialogHeader>
          <DialogTitle ref={titleRef} tabIndex={-1}>
            {title}
          </DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-3">
          {loading ? (
            <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
              <Spinner />
              <Trans>Checking the Git repositories in this folder</Trans>
            </p>
          ) : proposal === null ? null : (
            <CloudFolderBranchPicker proposal={proposal} choices={choices} problems={problems} />
          )}
          {notice === null ? null : (
            <div
              role="status"
              className="flex flex-col gap-1 rounded-md border bg-muted/40 px-3 py-2 text-sm"
              data-testid="cloud-folder-branch-notice"
            >
              <p>{notice}</p>
              {changes.length > 0 ? (
                <ul className="font-mono text-xs" data-testid="cloud-folder-branch-changes">
                  {changes.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          )}
          {error === null ? null : (
            <DialogFailureMessage>
              <p
                role="alert"
                className="text-sm text-destructive"
                data-testid="cloud-folder-branch-error"
              >
                {error}
              </p>
            </DialogFailureMessage>
          )}
          {error !== null && onRetry !== undefined ? (
            <Button
              variant="outline"
              disabled={loading || busy}
              onClick={() => {
                titleRef.current?.focus();
                onRetry();
              }}
            >
              <Trans>Recheck Git repositories</Trans>
            </Button>
          ) : null}
          <p className="text-xs text-muted-foreground">
            <Trans>
              Folder sync never checks out, creates or changes branches. Git stays in your hands.
            </Trans>
          </p>
        </DialogBody>
        <DialogFooter>
          <Button
            variant="outline"
            disabled={busy}
            onClick={onCancel}
            data-testid="cloud-folder-branch-cancel"
          >
            {blocked ? <Trans>Close</Trans> : <Trans>Cancel</Trans>}
          </Button>
          {blocked ? null : (
            <Button
              disabled={!confirmable || busy || loading}
              onClick={onConfirm}
              data-testid="cloud-folder-branch-confirm"
            >
              {busy ? <Spinner /> : null}
              <span>{confirmLabel}</span>
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface BranchesDialogProps {
  projectUrl: string;
  onClose: () => void;
  onConfirmed?: (status: CloudFolderSafety) => void;
}

function BranchesDialogSession({
  projectUrl: brainUrl,
  onClose,
  onConfirmed,
}: BranchesDialogProps) {
  const { t } = useLingui();
  const [session, send] = useReducer(transitionBranchDialog, LOADING_BRANCHES);
  const refusal = branchDialogRefusal(session);
  const error = refusal === null ? null : safetyRefusalCopy(refusal);
  useFailureToast(error);
  const loadRound = session.kind === 'loading' ? session : null;

  useEffect(() => {
    if (loadRound === null) return;
    let cancelled = false;
    void fetchCloudFolderGitCoverage(brainUrl).then((result) => {
      if (cancelled) return;
      send(
        result.ok
          ? { kind: 'coverage-loaded', coverage: result.coverage, status: result.status }
          : { kind: 'coverage-failed', reason: result.reason },
      );
    });
    return () => {
      cancelled = true;
    };
  }, [brainUrl, loadRound]);

  const onConfirm = () => {
    if (session.kind !== 'ready' || !canConfirmBranches(session)) return;
    const { coverage, status } = session;
    if (status.bindingId === null) return;
    const selections = branchSelections(coverage, initialBranchChoices(coverage));
    if (selections === null) return;
    send({ kind: 'confirm-chosen' });
    void confirmCloudFolderBranches(brainUrl, {
      bindingId: status.bindingId,
      generation: status.generation,
      coverageRevision: coverage.coverageRevision,
      selections,
    }).then((result) => {
      if (result.ok) {
        send({ kind: 'confirm-accepted' });
        onConfirmed?.(result.status);
        onClose();
        return;
      }
      send({ kind: 'confirm-refused', reason: result.reason, problems: result.problems });
    });
  };

  const ready = session.kind === 'ready' ? session : null;
  const reloaded = ready?.reloaded ?? null;
  const folderSync = ready === null ? null : cloudFolderSyncOf(ready.coverage);
  const resume = folderSync?.kind === 'paused' && folderSync.action === 'resume';
  const branches = checkedOutBranches(folderSync);

  return (
    <BranchDialogView
      open={true}
      title={resume ? t`Resume sync` : <SyncBranchesInsteadTitle branches={branches} />}
      description={
        resume
          ? t`This brain will take the folder's files as they are now. Edits you made here since sync paused are merged in; where they conflict, both versions are kept. Files only in the folder are added. Pages that aren't in the folder are removed from this brain, unless you edited them while sync was paused.`
          : t`This brain will take the files of each repository's checked-out branch. Edits you made here since sync paused are merged in; where they conflict, both versions are kept. Files only on the branch are added. Pages that aren't on the branch are removed from this brain, unless you edited them while sync was paused.`
      }
      state={branchDialogLabel(session)}
      proposal={ready?.coverage ?? null}
      loading={session.kind === 'loading'}
      busy={ready?.confirm.kind === 'confirming'}
      confirmable={canConfirmBranches(session)}
      error={error}
      notice={reloaded === null ? null : safetyRefusalCopy(reloaded.why)}
      changes={
        reloaded === null || ready === null
          ? []
          : coverageChanges(reloaded.previous, ready.coverage)
      }
      problems={ready?.confirm.kind === 'refused' ? ready.confirm.problems : []}
      choices={ready === null ? NO_CHOICES : initialBranchChoices(ready.coverage)}
      confirmLabel={resume ? t`Resume sync` : <SyncBranchesInsteadLabel branches={branches} />}
      onConfirm={onConfirm}
      onCancel={onClose}
      {...(session.kind === 'load-failed'
        ? { onRetry: () => send({ kind: 'recheck-chosen' }) }
        : {})}
    />
  );
}

export function CloudFolderBranchesDialog({
  projectUrl: brainUrl,
  open,
  onOpenChange,
  onConfirmed,
}: {
  projectUrl: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirmed?: (status: CloudFolderSafety) => void;
}) {
  if (!open) return null;
  return (
    <BranchesDialogSession
      projectUrl={brainUrl}
      onClose={() => onOpenChange(false)}
      {...(onConfirmed === undefined ? {} : { onConfirmed })}
    />
  );
}

function sendBranchAnswer(
  pending: { current: string | null },
  requestId: string,
  selections: readonly CloudFolderBranchSelection[] | null,
): void {
  if (pending.current === requestId) pending.current = null;
  void answerCloudFolderBranchRequest({ requestId, selections });
}

export function CloudFolderBranchRequestHost() {
  const { t } = useLingui();
  const [request, setRequest] = useState<CloudFolderBranchRequest | null>(null);
  const pending = useRef<string | null>(null);

  useEffect(() => {
    const unsubscribe = subscribeCloudFolderBranchRequests((next) => {
      const previous = pending.current;
      if (previous !== null) sendBranchAnswer(pending, previous, null);
      pending.current = next.requestId;
      setRequest(next);
    });
    return () => {
      unsubscribe();
      const left = pending.current;
      if (left !== null) sendBranchAnswer(pending, left, null);
    };
  }, []);

  if (request === null) return null;
  const folder = request.folder;
  const choices = initialBranchChoices(request.proposal);
  const close = (selections: readonly CloudFolderBranchSelection[] | null) => {
    sendBranchAnswer(pending, request.requestId, selections);
    setRequest(null);
  };
  return (
    <BranchDialogView
      open={true}
      title={
        request.proposal.confirmable ? t`Sync these branches` : t`This folder can't be synced yet`
      }
      description={t`Each Git repository in ${folder} syncs from the branch it has checked out. If a repository switches to another branch, sync pauses for the whole folder until you switch the brain to it or switch back.`}
      proposal={request.proposal}
      loading={false}
      busy={false}
      confirmable={branchChoicesComplete(request.proposal, choices)}
      error={null}
      notice={null}
      changes={[]}
      problems={[]}
      choices={choices}
      confirmLabel={t`Sync these branches`}
      onConfirm={() => close(branchSelections(request.proposal, choices))}
      onCancel={() => close(null)}
    />
  );
}
