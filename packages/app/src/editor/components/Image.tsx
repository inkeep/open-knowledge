import {
  formatSrcset,
  parseSrcset,
  toDesktopAssetHref,
} from '@inkeep/openknowledge-core/utils/asset-href';
import { type ImgHTMLAttributes, useState } from 'react';
import { useFileAccess } from '@/cloud-web/file-access';
import { AssetUploadPlaceholder, PendingLocalAsset } from '@/components/AssetUploadPlaceholder';
import { MediaNotShared, MediaUnavailable } from '@/components/MediaUnavailable';
import { SavedImage } from '@/components/SavedImage';
import { LoadingImage } from '@/components/ui/loading-image';
import { getBrainScopeGeneration, getBrainScopeSignal, useShownBrain } from '@/lib/brain-scope';
import { useLocalSingleFileHost } from '@/lib/local-single-file-host';
import { WIKI_EMBED_IMAGE_RENDER_SOURCE } from '../extensions/media-render-props';
import { viewerImageAttributes } from '../image-viewer/page-images';
import { ExpandImageButton, useImageViewer } from '../image-viewer/use-image-viewer';
import { useFramedAssetRender, useLocalCopyAttempt } from './asset-render-source';
import {
  useAssetFileName,
  useAssetRenderPath,
  useAssetRequest,
  useAssetRequestSrcset,
  useAssetVersion,
  useSavedAssetHref,
} from './asset-upload-view';
import { basenameFromUrl } from './File';
import { loneFileImageSelection, useImageTargetExistence } from './image-target-existence';

export interface ImageProps {
  src?: string;
  alt?: string;
  width?: number | string;
  height?: number | string;
  title?: string;
  loading?: 'eager' | 'lazy';
  srcset?: string;
  sizes?: string;
  decoding?: 'sync' | 'async' | 'auto';
  fetchpriority?: 'high' | 'low' | 'auto';
  crossorigin?: '' | 'anonymous' | 'use-credentials';
  referrerpolicy?: string;
}

function resolveLoading(loading: 'eager' | 'lazy' | undefined): 'eager' | 'lazy' {
  return loading ?? 'lazy';
}

function coerceDimension(value: number | string | undefined): number | string | undefined {
  if (typeof value !== 'string') return value;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : value;
}

type BareImgProps = ImageProps & { wiki?: boolean; caption?: string };

interface ExpandableImage {
  readonly fileName: string;
  readonly assetPath: string | null;
  readonly onExpand: (image: HTMLImageElement) => void;
}

export function BareImg(props: BareImgProps) {
  const { local, frame } = useFramedAssetRender(props.src);
  const fileName = useAssetFileName(props.src);
  const assetPath = useAssetRenderPath(props.src);
  const { openFrom, viewer } = useImageViewer();
  if (frame.kind === 'refused') return null;
  if (frame.kind === 'not-shared') return <MediaNotShared />;
  const ready = (
    <>
      <ReadyImg {...props} local={local} expandable={{ fileName, assetPath, onExpand: openFrom }} />
      {viewer}
    </>
  );
  if (frame.kind === 'bare') return ready;
  if (frame.kind === 'placeholder')
    return <AssetUploadPlaceholder view={frame.view} fileName={fileName} />;
  return (
    <PendingLocalAsset view={frame.view} fileName={fileName}>
      {ready}
    </PendingLocalAsset>
  );
}

function openWhenShown(onExpand: (image: HTMLImageElement) => void) {
  return (event: { currentTarget: HTMLImageElement }) => {
    const image = event.currentTarget;
    if (image.complete && image.naturalWidth > 0) onExpand(image);
  };
}

const NO_FAILED_FALLBACKS: ReadonlySet<string> = new Set();

function withoutCandidates(
  srcset: string | undefined,
  failed: ReadonlySet<string>,
): string | undefined {
  if (srcset === undefined) return undefined;
  const kept = parseSrcset(srcset).filter(
    ({ url }) => !failed.has(URL.parse(url, document.baseURI)?.href ?? url),
  );
  return kept.length === 0 ? undefined : formatSrcset(kept);
}

function ReadyImg(
  props: BareImgProps & { local: string | undefined; expandable: ExpandableImage },
) {
  const requestScope = JSON.stringify([props.crossorigin ?? null, props.referrerpolicy ?? null]);
  const [fallbackFailures, setFallbackFailures] = useState(() => ({
    scope: requestScope,
    urls: NO_FAILED_FALLBACKS,
  }));
  const failedFallbacks =
    fallbackFailures.scope === requestScope ? fallbackFailures.urls : NO_FAILED_FALLBACKS;
  const targetExistence = useImageTargetExistence(props.src);
  const shown = useShownBrain();
  const request = useAssetRequest(props.src);
  const fileAccess = useFileAccess();
  const { expandable } = props;
  const version = useAssetVersion(expandable.assetPath);
  const savedHref = useSavedAssetHref(expandable.assetPath, version);
  const srcset = useAssetRequestSrcset(props.srcset, version);
  const localCopy = useLocalCopyAttempt(props.local);
  const local = localCopy.local;
  const link = local === undefined ? request.link : null;
  const singleFileHost = useLocalSingleFileHost();
  const loneFile = shown?.kind === 'lone-file' ? shown : undefined;
  const singleFileServer =
    loneFile?.server ?? (singleFileHost === 'browser' ? location.origin : undefined);
  const selectLocalFile =
    singleFileServer !== undefined &&
    !props.wiki &&
    fileAccess === null &&
    props.local === undefined
      ? loneFileImageSelection(singleFileServer, props.src, props.srcset)
      : undefined;
  const mainFailed = request.failed && local === undefined;
  const fallbackSrcSet = mainFailed ? withoutCandidates(srcset.srcSet, failedFallbacks) : undefined;
  const noSource = mainFailed && srcset.settled && fallbackSrcSet === undefined;
  const imageProps = {
    ...viewerImageAttributes({
      name: expandable.fileName || basenameFromUrl(props.src),
      authoredSrc: props.src,
      assetPath:
        fileAccess === null && fallbackSrcSet === undefined && !noSource
          ? expandable.assetPath
          : null,
      caption: props.caption,
    }),
    onClick: openWhenShown(expandable.onExpand),
    className: 'cursor-zoom-in',
    loadedOverlay: <ExpandImageButton alt={props.alt ?? ''} onExpand={expandable.onExpand} />,
    alt: props.alt ?? '',
    width: coerceDimension(props.width),
    height: coerceDimension(props.height),
    title: props.title,
    loading: resolveLoading(props.loading),
    sizes: props.sizes,
    decoding: props.decoding,
    fetchPriority: props.fetchpriority,
    crossOrigin: props.crossorigin,
    referrerPolicy: props.referrerpolicy as ImgHTMLAttributes<HTMLImageElement>['referrerPolicy'],
  };
  if (noSource) {
    const retry = () => {
      setFallbackFailures({ scope: requestScope, urls: NO_FAILED_FALLBACKS });
      srcset.retry();
      void request.retry();
    };
    if (link?.unreachable && savedHref !== undefined) {
      return (
        <SavedImage
          key={JSON.stringify([getBrainScopeGeneration(), savedHref, link.attempt])}
          href={savedHref}
          whileShown={getBrainScopeSignal()}
          unavailable={<MediaUnavailable onRetry={retry} />}
          imageProps={imageProps}
        />
      );
    }
    return <MediaUnavailable onRetry={retry} />;
  }
  const linkedSrc = srcset.settled ? request.href : undefined;
  const srcsetMayStandIn = link !== null && (!srcset.settled || srcset.srcSet !== undefined);
  return (
    <LoadingImage
      {...imageProps}
      key={
        request.link === null
          ? loneFile?.digest
          : `${request.link.attempt}:${srcset.attempt}:${failedFallbacks.size}`
      }
      src={
        local ??
        (mainFailed
          ? undefined
          : link
            ? linkedSrc
            : fileAccess
              ? request.href
              : props.src === undefined
                ? undefined
                : toDesktopAssetHref(props.src))
      }
      onLoad={link ? (event) => link.loaded(event.currentTarget.src) : undefined}
      onError={(event) => {
        if (local !== undefined) localCopy.fail(local);
        else {
          const failedSrc = event.currentTarget.currentSrc;
          if (link !== null && failedSrc === link.src) link.loadFailed(failedSrc);
          srcset.loadFailed(failedSrc);
          if (mainFailed)
            setFallbackFailures((failures) => ({
              scope: requestScope,
              urls: new Set(failures.scope === requestScope ? failures.urls : []).add(failedSrc),
            }));
        }
      }}
      awaitingSource={
        local === undefined &&
        (mainFailed ? !srcset.settled : link !== null && linkedSrc === undefined)
      }
      version={local !== undefined || link ? undefined : version}
      srcSet={
        local !== undefined
          ? undefined
          : mainFailed
            ? fallbackSrcSet
            : link === null || linkedSrc !== undefined
              ? srcset.srcSet
              : undefined
      }
      targetExistence={mainFailed || srcsetMayStandIn ? 'unknown' : targetExistence}
      selectLocalFile={selectLocalFile}
    />
  );
}

export function Image({
  imageRenderSource,
  ...props
}: ImageProps & { imageRenderSource?: typeof WIKI_EMBED_IMAGE_RENDER_SOURCE }) {
  return <BareImg {...props} wiki={imageRenderSource === WIKI_EMBED_IMAGE_RENDER_SOURCE} />;
}
