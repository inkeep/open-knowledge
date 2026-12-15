import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { Trans, useLingui } from '@lingui/react/macro';
import { type ComponentProps, type ReactNode, useId } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { fileStatusCopy, fileStatusIconKind } from '@/components/file-status-copy';
import { NoticeActionControl, NoticeIcon } from '@/components/notice-card';
import { Button } from '@/components/ui/base-button';
import { Progress } from '@/components/ui/base-progress';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import type {
  LocalUploadProgress,
  NotReadyAssetUploadView,
} from '@/editor/components/asset-upload-view';
import { heldFileRecoveryActions } from '@/lib/daemon-upload-actions';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { useUploadLimits } from '@/lib/upload-limits-store';
import { cn } from '@/lib/utils';

interface AssetUploadPlaceholderProps {
  view: NotReadyAssetUploadView;
  fileName: string;
  className?: string;
}

const PLACEHOLDER_CLASS =
  'inline-flex max-w-full flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border bg-muted/40 px-3 py-2 text-sm text-muted-foreground';

function percentSent(local: LocalUploadProgress): number {
  if (local.completing || local.totalBytes <= 0) return 100;
  return Math.min(100, Math.round((local.bytesSent / local.totalBytes) * 100));
}

const editorPressGuard = {
  onMouseDown: (event) => event.stopPropagation(),
  onClick: (event) => {
    event.stopPropagation();
    event.preventDefault();
  },
} satisfies Pick<ComponentProps<typeof Button>, 'onMouseDown' | 'onClick'>;

function UploaderProgress({ local, fileName }: { local: LocalUploadProgress; fileName: string }) {
  const { t } = useLingui();
  return (
    <>
      <Progress
        inline
        data-testid="asset-upload-progress"
        aria-label={t`Upload progress`}
        value={percentSent(local)}
        max={100}
        className="w-32"
      />
      {local.completing ? null : (
        <Button
          data-testid="asset-upload-cancel"
          aria-label={t`Cancel upload of ${fileName}`}
          variant="outline"
          size="sm"
          onMouseDown={editorPressGuard.onMouseDown}
          onClick={(event) => {
            editorPressGuard.onClick(event);
            local.cancel();
          }}
        >
          <Trans>Cancel</Trans>
        </Button>
      )}
    </>
  );
}

function FailedFileActions({
  view,
  fileName,
}: {
  view: Extract<NotReadyAssetUploadView, { kind: 'failed' }>;
  fileName: string;
}) {
  const { i18n } = useLingui();
  const { remove, reveal, retry } = heldFileRecoveryActions(view, i18n, fileName);
  return (
    <span className="inline-flex max-w-full flex-wrap items-center gap-2">
      {[remove, reveal, retry].map(
        (action) =>
          action && (
            <NoticeActionControl
              key={action.key}
              action={action}
              buttonProps={{ ...editorPressGuard, 'data-testid': `asset-upload-${action.key}` }}
              variant={action.kind === 'retry' ? 'outline' : 'ghost'}
            />
          ),
      )}
    </span>
  );
}

export function PendingLocalAsset({
  view,
  fileName,
  block = false,
  children,
}: {
  view: NotReadyAssetUploadView | null;
  fileName: string;
  block?: boolean;
  children: ReactNode;
}) {
  const Wrapper = block ? 'div' : 'span';
  return (
    <Wrapper
      data-testid="asset-pending-local-copy"
      className={cn('max-w-full flex-col items-start gap-2', block ? 'my-2 flex' : 'inline-flex')}
    >
      {children}
      {view === null ? null : <AssetUploadPlaceholder view={view} fileName={fileName} />}
    </Wrapper>
  );
}

export function AssetUploadPlaceholder({
  view,
  fileName: storedName,
  className,
}: AssetUploadPlaceholderProps) {
  const { t, i18n } = useLingui();
  const descriptionId = useId();
  const fileName = escapeNameForDisplay(storedName);
  const limits = useUploadLimits();
  const { title, sentence } = fileStatusCopy(view, limits);
  const needsAction = view.kind === 'failed' || view.kind === 'unfinished';
  const state = i18n._({ ...title, values: { name: fileName } });
  const hoverSentence = needsAction ? undefined : sentence;
  return (
    <Tooltip disabled={hoverSentence === undefined}>
      <TooltipTrigger
        render={<span />}
        data-testid="asset-upload-placeholder"
        data-upload-state={view.kind}
        role="status"
        aria-label={needsAction ? state : t`${fileName}, ${state}`}
        aria-describedby={hoverSentence === undefined ? undefined : descriptionId}
        className={cn(PLACEHOLDER_CLASS, className)}
      >
        <span className="inline-flex min-w-0 items-start">
          <NoticeIcon kind={fileStatusIconKind(view.kind)} decorative />
          {needsAction ? (
            <span
              data-slot="notice-title"
              className="min-w-0 wrap-anywhere font-medium text-foreground **:data-[slot=entity-name]:font-semibold"
            >
              {renderLocalizedMessage(title, { name: renderEntityName(storedName) })}
            </span>
          ) : (
            <span data-slot="notice-title" className="min-w-0 wrap-anywhere">
              {state}
            </span>
          )}
        </span>
        {needsAction && sentence && (
          <span
            data-slot="notice-description"
            className="min-w-0 wrap-anywhere"
            data-testid={view.kind === 'failed' ? 'asset-upload-failure-reason' : undefined}
          >
            {sentence}
          </span>
        )}
        {hoverSentence && (
          <span id={descriptionId} hidden>
            {hoverSentence}
          </span>
        )}
        {view.kind === 'failed' && <FailedFileActions view={view} fileName={fileName} />}
        {view.kind === 'uploading' && view.local !== undefined && (
          <UploaderProgress local={view.local} fileName={fileName} />
        )}
      </TooltipTrigger>
      {hoverSentence && (
        <TooltipContent side="bottom" align="start">
          {hoverSentence}
        </TooltipContent>
      )}
    </Tooltip>
  );
}
