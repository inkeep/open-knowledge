import type {
  CloudFolderReviewEntry,
  CloudFolderReviewItemContentResult,
  CloudFolderReviewItemSide,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { Trans, useLingui } from '@lingui/react/macro';
import { MultiFileDiff } from '@pierre/diffs/react';
import { X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { Badge } from '@/components/ui/base-badge';
import { Button } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import {
  conflictStrategyLabel,
  formatByteSize,
  reviewEntryCloudPath,
  reviewEntryDeletes,
  reviewEntryKey,
  reviewEntryLabel,
  reviewEntryPaths,
  reviewEntrySide,
  reviewItemRefusalCopy,
  reviewSideLabel,
} from '@/lib/cloud-folder-review';
import { fetchCloudFolderReviewItem } from '@/lib/cloud-folder-state';
import { okPierreTheme } from '@/lib/pierre-theme';

export interface ReviewItemTarget {
  readonly projectUrl: string;
  readonly bindingId: string;
  readonly generation: number;
  readonly reviewId: string;
  readonly revision: string;
}

type LoadState =
  | { readonly kind: 'loading'; readonly key: string }
  | {
      readonly kind: 'done';
      readonly key: string;
      readonly result: CloudFolderReviewItemContentResult;
    };

function SideText({ side }: { side: CloudFolderReviewItemSide }) {
  const { i18n } = useLingui();
  switch (side.kind) {
    case 'absent':
      return null;
    case 'too-large': {
      const size = formatByteSize(side.byteLength, i18n.locale || undefined);
      return <Trans>Too large to compare here ({size})</Trans>;
    }
    case 'unavailable': {
      const reason = side.reason;
      return <Trans>This version can't be shown right now: {reason}</Trans>;
    }
    default:
      return null;
  }
}

function AssetCell({ side }: { side: CloudFolderReviewItemSide }) {
  const { i18n, t } = useLingui();
  if (side.kind === 'absent') return <span className="text-muted-foreground">{t`None`}</span>;
  if (side.kind !== 'asset') return <SideText side={side} />;
  return (
    <span className="flex flex-col">
      <span>{formatByteSize(side.byteLength, i18n.locale || undefined)}</span>
      <span className="text-muted-foreground">{side.contentType ?? t`Unknown`}</span>
      <span className="font-mono break-all" title={side.digest}>
        {side.digest.slice(0, 16)}
      </span>
    </span>
  );
}

function AssetComparison({
  local,
  cloud,
}: {
  local: CloudFolderReviewItemSide;
  cloud: CloudFolderReviewItemSide;
}) {
  const { t } = useLingui();
  const same =
    local.kind === 'asset' && cloud.kind === 'asset' ? local.digest === cloud.digest : null;
  return (
    <div className="flex flex-col gap-2" data-testid="cloud-folder-review-asset">
      <table className="w-full text-left text-xs">
        <thead>
          <tr>
            <th scope="col" className="pe-3 font-medium">
              {t`On this device`}
            </th>
            <th scope="col" className="font-medium">
              {t`In the cloud`}
            </th>
          </tr>
        </thead>
        <tbody>
          <tr className="align-top">
            <td className="pe-3" data-testid="cloud-folder-review-asset-local">
              <AssetCell side={local} />
            </td>
            <td data-testid="cloud-folder-review-asset-cloud">
              <AssetCell side={cloud} />
            </td>
          </tr>
        </tbody>
      </table>
      {same === null ? null : (
        <p className="text-muted-foreground text-xs" data-testid="cloud-folder-review-asset-same">
          {same ? t`Same content on both sides` : t`The content differs`}
        </p>
      )}
    </div>
  );
}

function textOf(side: CloudFolderReviewItemSide): string | null {
  if (side.kind === 'document') return side.text;
  if (side.kind === 'absent') return '';
  return null;
}

function DocumentComparison({
  name,
  before,
  after,
  beforeLabel,
  afterLabel,
}: {
  name: string;
  before: CloudFolderReviewItemSide;
  after: CloudFolderReviewItemSide;
  beforeLabel: string;
  afterLabel: string;
}) {
  const { t } = useLingui();
  const oldText = textOf(before);
  const newText = textOf(after);
  return (
    <div className="flex flex-col gap-2" data-testid="cloud-folder-review-document">
      <p className="text-muted-foreground text-xs" data-testid="cloud-folder-review-sides">
        {t`Before: ${beforeLabel} · After: ${afterLabel}`}
      </p>
      {before.kind === 'absent' ? (
        <p className="text-xs" data-testid="cloud-folder-review-before-absent">
          {t`Not there before.`}
        </p>
      ) : null}
      {after.kind === 'absent' ? (
        <p className="text-xs" data-testid="cloud-folder-review-after-absent">
          {t`Not there after this change.`}
        </p>
      ) : null}
      {oldText === null ? (
        <p className="text-xs">
          <SideText side={before} />
        </p>
      ) : null}
      {newText === null ? (
        <p className="text-xs">
          <SideText side={after} />
        </p>
      ) : null}
      {oldText !== null && newText !== null ? (
        <ErrorBoundary
          resetKeys={[oldText, newText]}
          fallback={
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap font-mono text-xs">
              {newText}
            </pre>
          }
        >
          <div data-testid="cloud-folder-review-diff">
            <MultiFileDiff
              className="pierre-diff"
              oldFile={{ name, contents: oldText }}
              newFile={{ name, contents: newText }}
              options={{ overflow: 'wrap', diffStyle: 'unified', theme: okPierreTheme() }}
            />
          </div>
        </ErrorBoundary>
      ) : null}
    </div>
  );
}

function ItemContent({
  entry,
  result,
}: {
  entry: CloudFolderReviewEntry;
  result: Extract<CloudFolderReviewItemContentResult, { ok: true }>;
}) {
  const local = result.local;
  const cloud = result.cloud;
  const isAsset =
    local.kind === 'asset' ||
    cloud.kind === 'asset' ||
    (entry.kind === 'operation' && entry.value.lane === 'asset');
  if (isAsset) return <AssetComparison local={local} cloud={cloud} />;
  const { to, from } = reviewEntryPaths(entry);
  const name = to ?? from ?? '';
  const towardCloud = entry.kind !== 'local-effect';
  return (
    <DocumentComparison
      name={name}
      before={towardCloud ? cloud : local}
      after={towardCloud ? local : cloud}
      beforeLabel={towardCloud ? reviewSideLabel('cloud') : reviewSideLabel('local')}
      afterLabel={towardCloud ? reviewSideLabel('local') : reviewSideLabel('cloud')}
    />
  );
}

export function CloudFolderReviewItem({
  entry,
  target,
  onClose,
}: {
  entry: CloudFolderReviewEntry;
  target: ReviewItemTarget;
  onClose?: () => void;
}) {
  const { t } = useLingui();
  const key = `${target.revision}:${reviewEntryKey(entry)}`;
  const [state, setState] = useState<LoadState>({ kind: 'loading', key });
  const current: LoadState = state.key === key ? state : { kind: 'loading', key };

  const { projectUrl: brainUrl, bindingId, generation, reviewId, revision } = target;
  useEffect(() => {
    let cancelled = false;
    setState({ kind: 'loading', key });
    void fetchCloudFolderReviewItem(brainUrl, {
      bindingId,
      generation,
      reviewId,
      revision,
      itemKey: reviewEntryKey(entry),
    }).then((result) => {
      if (!cancelled) setState({ kind: 'done', key, result });
    });
    return () => {
      cancelled = true;
    };
  }, [entry, key, brainUrl, bindingId, generation, reviewId, revision]);

  const { from, to } = reviewEntryPaths(entry);
  const side = reviewEntrySide(entry);
  const deletes = reviewEntryDeletes(entry);
  const outside = entry.kind === 'operation' && entry.value.outsideBinding;
  const cloudPath = reviewEntryCloudPath(entry);
  const path = to ?? from ?? '';
  const choice =
    entry.kind === 'staged-choice' ? conflictStrategyLabel(entry.value.strategy) : null;
  return (
    <section
      className="flex min-w-0 flex-col gap-2 rounded-md border p-3"
      aria-label={t`Change details`}
      data-testid="cloud-folder-review-item"
      data-item-key={reviewEntryKey(entry)}
      aria-busy={current.kind === 'loading'}
    >
      <span role="status" className="sr-only">
        {current.kind === 'done' && current.result.ok
          ? t`Change details loaded for ${path}.`
          : null}
      </span>
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={deletes ? 'destructive' : 'secondary'}>{reviewEntryLabel(entry)}</Badge>
        <Badge variant="outline" data-testid="cloud-folder-review-item-side">
          {reviewSideLabel(side)}
        </Badge>
        {outside ? <Badge variant="outline">{t`Outside this folder`}</Badge> : null}
        {onClose === undefined ? null : (
          <Button
            variant="ghost"
            size="icon-xs"
            className="ms-auto"
            aria-label={t`Close details`}
            data-testid="cloud-folder-review-item-close"
            onClick={onClose}
          >
            <X aria-hidden="true" />
          </Button>
        )}
      </div>
      {from !== null && to !== null ? (
        <dl
          className="grid grid-cols-[auto_1fr] gap-x-3 text-xs"
          data-testid="cloud-folder-review-rename"
        >
          <dt className="text-muted-foreground">{t`From`}</dt>
          <dd className="font-mono break-all">{from}</dd>
          <dt className="text-muted-foreground">{t`To`}</dt>
          <dd className="font-mono break-all">{to}</dd>
        </dl>
      ) : (
        <p className="font-mono text-xs break-all">{path}</p>
      )}
      {deletes ? (
        <p
          className="text-destructive text-xs font-medium"
          data-testid="cloud-folder-review-deletes"
        >
          {side === 'local'
            ? t`This deletes ${path} on this device.`
            : cloudPath === null
              ? t`This deletes ${path} from the cloud.`
              : t`This document was moved in the cloud to ${cloudPath}. This deletes it there.`}
        </p>
      ) : null}
      {outside ? (
        <p className="text-muted-foreground text-xs" data-testid="cloud-folder-review-outside">
          {t`This cloud document is outside this folder. Its links are updated because a file they point to was renamed.`}
        </p>
      ) : null}
      {choice === null ? null : (
        <p className="text-xs" data-testid="cloud-folder-review-choice">
          {t`Staged choice: ${choice}. It takes effect only when these changes are applied.`}
        </p>
      )}
      {side === 'local' ? (
        <p className="text-muted-foreground text-xs">
          {t`This changes the file on this device, not in the cloud.`}
        </p>
      ) : null}
      {current.kind === 'loading' ? (
        <p className="text-muted-foreground flex items-center gap-2 text-xs">
          <Spinner />
          {t`Loading`}
        </p>
      ) : current.result.ok ? (
        <ItemContent entry={entry} result={current.result} />
      ) : (
        <p
          role="alert"
          className="text-destructive text-xs"
          data-testid="cloud-folder-review-item-error"
        >
          {reviewItemRefusalCopy(current.result.reason)}
        </p>
      )}
    </section>
  );
}
