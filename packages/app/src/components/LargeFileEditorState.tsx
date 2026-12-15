import { ASSET_TEXT_MAX_BYTES } from '@inkeep/openknowledge-core/schemas/api';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { assetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { Trans } from '@lingui/react/macro';
import { ArrowLeft, FileWarning } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { docNameToTreePath } from '@/components/file-tree-adapter';
import { LazyTextViewer } from '@/components/LazyTextViewer';
import { useOptionalPageList } from '@/components/PageListContext';
import { ReadOnlyEditLimitNote } from '@/components/ReadOnlyEditLimitNote';
import { followServerDocument } from '@/components/server-document-follower';
import { Button } from '@/components/ui/base-button';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/base-empty';
import { ViewerLoadingPane } from '@/components/ViewerStatusPane';
import { hostOpensFilesInOtherApps } from '@/components/viewer-open-file';
import { dispatchAssetClick } from '@/editor/asset-dispatch';
import { assetFileName } from '@/lib/asset-file-name';
import { viewerExtensionOf } from '@/lib/asset-view';
import { brainCapabilities } from '@/lib/brain-capabilities';
import { getShownBrain } from '@/lib/brain-scope';
import { formatLocalizedFileSize } from '@/lib/byte-size';

interface LargeFileEditorStateProps {
  docName: string;
  size: number;
  limit: number;
  backNav?: {
    previousDocName: string;
    onNavigateBack: (previousDocName: string) => void;
  };
}

function refusedFilePath(
  docName: string,
  pageList: ReturnType<typeof useOptionalPageList>,
): string | undefined {
  const shown = getShownBrain();
  if (shown?.kind === 'lone-file') return shown.fileName;
  const docExt = pageList?.pageMeta.get(docName)?.docExt;
  return docExt === undefined ? undefined : `${docName}${docExt}`;
}

function openInOtherApp(filePath: string): void {
  const fileName = assetFileName(filePath);
  dispatchAssetClick({
    url: assetHref(filePath),
    brainRelPath: filePath,
    ext: viewerExtensionOf(fileName).toLowerCase(),
    title: fileName,
    forceOsDelegation: true,
  }).catch((error: unknown) => {
    console.warn('[large-file] handing the file to its default app failed:', error, {
      brainRelPath: filePath,
    });
  });
}

export function LargeFileEditorState({
  docName: storedDocName,
  size,
  limit,
  backNav,
}: LargeFileEditorStateProps) {
  const docName = escapeNameForDisplay(storedDocName);
  const canGoBack = backNav !== undefined;
  const pageList = useOptionalPageList();
  const otherAppPath = hostOpensFilesInOtherApps()
    ? refusedFilePath(storedDocName, pageList)
    : undefined;
  const backButtonRef = useRef<HTMLButtonElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const titleId = useId();

  useEffect(() => {
    if (canGoBack) {
      backButtonRef.current?.focus();
    } else {
      headingRef.current?.focus();
    }
  }, [canGoBack]);

  return (
    <Empty
      role="status"
      aria-labelledby={titleId}
      data-slot="large-file-editor-state"
      className="h-full gap-8 p-8"
    >
      <EmptyMedia
        variant="icon"
        className="mb-0 size-16 rounded-full border bg-muted/40 text-muted-foreground"
      >
        <FileWarning className="size-9" aria-hidden="true" />
      </EmptyMedia>
      <EmptyHeader className="max-w-md gap-1">
        <EmptyTitle
          render={
            <h2 ref={headingRef} id={titleId} tabIndex={canGoBack ? undefined : -1}>
              <Trans>File too large to open</Trans>
            </h2>
          }
          className="text-2xl font-normal outline-none"
        />
        <EmptyDescription>
          <Trans>
            {docName} is {formatLocalizedFileSize(size)}. OpenKnowledge currently opens files up to{' '}
            {formatLocalizedFileSize(limit)}.
          </Trans>
        </EmptyDescription>
      </EmptyHeader>
      {canGoBack || otherAppPath !== undefined ? (
        <EmptyContent className="flex-row flex-wrap justify-center">
          {canGoBack ? (
            <Button
              ref={backButtonRef}
              variant="default"
              onClick={() => backNav.onNavigateBack(backNav.previousDocName)}
            >
              <ArrowLeft className="size-4" aria-hidden="true" />
              <Trans>Go back</Trans>
            </Button>
          ) : null}
          {otherAppPath !== undefined ? (
            <Button
              variant={canGoBack ? 'outline-mono' : 'default'}
              onClick={() => openInOtherApp(otherAppPath)}
            >
              <Trans>Open in default app</Trans>
            </Button>
          ) : null}
        </EmptyContent>
      ) : null}
    </Empty>
  );
}

export function LargeFileView({ docName, size, limit, backNav }: LargeFileEditorStateProps) {
  if (brainCapabilities().oversizePages === 'refused') {
    return <LargeFileEditorState docName={docName} size={size} limit={limit} backNav={backNav} />;
  }
  return <ReadOnlyLargePage docName={docName} size={size} limit={limit} backNav={backNav} />;
}

interface ReadOnlyLargePageProps extends Omit<LargeFileEditorStateProps, 'size'> {
  size?: number;
}

export function ReadOnlyLargePage({ docName, size, limit, backNav }: ReadOnlyLargePageProps) {
  const pageList = useOptionalPageList();
  const meta = pageList?.pageMeta.get(docName);
  const listedSize = meta?.size !== undefined && meta.size > limit ? meta.size : undefined;
  const knownSize = size ?? listedSize;
  const [changedSinceOpen, setChangedSinceOpen] = useState<string | null>(null);
  useEffect(() => {
    const follower = followServerDocument(docName, () => setChangedSinceOpen(docName));
    return () => follower.dispose();
  }, [docName]);
  if (knownSize !== undefined && knownSize > ASSET_TEXT_MAX_BYTES) {
    return (
      <LargeFileEditorState
        docName={docName}
        size={knownSize}
        limit={ASSET_TEXT_MAX_BYTES}
        backNav={backNav}
      />
    );
  }
  const filePath = docNameToTreePath(docName, meta?.docExt);
  const fileName = filePath.split('/').pop() ?? filePath;
  const extension = viewerExtensionOf(fileName);
  const listingPending = pageList?.loading === true && meta === undefined;
  return (
    <div className="flex h-full min-h-0 flex-col" data-slot="large-page-read-only">
      <ReadOnlyEditLimitNote
        fileName={fileName}
        size={changedSinceOpen === docName ? undefined : knownSize}
        limit={limit}
      />
      <div className="min-h-0 flex-1">
        {listingPending ? (
          <ViewerLoadingPane fileName={fileName} dataAttr="data-text-viewer" />
        ) : (
          <LazyTextViewer
            key={filePath}
            assetPath={filePath}
            assetVersion={meta?.modified}
            liveDocName={docName}
            fileName={fileName}
            extension={extension.toLowerCase()}
          />
        )}
      </div>
    </div>
  );
}
