import { isTextualAssetClass } from '@inkeep/openknowledge-core/asset-type';
import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core/constants/document-open';
import {
  type InlineAssetMediaKind,
  isTextDocumentName,
} from '@inkeep/openknowledge-core/constants/upload';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { assetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { Trans, useLingui } from '@lingui/react/macro';
import { FileX } from 'lucide-react';
import { type ReactElement, type ReactNode, useEffect, useRef, useState } from 'react';
import { AssetUploadPlaceholder } from '@/components/AssetUploadPlaceholder';
import { renderEntityName } from '@/components/entity-name';
import { FileViewerRegion } from '@/components/file-viewer-region';
import { LazyTextViewer } from '@/components/LazyTextViewer';
import { MermaidFileViewer } from '@/components/MermaidFileViewer';
import { NotInSidebarIndicator } from '@/components/NotInSidebarIndicator';
import { ReadOnlyNote } from '@/components/ReadOnlyEditLimitNote';
import { SavedImage } from '@/components/SavedImage';
import { Button } from '@/components/ui/base-button';
import { LoadingImage } from '@/components/ui/loading-image';
import { ViewerLoadingPane } from '@/components/ViewerStatusPane';
import {
  assetClickHandsOffToOs,
  delegatedAssetClickDownloads,
  dispatchAssetClick,
} from '@/editor/asset-dispatch';
import { useHeldAssetLinkFor } from '@/editor/components/asset-render-source';
import {
  type AssetVersion,
  assetRequestHref,
  useAssetByteLength,
  useAssetReadKey,
  useAssetUploadViewForPath,
  useAssetVersion,
  useListedAssetClass,
  useListedStoredFileReason,
  useSavedAssetHref,
} from '@/editor/components/asset-upload-view';
import { PdfViewer } from '@/editor/components/Pdf';
import { useMediaRecovery } from '@/hooks/use-media-recovery';
import { attachmentHref, triggerDownload } from '@/lib/asset-download';
import type { AssetLinkSource } from '@/lib/asset-link';
import type { AssetTextRefusal } from '@/lib/asset-text-client';
import { useAssetUploadStatusesKnown } from '@/lib/asset-upload-status';
import {
  type AssetView,
  assertNeverAssetView,
  assetViewOf,
  viewerExtensionOf,
} from '@/lib/asset-view';
import { brainCapabilities } from '@/lib/brain-capabilities';
import { getBrainScopeGeneration, getBrainScopeSignal } from '@/lib/brain-scope';
import { formatLocalizedFileSize } from '@/lib/byte-size';
import { useSyncedFolderActive } from '@/lib/synced-folder';

interface AssetPreviewProps {
  assetPath: string;
  mediaKind: InlineAssetMediaKind | null;
  notText?: boolean;
}

type StoredTextFileReason =
  | { readonly kind: 'too-large'; readonly byteLength: number }
  | {
      readonly kind:
        | 'not_utf8'
        | 'svg'
        | 'protected_location'
        | 'conversion_failed'
        | 'retained_as_asset';
    };

function storedTextFileReason(
  path: string,
  byteLength: number | undefined,
  assetClass: string | undefined,
  listedReason: ReturnType<typeof useListedStoredFileReason>,
): StoredTextFileReason | undefined {
  if (listedReason === 'svg') return { kind: 'svg' };
  if (!isTextDocumentName(path)) return undefined;
  if (listedReason === 'over_edit_limit' && byteLength !== undefined)
    return { kind: 'too-large', byteLength };
  if (listedReason === 'not_utf8') return { kind: 'not_utf8' };
  if (
    listedReason === 'protected_location' ||
    listedReason === 'conversion_failed' ||
    listedReason === 'retained_as_asset'
  )
    return { kind: listedReason };
  if (byteLength === undefined || assetClass === undefined || !isTextualAssetClass(assetClass))
    return undefined;
  return undefined;
}

function OverEditLimitText({
  fileName,
  byteLength,
}: {
  fileName: ReactElement;
  byteLength: number;
}) {
  const fileSize = formatLocalizedFileSize(byteLength);
  const editLimit = formatLocalizedFileSize(DOCUMENT_OPEN_BYTE_LIMIT);
  const syncedFolder = useSyncedFolderActive();
  return assetClickHandsOffToOs({ syncedFolder }) ? (
    <span>
      <Trans>
        Read-only: {fileName} is {fileSize}, over the {editLimit} limit for editing. Download it to
        a folder outside your synced folder, make it smaller, delete this stored file, then upload
        the smaller UTF-8 file with the same name to edit it here.
      </Trans>
    </span>
  ) : (
    <span>
      <Trans>
        Read-only: {fileName} is {fileSize}, over the {editLimit} limit for editing. Download it,
        make it smaller, delete this stored file, then upload the smaller UTF-8 file with the same
        name to edit it here.
      </Trans>
    </span>
  );
}

function StoredTextFileReasonText({
  assetPath,
  reason,
}: {
  assetPath: string;
  reason: StoredTextFileReason;
}) {
  const fileName = renderEntityName(assetPath.split('/').pop() ?? assetPath);
  return (
    <>
      {reason.kind === 'too-large' ? (
        <OverEditLimitText fileName={fileName} byteLength={reason.byteLength} />
      ) : reason.kind === 'not_utf8' ? (
        <span>
          <Trans>Read-only: {fileName} isn't UTF-8 text, so it can't be edited here.</Trans>
        </span>
      ) : reason.kind === 'svg' ? (
        <span>
          <Trans>Read-only: {fileName} is an SVG image, so it can't be edited here.</Trans>
        </span>
      ) : reason.kind === 'protected_location' ? (
        <span>
          <Trans>
            Read-only: {fileName} is inside a protected skill folder. Edit it from the skill source.
          </Trans>
        </span>
      ) : reason.kind === 'conversion_failed' ? (
        <span>
          <Trans>
            Read-only: {fileName} couldn't be converted to a document. Reload the brain, then report
            the problem if it stays read-only.
          </Trans>
        </span>
      ) : (
        <span>
          <Trans>
            Read-only: {fileName} was uploaded or replaced as a stored file. Delete it, then upload
            its UTF-8 contents again to make it an editable document.
          </Trans>
        </span>
      )}
    </>
  );
}

function StoredTextFileNote({
  assetPath,
  reason,
}: {
  assetPath: string;
  reason: StoredTextFileReason;
}) {
  return (
    <ReadOnlyNote testId="stored-file-reason-note">
      <StoredTextFileReasonText assetPath={assetPath} reason={reason} />
    </ReadOnlyNote>
  );
}

type NotTextRemedy = 'open-file' | 'download';

function notTextRemedy(): NotTextRemedy {
  return assetClickHandsOffToOs() ? 'open-file' : 'download';
}

function NotTextNote({
  fileName: storedName,
  remedy,
}: {
  fileName: string;
  remedy: NotTextRemedy;
}) {
  const note = useRef<HTMLParagraphElement>(null);
  const fileName = renderEntityName(storedName);
  useEffect(() => {
    note.current?.focus();
  }, []);
  return (
    <p
      ref={note}
      role="alert"
      tabIndex={-1}
      data-testid="not-text-note"
      className="flex shrink-0 items-center gap-1.5 border-b bg-background px-3 py-1.5 text-muted-foreground text-xs outline-none"
    >
      <FileX aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="min-w-0 break-words">
        {remedy === 'open-file' ? (
          <Trans>
            {fileName} holds binary data or text in an encoding other than UTF-8, so it can't be
            shown as text. Use Open file below to open it in another app.
          </Trans>
        ) : (
          <Trans>
            {fileName} holds binary data or text in an encoding other than UTF-8, so it can't be
            shown as text. Download it to open it in another app.
          </Trans>
        )}
      </span>
    </p>
  );
}

export function UnreadableAsTextView({
  refusal,
  fileName,
  remedy,
  card,
}: {
  refusal: AssetTextRefusal;
  fileName: string;
  remedy: NotTextRemedy;
  card: ReactNode;
}) {
  return (
    <AssetPreviewFrame>
      {refusal === 'not_text' ? <NotTextNote fileName={fileName} remedy={remedy} /> : null}
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
        {card}
      </div>
    </AssetPreviewFrame>
  );
}

export function AssetPreview({ assetPath, mediaKind, notText }: AssetPreviewProps) {
  const byteLength = useAssetByteLength(assetPath);
  const assetClass = useListedAssetClass(assetPath);
  const storedFileReason = useListedStoredFileReason(assetPath);
  const reason =
    brainCapabilities().textDocuments === 'catalog'
      ? storedTextFileReason(assetPath, byteLength, assetClass, storedFileReason)
      : undefined;
  return (
    <FileViewerRegion
      name={escapeNameForDisplay(assetPath.split('/').pop() ?? assetPath)}
      className="flex h-full min-h-0 flex-col"
    >
      <NotInSidebarIndicator
        entry={{ kind: 'asset', path: assetPath }}
        className="shrink-0 border-b bg-background px-3 py-1.5"
      />
      <div role="status" aria-atomic="true" className="sr-only">
        {notText === true || reason === undefined ? null : (
          <StoredTextFileReasonText assetPath={assetPath} reason={reason} />
        )}
      </div>
      {notText === true ? (
        <NotTextNote fileName={assetPath.split('/').pop() ?? assetPath} remedy={notTextRemedy()} />
      ) : null}
      {notText === true || reason === undefined ? null : (
        <StoredTextFileNote assetPath={assetPath} reason={reason} />
      )}
      <div className="min-h-0 flex-1">
        <AssetPreviewBody
          assetPath={assetPath}
          mediaKind={mediaKind}
          notText={notText}
          offersFileActions={reason?.kind === 'too-large'}
        />
      </div>
    </FileViewerRegion>
  );
}

function retryLink(link: AssetLinkSource): () => void {
  return () => {
    void link.retry();
  };
}

export function PreviewVideo({
  src,
  unavailable,
  link = null,
}: {
  src: string | undefined;
  unavailable: (retry: () => void) => ReactNode;
  link?: AssetLinkSource | null;
}) {
  const { mediaRef, status, retry } = useMediaRecovery<HTMLVideoElement>(src, true, link);
  if (link?.failed) return unavailable(retryLink(link));
  if (status === 'gave-up') return unavailable(retry);
  return (
    // biome-ignore lint/a11y/useMediaCaption: local preview files do not have sidecar captions.
    <video
      key={link?.attempt}
      ref={mediaRef}
      src={src}
      controls
      className="max-h-full max-w-full"
    />
  );
}

export function PreviewAudio({
  src,
  unavailable,
  link = null,
}: {
  src: string | undefined;
  unavailable: (retry: () => void) => ReactNode;
  link?: AssetLinkSource | null;
}) {
  const { mediaRef, status, retry } = useMediaRecovery<HTMLAudioElement>(src, true, link);
  if (link?.failed) return unavailable(retryLink(link));
  if (status === 'gave-up') return unavailable(retry);
  return (
    // biome-ignore lint/a11y/useMediaCaption: local preview files do not have sidecar captions.
    <audio key={link?.attempt} ref={mediaRef} src={src} controls className="w-full max-w-md" />
  );
}

export function PreviewImage({
  src,
  version,
  alt,
  readKey,
  unavailable,
  link = null,
  savedHref,
}: {
  src: string | undefined;
  version?: AssetVersion;
  alt: string;
  readKey: string;
  unavailable: (retry: () => void) => ReactNode;
  link?: AssetLinkSource | null;
  savedHref?: string;
}) {
  const requestKey = version?.kind === 'known' ? `${readKey}@${version.version ?? ''}` : readKey;
  const [tries, setTries] = useState({ requestKey, attempt: 0, gaveUp: false });
  const { attempt, gaveUp } =
    tries.requestKey === requestKey ? tries : { attempt: 0, gaveUp: false };
  if (link !== null) {
    if (link.failed && savedHref !== undefined)
      return (
        <SavedImage
          key={JSON.stringify([getBrainScopeGeneration(), savedHref, link.attempt])}
          href={savedHref}
          whileShown={getBrainScopeSignal()}
          unavailable={unavailable(retryLink(link))}
          imageProps={{
            alt,
            draggable: false,
            targetExistence: 'exists',
            slotClassName: 'flex h-full w-full items-center justify-center',
            className: 'max-h-full max-w-full',
          }}
        />
      );
    if (link.failed) return unavailable(retryLink(link));
    return (
      <LoadingImage
        key={link.attempt}
        onLoad={(event) => link.loaded(event.currentTarget.src)}
        onError={(event) => link.loadFailed(event.currentTarget.src)}
        src={src}
        alt={alt}
        draggable={false}
        targetExistence="exists"
        slotClassName="flex h-full w-full items-center justify-center"
        className="max-h-full max-w-full"
      />
    );
  }
  if (gaveUp)
    return unavailable(() => setTries({ requestKey, attempt: attempt + 1, gaveUp: false }));
  return (
    <LoadingImage
      key={attempt}
      onUndisplayable={() =>
        setTries({ requestKey, attempt: attempt === 0 ? 1 : attempt, gaveUp: attempt !== 0 })
      }
      src={src}
      version={version}
      alt={alt}
      draggable={false}
      targetExistence="exists"
      slotClassName="flex h-full w-full items-center justify-center"
      className="max-h-full max-w-full"
    />
  );
}

export function ViewAsTextButton({ onClick }: { onClick: () => void }) {
  return (
    <Button
      variant="default"
      size="sm"
      onClick={onClick}
      data-testid="asset-preview-open-as-text"
      className="font-mono uppercase"
    >
      <Trans>View as text</Trans>
    </Button>
  );
}

const VIEWS_LOADING_BYTES: ReadonlySet<AssetView['kind']> = new Set([
  'pdf',
  'image',
  'video',
  'audio',
]);

function AssetPreviewFrame({ children }: { children: ReactNode }) {
  return <div className="flex h-full min-h-0 flex-col bg-background">{children}</div>;
}

interface AssetPreviewBodyProps extends AssetPreviewProps {
  offersFileActions?: boolean;
}

export function AssetPreviewBody({
  assetPath,
  mediaKind,
  notText,
  offersFileActions = false,
}: AssetPreviewBodyProps) {
  const { t } = useLingui();
  const [forceText, setForceText] = useState(false);
  const listedClass = useListedAssetClass(assetPath);
  const uploadStatusesKnown = useAssetUploadStatusesKnown();
  const uploadView = useAssetUploadViewForPath(assetPath);
  const readKey = useAssetReadKey(assetPath);
  const version = useAssetVersion(assetPath);
  const savedHref = useSavedAssetHref(assetPath, version);
  const byteLength = useAssetByteLength(assetPath);
  const syncedFolder = useSyncedFolderActive();
  const src = assetHref(assetPath);
  const requestSrc = assetRequestHref(src, version);
  const textPending = version?.kind === 'awaiting-listing' || !uploadStatusesKnown;
  const textVersion = version?.kind === 'known' ? version.version : undefined;
  const fileName = assetPath.split('/').pop() ?? assetPath;
  const shownName = escapeNameForDisplay(fileName);
  const rawExtension = viewerExtensionOf(fileName);
  const view = assetViewOf({
    mediaKind,
    name: assetPath,
    assetClass: listedClass,
    byteLength,
    notText,
    forceText,
  });
  const link = useHeldAssetLinkFor(VIEWS_LOADING_BYTES.has(view.kind) ? assetPath : null, version);

  if (uploadView.kind !== 'ready') {
    return (
      <AssetPreviewFrame>
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
          <AssetUploadPlaceholder view={uploadView} fileName={fileName} />
        </div>
      </AssetPreviewFrame>
    );
  }
  const extension = rawExtension.length > 0 ? rawExtension.toUpperCase() : t`File`;
  const click = { url: src, brainRelPath: assetPath, ext: rawExtension.toLowerCase() };
  const openFileDownloads = delegatedAssetClickDownloads(click, {
    assetByteLength: () => byteLength,
    syncedFolder,
  });
  const offersDownload = !assetClickHandsOffToOs({ syncedFolder });

  const openFile = () => {
    void dispatchAssetClick({
      ...click,
      title: fileName,
      forceOsDelegation: false,
    });
  };
  const download = () => triggerDownload(attachmentHref(src), fileName, assetPath);

  const fileActions = (
    <>
      {openFileDownloads ? null : (
        <Button variant="outline-mono" size="sm" onClick={openFile}>
          <Trans>Open file</Trans>
        </Button>
      )}
      {offersDownload ? (
        <Button variant="outline-mono" size="sm" onClick={download}>
          <Trans>Download</Trans>
        </Button>
      ) : null}
    </>
  );

  const fileCard = (offersText: boolean, onRetry?: () => void) => (
    <div className="flex max-w-sm flex-col items-center gap-8 text-center">
      <div className="flex flex-col items-center gap-1">
        <div className="flex items-center justify-center tracking-wide text-muted-foreground/80 text-2xs font-mono uppercase">
          {extension}
        </div>
        <div className="max-w-full text-balance break-words tracking-tight font-normal text-2xl">
          {shownName}
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-2">
        {onRetry ? (
          <Button variant="default" size="sm" className="font-mono uppercase" onClick={onRetry}>
            <Trans>Retry</Trans>
          </Button>
        ) : null}
        {offersText ? <ViewAsTextButton onClick={() => setForceText(true)} /> : null}
        {fileActions}
      </div>
    </div>
  );

  const fileActionBar = offersFileActions ? (
    <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-b bg-background px-3 py-1.5">
      <Button variant="outline-mono" size="sm" onClick={download}>
        <Trans>Download</Trans>
      </Button>
    </div>
  ) : undefined;

  if (view.kind === 'pdf') {
    if (link?.failed)
      return (
        <AssetPreviewFrame>
          <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
            {fileCard(false, retryLink(link))}
          </div>
        </AssetPreviewFrame>
      );
    return (
      <AssetPreviewFrame>
        <div className="min-h-0 flex-1 overflow-hidden">
          <PdfViewer
            key={link === null ? readKey : `${readKey}:${link.attempt}`}
            url={link === null ? src : link.src}
            local={link?.local}
            version={link === null ? version : undefined}
            title={shownName}
            fileName={fileName}
            fillContainer
            onLinkLoaded={link?.loaded}
            onLinkFailed={link?.loadFailed}
          />
        </div>
      </AssetPreviewFrame>
    );
  }

  if (view.kind === 'text') {
    if (textPending) return <ViewerLoadingPane fileName={fileName} dataAttr="data-text-viewer" />;
    return (
      <LazyTextViewer
        key={readKey}
        assetPath={assetPath}
        assetVersion={textVersion}
        fileName={fileName}
        extension={rawExtension.toLowerCase()}
        toolbar={fileActionBar}
        unreadable={(refusal) => (
          <UnreadableAsTextView
            refusal={refusal}
            fileName={fileName}
            remedy={notTextRemedy()}
            card={fileCard(false)}
          />
        )}
      />
    );
  }

  if (view.kind === 'mermaid') {
    if (textPending)
      return <ViewerLoadingPane fileName={fileName} dataAttr="data-mermaid-file-viewer" />;
    return (
      <MermaidFileViewer
        key={readKey}
        assetPath={assetPath}
        assetVersion={textVersion}
        fileName={fileName}
        extension={rawExtension.toLowerCase()}
        toolbar={fileActionBar}
      />
    );
  }

  const isStandaloneMedia = notText !== true && (view.kind === 'audio' || view.kind === 'video');
  return (
    <AssetPreviewFrame>
      <div
        className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4"
        data-standalone-asset-preview={isStandaloneMedia ? '' : undefined}
      >
        {view.kind === 'image' ? (
          <PreviewImage
            src={link === null ? src : link.src}
            version={version}
            alt={shownName}
            readKey={readKey}
            unavailable={(retry) => fileCard(false, retry)}
            link={link}
            savedHref={link?.unreachable ? savedHref : undefined}
          />
        ) : view.kind === 'video' ? (
          <PreviewVideo
            src={link === null ? requestSrc : link.src}
            unavailable={(retry) => fileCard(false, retry)}
            link={link}
          />
        ) : view.kind === 'audio' ? (
          <PreviewAudio
            src={link === null ? requestSrc : link.src}
            unavailable={(retry) => fileCard(false, retry)}
            link={link}
          />
        ) : view.kind === 'card-offering-text' ? (
          fileCard(true)
        ) : view.kind === 'card' ? (
          fileCard(false)
        ) : (
          assertNeverAssetView(view)
        )}
      </div>
    </AssetPreviewFrame>
  );
}
