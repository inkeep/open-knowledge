import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { AlertTriangle, Check, ChevronRight, Folder } from 'lucide-react';
import { type ReactNode, useId } from 'react';
import { GitRepositoryBranchList } from '@/components/cloud/GitRepositoryBranchList';
import { CopyValue } from '@/components/copy/CopyValue';
import { Button } from '@/components/ui/base-button';
import {
  COLLAPSIBLE_CONTENT_MOTION,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/base-collapsible';
import type { CloudConvertReadyPreview } from '@/lib/cloud-convert';
import { blockerCopy, branchName } from '@/lib/cloud-folder-safety';
import type { CloudConvertStaysLocalItem } from '@/lib/desktop-bridge-types';
import { PathItems } from './AddToCloudWaiting';
import {
  BLOCKER_COPY,
  CATEGORY_LABELS,
  otherAppBlockerCopy,
  STAYS_LOCAL_LABELS,
  tooLargeFileLabel,
} from './add-to-cloud-copy';

const MOVE_EXAMPLES_SHOWN = 3;

const STAYS_LOCAL_GROUP_AT = 8;

interface AddToCloudReviewProps {
  preview: CloudConvertReadyPreview;
  blockersHeadingId: string;
  branchProblemsId: string;
  checking: boolean;
  onCheckAgain: () => void;
  waitingSection: ReactNode;
}

function visibleMoveCategories(preview: CloudConvertReadyPreview) {
  return preview.moves.filter((category) => category.key === 'documents' || category.count > 0);
}

export function convertNeedsBranches(preview: CloudConvertReadyPreview): boolean {
  const branches = preview.branches ?? null;
  return branches !== null && (branches.repositories.length > 0 || branches.blockers.length > 0);
}

function shownBranchProblems(preview: CloudConvertReadyPreview) {
  const branches = preview.branches ?? null;
  const suggestedRoots = new Set(
    (branches?.repositories ?? [])
      .filter((repository) => repository.suggestedRef !== null)
      .map((repository) => repository.coverageRoot),
  );
  return (branches?.blockers ?? []).filter(
    (blocker) => blocker.kind !== 'detached' || !suggestedRoots.has(blocker.coverageRoot),
  );
}

export function branchProblemsBlock(preview: CloudConvertReadyPreview): boolean {
  return preview.branches?.confirmable === false && shownBranchProblems(preview).length > 0;
}

function SectionHeading({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <h3 id={id} className="text-sm font-medium text-foreground">
      {children}
    </h3>
  );
}

function StaysLocalPath({ path }: { path: string }) {
  const shown = escapeNameForDisplay(path);
  const cut = shown.lastIndexOf('/');
  return (
    <li className="py-1 ps-9.5 pe-3 text-sm">
      <bdi dir="ltr" translate="no" className="wrap-anywhere">
        {cut === -1 ? null : (
          <span className="text-muted-foreground">{shown.slice(0, cut + 1)}</span>
        )}
        <span>{shown.slice(cut + 1)}</span>
      </bdi>
    </li>
  );
}

function StaysLocalFiles({
  item,
  numberFormat,
}: {
  item: CloudConvertStaysLocalItem;
  numberFormat: Intl.NumberFormat;
}) {
  const hidden = Math.max(0, item.count - item.examples.length);
  const grouped = item.examples.length > STAYS_LOCAL_GROUP_AT;
  const groups = new Map<string, string[]>();
  for (const path of item.examples) {
    const slash = grouped ? path.indexOf('/') : -1;
    const folder = slash === -1 ? '' : path.slice(0, slash);
    groups.set(folder, [...(groups.get(folder) ?? []), path]);
  }
  const folderCounts = new Map(item.folders.map((entry) => [entry.folder, entry.count]));
  const folderIdPrefix = useId();
  return (
    <div className="flex flex-col gap-1.5">
      {[...groups].map(([folder, paths], index) =>
        folder === '' ? (
          <ul key="" className="flex flex-col">
            {paths.map((path) => (
              <StaysLocalPath key={path} path={path} />
            ))}
          </ul>
        ) : (
          <div key={folder} className="flex flex-col">
            <div className="flex items-center gap-2.5 py-1 ps-3 pe-[calc(--spacing(3)-var(--scrollbar-width,0px))] text-sm font-medium">
              <Folder aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
              <bdi
                id={`${folderIdPrefix}-${index}`}
                dir="ltr"
                translate="no"
                className="min-w-0 flex-1 wrap-anywhere"
              >
                {escapeNameForDisplay(folder)}
              </bdi>
              <span className="font-normal tabular-nums text-muted-foreground">
                {numberFormat.format(folderCounts.get(folder) ?? paths.length)}
              </span>
            </div>
            <ul aria-labelledby={`${folderIdPrefix}-${index}`} className="flex flex-col">
              {paths.map((path) => (
                <StaysLocalPath key={path} path={path.slice(folder.length + 1)} />
              ))}
            </ul>
          </div>
        ),
      )}
      {hidden > 0 ? (
        <p className="ps-9.5 text-1sm text-muted-foreground">
          <Plural value={hidden} one="and # more" other="and # more" />
        </p>
      ) : null}
    </div>
  );
}

function StaysLocalRow({
  item,
  label,
  numberFormat,
}: {
  item: CloudConvertStaysLocalItem;
  label: string;
  numberFormat: Intl.NumberFormat;
}) {
  const count =
    item.count > 0 ? (
      <span className="text-sm tabular-nums text-muted-foreground">
        {numberFormat.format(item.count)}
      </span>
    ) : null;
  if (item.examples.length === 0) {
    return (
      <li
        className="flex items-center gap-2.5 px-3 py-2"
        data-testid={`add-to-cloud-stays-${item.kind}`}
      >
        <span aria-hidden="true" className="size-4 shrink-0" />
        <span className="flex-1 text-sm">{label}</span>
        {count}
      </li>
    );
  }
  return (
    <li data-testid={`add-to-cloud-stays-${item.kind}`}>
      <Collapsible>
        <CollapsibleTrigger
          className="group flex w-full items-center gap-2.5 px-3 py-2 text-start outline-none hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset"
          data-testid={`add-to-cloud-stays-${item.kind}-toggle`}
        >
          <ChevronRight
            aria-hidden="true"
            className="size-4 shrink-0 text-muted-foreground transition-transform group-data-panel-open:rotate-90 motion-reduce:transition-none"
          />
          <span className="flex-1 text-sm">{label}</span>
          {count}
        </CollapsibleTrigger>
        <CollapsibleContent className={COLLAPSIBLE_CONTENT_MOTION}>
          <section
            ref={(node) => {
              node?.style.setProperty(
                '--scrollbar-width',
                `${node.offsetWidth - node.clientWidth}px`,
              );
            }}
            aria-label={label}
            className="subtle-scrollbar scroll-fade-mask max-h-68 overflow-y-auto border-t border-border bg-muted/30 py-2"
            data-testid={`add-to-cloud-stays-${item.kind}-files`}
          >
            <StaysLocalFiles item={item} numberFormat={numberFormat} />
          </section>
        </CollapsibleContent>
      </Collapsible>
    </li>
  );
}

export function AddToCloudReview({
  preview,
  blockersHeadingId,
  branchProblemsId,
  checking,
  onCheckAgain,
  waitingSection,
}: AddToCloudReviewProps) {
  const { t, i18n } = useLingui();
  const idPrefix = useId();
  const movesHeadingId = `${idPrefix}-moves`;
  const staysHeadingId = `${idPrefix}-stays`;
  const branchesHeadingId = `${idPrefix}-branches`;
  const branches = preview.branches ?? null;
  const numberFormat = new Intl.NumberFormat(i18n.locale || undefined);
  const visibleMoves = visibleMoveCategories(preview);
  const privateFromOthers = preview.privateCommentsFromOthers;
  const branchBlockers = shownBranchProblems(preview);
  const branchProblemsFirst = branchProblemsBlock(preview);
  const branchProblemList =
    branchBlockers.length > 0 ? (
      <ul
        id={branchProblemsFirst ? branchProblemsId : undefined}
        className={
          branchProblemsFirst
            ? 'flex flex-col gap-1 text-foreground wrap-anywhere'
            : 'flex flex-col gap-1 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm'
        }
        aria-label={branchProblemsFirst ? undefined : t`Problems to fix first`}
        data-testid="add-to-cloud-branch-blockers"
      >
        {branchBlockers.map((blocker) => (
          <li
            key={`${blocker.kind}:${'path' in blocker ? blocker.path : ''}:${'coverageRoot' in blocker ? blocker.coverageRoot : ''}`}
          >
            {blockerCopy(blocker)}
          </li>
        ))}
      </ul>
    ) : null;

  return (
    <div className="flex flex-col gap-6" data-testid="add-to-cloud-review">
      {preview.blockers.length > 0 || branchProblemsFirst ? (
        <section
          aria-labelledby={blockersHeadingId}
          className="flex flex-col gap-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-3 text-sm"
          data-testid="add-to-cloud-blockers"
        >
          <h3
            id={blockersHeadingId}
            className="flex items-center gap-2 font-medium text-destructive"
          >
            <AlertTriangle aria-hidden="true" className="size-4 shrink-0" />
            <Trans>Needs attention before this brain can move</Trans>
          </h3>
          {preview.blockers.length > 0 ? (
            <ul className="flex flex-col gap-3">
              {preview.blockers.map((blocker) => {
                const copy =
                  blocker.reason === 'folder-synced-by-other-app'
                    ? otherAppBlockerCopy(blocker.otherApp)
                    : {
                        title: t(BLOCKER_COPY[blocker.reason].title),
                        nextStep: t(BLOCKER_COPY[blocker.reason].nextStep),
                      };
                const linkedBrain =
                  blocker.reason === 'folder-synced-by-other-app'
                    ? escapeNameForDisplay(blocker.otherApp.brainUrl)
                    : null;
                const titleId = `${idPrefix}-blocker-${blocker.reason}`;
                return (
                  <li
                    key={blocker.reason}
                    className="flex flex-col gap-1"
                    data-testid={`add-to-cloud-blocker-${blocker.reason}`}
                  >
                    <span id={titleId} className="font-medium text-foreground">
                      {copy.title}
                    </span>
                    {blocker.items.length > 0 ? (
                      <PathItems items={blocker.items} labelledBy={titleId} />
                    ) : null}
                    {linkedBrain === null ? null : (
                      <span className="text-1sm text-muted-foreground">
                        <Trans>
                          Linked to{' '}
                          <code
                            className="font-mono text-xs break-all text-foreground"
                            data-testid="add-to-cloud-linked-brain"
                          >
                            {linkedBrain}
                          </code>
                        </Trans>
                      </span>
                    )}
                    <span className="text-1sm text-muted-foreground">{copy.nextStep}</span>
                    {blocker.reason === 'folder-synced-by-other-app' ? (
                      <CopyValue text={blocker.otherApp.stopCommand} label={t`Copy command`}>
                        <code
                          className="font-mono text-xs break-all text-foreground"
                          data-testid="add-to-cloud-stop-command"
                        >
                          {escapeNameForDisplay(blocker.otherApp.stopCommand)}
                        </code>
                      </CopyValue>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
          {branchProblemsFirst ? branchProblemList : null}
          <div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onCheckAgain}
              disabled={checking}
              focusableWhenDisabled
              data-testid="add-to-cloud-check-again"
            >
              {checking ? <Trans>Checking</Trans> : <Trans>Check again</Trans>}
            </Button>
          </div>
        </section>
      ) : null}

      {waitingSection}

      <section aria-labelledby={movesHeadingId} className="flex flex-col gap-2">
        <SectionHeading id={movesHeadingId}>
          <Trans>Moves to the cloud</Trans>
        </SectionHeading>
        <ul className="flex flex-col divide-y divide-border rounded-md border border-border">
          {visibleMoves.map((category) => (
            <li
              key={category.key}
              className="flex flex-col gap-1 px-3 py-2"
              data-testid={`add-to-cloud-move-${category.key}`}
            >
              <div className="flex items-center gap-2.5">
                <Check aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                <span className="flex-1 text-sm">{t(CATEGORY_LABELS[category.key])}</span>
                <span className="text-sm tabular-nums text-muted-foreground">
                  {numberFormat.format(category.count)}
                </span>
              </div>
              {category.key === 'read-only-pages' ? (
                <span className="ps-6.5 text-1sm text-muted-foreground">
                  <Trans>They move as read-only files.</Trans>
                </span>
              ) : null}
              {category.examples !== undefined && category.examples.length > 0 ? (
                <div className="flex flex-wrap gap-x-2 gap-y-0.5 ps-6.5">
                  {category.examples.slice(0, MOVE_EXAMPLES_SHOWN).map((example) => (
                    <code
                      key={example}
                      className="font-mono text-xs break-all text-muted-foreground"
                    >
                      {escapeNameForDisplay(example)}
                    </code>
                  ))}
                </div>
              ) : null}
              {category.key === 'comments' && privateFromOthers > 0 ? (
                <span
                  className="ps-6.5 text-1sm text-muted-foreground"
                  data-testid="add-to-cloud-comments-about"
                >
                  <Plural
                    value={privateFromOthers}
                    one="OpenKnowledge couldn't confirm you wrote # private comment. Only you will see it in the cloud."
                    other="OpenKnowledge couldn't confirm you wrote # private comments. Only you will see them in the cloud."
                  />
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      </section>

      {preview.staysLocal.length > 0 ? (
        <section aria-labelledby={staysHeadingId} className="flex flex-col gap-2">
          <SectionHeading id={staysHeadingId}>
            <Trans>Stays on this computer</Trans>
          </SectionHeading>
          <ul
            className="flex flex-col divide-y divide-border rounded-md border border-border"
            data-testid="add-to-cloud-stays-local"
          >
            {preview.staysLocal.map((item) => (
              <StaysLocalRow
                key={item.kind}
                item={item}
                label={
                  item.kind === 'too-large-file'
                    ? tooLargeFileLabel(item.limitBytes)
                    : t(STAYS_LOCAL_LABELS[item.kind])
                }
                numberFormat={numberFormat}
              />
            ))}
          </ul>
        </section>
      ) : null}

      {branches !== null &&
      convertNeedsBranches(preview) &&
      (branches.repositories.length > 0 || !branchProblemsFirst) ? (
        <section
          aria-labelledby={branchesHeadingId}
          className="flex flex-col gap-2"
          data-testid="add-to-cloud-branches"
        >
          <SectionHeading id={branchesHeadingId}>
            <Trans>Git branches</Trans>
          </SectionHeading>
          <p className="text-1sm text-muted-foreground">
            <Trans>
              Each repository syncs from the branch it has checked out. If you switch branches
              later, folder sync pauses until you switch the brain too.
            </Trans>
          </p>
          {branches.repositories.length > 0 ? (
            <GitRepositoryBranchList
              entries={branches.repositories.map((repository) => ({
                coverageRoot: repository.coverageRoot,
                worktreeRoot: repository.worktreeRoot,
                branch:
                  repository.suggestedRef === null ? null : branchName(repository.suggestedRef),
              }))}
              label={t`Git repositories in this folder`}
              testIdPrefix="add-to-cloud-branch"
            />
          ) : null}
          {branchProblemsFirst ? null : branchProblemList}
        </section>
      ) : null}
    </div>
  );
}
