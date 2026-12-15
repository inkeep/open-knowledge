import { extensionOf } from '@inkeep/openknowledge-core/utils/extension';
import { Trans, useLingui } from '@lingui/react/macro';
import { FileUp, FileX } from 'lucide-react';
import { useFileAccess } from '@/cloud-web/file-access';
import { AssetUploadPlaceholder } from '@/components/AssetUploadPlaceholder';
import { MediaNotShared, MediaUnavailable } from '@/components/MediaUnavailable';
import { Spinner } from '@/components/ui/spinner';
import { delegatedAssetClickDownloads, openAssetWithItsApp } from '@/editor/asset-dispatch';
import { useAssetLinkAwaitingListing } from '@/lib/arriving-asset-links';
import { fileDownloadHref, triggerDownload } from '@/lib/asset-download';
import { assetFileName } from '@/lib/asset-file-name';
import { useLocalSingleFileHost } from '@/lib/local-single-file-host';
import { openSyncedFile, useSyncedFolderActive } from '@/lib/synced-folder';
import { toast, toastId } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { syncedFileAt } from '../listed-file-targets';
import { fileEmbedLink, openLinkedFile } from '../single-file-link-click';
import type { WikiEmbedFileTargetState } from '../wiki-file-target-state';
import { useAssetRenderSource } from './asset-render-source';
import {
  type NotReadyAssetUploadView,
  useAssetByteLength,
  useAssetFileName,
  useAssetRenderPath,
  useAssetRequest,
  useAssetUploadView,
} from './asset-upload-view';

interface FileProps {
  src?: string;
  name?: string;
  size?: string;
  title?: string;
  targetState?: WikiEmbedFileTargetState;
}

const FILE_ADDRESS_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:', 'file:', 'ftp:']);

export function basenameFromUrl(src: string | undefined): string {
  if (!src) return '';
  let pathname: string;
  let protocol: string | null = null;
  try {
    const url = new URL(src, 'https://placeholder.local');
    protocol = url.protocol;
    pathname = url.pathname;
  } catch {
    const before = src.split('?')[0] ?? src;
    pathname = before;
  }
  if (protocol !== null && !FILE_ADDRESS_PROTOCOLS.has(protocol)) return '';
  const segments = pathname.split('/');
  const last = segments[segments.length - 1] ?? '';
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

export function useFileTargetState(
  src: string | undefined,
  targetState: WikiEmbedFileTargetState | undefined,
): WikiEmbedFileTargetState | undefined {
  const awaitingListing = useAssetLinkAwaitingListing(useAssetRenderPath(src));
  return targetState === 'missing' && awaitingListing ? undefined : targetState;
}

export function File(props: FileProps) {
  const uploadView = useAssetUploadView(props.src);
  const source = useAssetRenderSource(props.src);
  const targetState = useFileTargetState(props.src, props.targetState);
  const singleFileHost = useLocalSingleFileHost();
  if (source?.kind === 'refused') return null;
  if (source?.kind === 'not-shared') return <MediaNotShared className="my-1" />;
  if (uploadView.kind !== 'ready') return <PendingFile {...props} view={uploadView} />;
  if (targetState === 'awaiting-listing') return <FileAwaitingListing {...props} />;
  if (targetState === 'missing' && singleFileHost === null) return <MissingFile {...props} />;
  return <ReadyFile {...props} href={props.src ? source?.href : undefined} />;
}

function fileDisplayName(props: FileProps): string {
  return props.name?.trim() || basenameFromUrl(props.src) || 'Untitled file';
}

function FileRowContent(props: FileProps) {
  const sizeText = props.size?.trim() ? props.size : null;
  return (
    <>
      <FileUp className="ok-file-icon" aria-hidden="true" />
      <span className="ok-file-name">{fileDisplayName(props)}</span>
      {sizeText ? <span className="ok-file-size">{sizeText}</span> : null}
    </>
  );
}

const UNAVAILABLE_FILE_ROW =
  'flex w-full items-baseline gap-2 rounded-md px-2 py-[0.3rem] leading-normal';

function FileAwaitingListing(props: FileProps) {
  const { t } = useLingui();
  const fileName = fileDisplayName(props);
  return (
    <span
      title={props.title}
      className={cn(UNAVAILABLE_FILE_ROW, 'text-muted-foreground in-data-[selected=true]:bg-muted')}
    >
      <Spinner className="ok-file-icon" aria-label={t`Loading ${fileName}`} />
      <span className="ok-file-name">{fileName}</span>
    </span>
  );
}

function MissingFile(props: FileProps) {
  return (
    <span title={props.title} className={cn('ok-file-missing', UNAVAILABLE_FILE_ROW)}>
      <FileX className="ok-file-icon" aria-hidden="true" />
      <span className="ok-file-name">{fileDisplayName(props)}</span>
      <span className="text-[0.85em]">
        <Trans>File not found</Trans>
      </span>
    </span>
  );
}

function PendingFile({ view, ...props }: FileProps & { view: NotReadyAssetUploadView }) {
  const fileName = useAssetFileName(props.src);
  return (
    <div data-testid="asset-pending-file" className="my-1 flex w-full flex-col items-start gap-1">
      <span
        title={props.title}
        className="flex w-full items-baseline gap-2 rounded-md px-2 py-1 text-foreground leading-normal in-data-[selected=true]:bg-muted"
      >
        <FileRowContent {...props} />
      </span>
      <AssetUploadPlaceholder view={view} fileName={fileName} className="ml-2" />
    </div>
  );
}

function ReadyFile(props: FileProps & { href: string | undefined }) {
  const fileAccess = useFileAccess();
  const request = useAssetRequest(props.src);
  const href =
    request.link !== null
      ? (request.href ?? props.href)
      : fileAccess === null
        ? props.href
        : request.href;
  const assetPath = useAssetRenderPath(props.src);
  const fileName = assetPath === null ? basenameFromUrl(props.src) : assetFileName(assetPath);
  const byteLength = useAssetByteLength(assetPath);
  const opensSyncedCopy = useSyncedFolderActive();
  const singleFileHost = useLocalSingleFileHost();
  const fileLink = props.src && href ? fileEmbedLink(props.src, assetPath) : null;
  const singleFileLink = singleFileHost === 'desktop' ? fileLink : null;
  const { t } = useLingui();

  const handleClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    e.stopPropagation();
    e.preventDefault();
    const src = props.src;
    if (!src || !href) return;
    if (singleFileHost === 'browser' && fileLink !== null) {
      toast.show({
        title: t`This link won't open in the browser.`,
        id: toastId('file-card-browser-session'),
      });
      return;
    }
    if (singleFileLink !== null) {
      if (e.detail <= 1) void openLinkedFile(singleFileLink);
      return;
    }
    if (fileAccess !== null) {
      window.open(href, '_blank', 'noopener,noreferrer');
      return;
    }
    const download = () => {
      const address = fileDownloadHref(src);
      if (assetPath === null) triggerDownload(address, fileName);
      else triggerDownload(address, fileName, assetPath);
    };
    if (opensSyncedCopy && assetPath !== null) {
      void openSyncedFile(syncedFileAt(assetPath), { whenNotSynced: download });
      return;
    }
    if (
      delegatedAssetClickDownloads(
        { url: href, brainRelPath: assetPath ?? '', ext: extensionOf(fileName) },
        { assetByteLength: () => byteLength, syncedFolder: false },
      )
    ) {
      download();
      return;
    }
    if (assetPath !== null && openAssetWithItsApp(assetPath)) return;
    window.open(href, '_blank', 'noopener,noreferrer');
  };

  const handleAuxClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (e.button !== 1 || singleFileLink === null) return;
    e.preventDefault();
    if (e.detail <= 1) void openLinkedFile(singleFileLink);
  };

  if (request.failed && request.link === null)
    return <MediaUnavailable className="my-1" onRetry={request.retry} />;

  return (
    <a
      href={href}
      title={props.title}
      className="ok-file-attachment"
      target="_blank"
      rel="noopener noreferrer"
      onMouseDown={(e) => e.stopPropagation()}
      onClick={handleClick}
      onAuxClick={handleAuxClick}
    >
      <FileRowContent {...props} />
    </a>
  );
}
