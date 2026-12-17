import type {
  CloudAssetFileStatus,
  CloudAssetRoot,
  CloudAssetStatusEntry,
  CloudAssetUploadPauseCause,
  CloudFolderStuckReason,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  classifyPublicApiError,
  type PublicApiClient,
} from '@inkeep/openknowledge-core/public-api';
import type { UploadListingState } from '@inkeep/openknowledge-core/uploads';
import {
  assetHref,
  formatSrcset,
  mapSrcsetUrls,
  parseSrcset,
  resolveCloudAssetBrainPath,
  type SrcsetCandidate,
  toDesktopAssetHref,
  versionedAssetHref,
} from '@inkeep/openknowledge-core/utils/asset-href';
import { resolveAssetBrainPath } from '@inkeep/openknowledge-core/utils/link-targets';
import { resolveName } from '@inkeep/openknowledge-core/utils/target-namespace';
import { skipToken, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useFileAccess } from '@/cloud-web/file-access';
import { useArrivingAssetLink } from '@/lib/arriving-asset-links';
import { assetFileName } from '@/lib/asset-file-name';
import {
  type AssetLinkSet,
  type AssetLinkTarget,
  type MemberAssetLinkSource,
  useAssetLinkSet,
  useAssetLinkSource,
  useShownCloudBrainOnDesktop,
} from '@/lib/asset-link';
import { linkedAsset } from '@/lib/asset-read';
import { useAssetUploadStatus } from '@/lib/asset-upload-status';
import type { CloudBrainRef } from '@/lib/data/clients/clients';
import { accountQueryPrefix, queryClient } from '@/lib/data/query-client';
import { isLocalRenderSchemeUrl } from '@/lib/local-render';
import { keepsCloudCopy } from '../../components/file-tree-pending-uploads';
import { type ListedStoredFileReason, useOptionalPageList } from '../../components/PageListContext';
import { isResolvedAssetHref } from '../extensions/link-resolution';
import {
  cloudUploadQueue,
  useCloudUploadJobForPath,
  useCloudUploadRetryingPaths,
  useCloudUploadWaitingPaths,
} from '../image-upload/cloud-upload-queue';
import type { CloudUploadJob } from '../image-upload/cloud-upload-queue-state';
import { isAuthoritativeListing, listedFileTargets } from '../listed-file-targets';

export interface LocalUploadProgress {
  readonly bytesSent: number;
  readonly totalBytes: number;
  readonly completing: boolean;
  readonly cancel: () => void;
}

export type AssetUploadView =
  | { readonly kind: 'ready' }
  | { readonly kind: 'uploading'; readonly local?: LocalUploadProgress }
  | { readonly kind: 'unfinished' }
  | { readonly kind: 'waiting-for-connection' }
  | { readonly kind: 'pending-rename' }
  | { readonly kind: 'storage-full' }
  | { readonly kind: 'storage-quota' }
  | { readonly kind: 'cloud-outdated' }
  | { readonly kind: 'unverified' }
  | { readonly kind: 'retrying' }
  | {
      readonly kind: 'failed';
      readonly relPath: string;
      readonly root: CloudAssetRoot;
      readonly reason: CloudFolderStuckReason;
      readonly cloudCopyKept?: true;
    };

export type NotReadyAssetUploadView = Exclude<AssetUploadView, { kind: 'ready' }>;

const READY: AssetUploadView = { kind: 'ready' };
const UPLOADING: NotReadyAssetUploadView = { kind: 'uploading' };
const UNFINISHED: NotReadyAssetUploadView = { kind: 'unfinished' };
export const WAITING_FOR_CONNECTION: NotReadyAssetUploadView = {
  kind: 'waiting-for-connection',
};
export const RETRYING: NotReadyAssetUploadView = { kind: 'retrying' };
const PAUSED_VIEWS: Readonly<Record<CloudAssetUploadPauseCause, NotReadyAssetUploadView>> = {
  'storage-full': { kind: 'storage-full' },
  'storage-quota': { kind: 'storage-quota' },
  'rate-limited': RETRYING,
  'cloud-outdated': { kind: 'cloud-outdated' },
  unverified: { kind: 'unverified' },
};

function localProgress(job: CloudUploadJob): LocalUploadProgress | undefined {
  const phase = job.phase;
  if (phase.kind === 'uploading')
    return {
      bytesSent: phase.bytesSent,
      totalBytes: phase.totalBytes,
      completing: false,
      cancel: () => cloudUploadQueue().cancel(job.id),
    };
  if (phase.kind === 'completing')
    return {
      bytesSent: phase.totalBytes,
      totalBytes: phase.totalBytes,
      completing: true,
      cancel: () => {},
    };
  return undefined;
}

function daemonFileView(
  relPath: string,
  root: CloudAssetRoot,
  status: CloudAssetFileStatus,
): NotReadyAssetUploadView | undefined {
  switch (status.kind) {
    case 'settling':
      return UPLOADING;
    case 'waiting-for-connection':
      return WAITING_FOR_CONNECTION;
    case 'pending-rename':
      return { kind: 'pending-rename' };
    case 'pending-delete':
      return undefined;
    case 'retrying':
      return { kind: 'retrying' };
    case 'leg-paused':
      return PAUSED_VIEWS[status.cause];
    case 'held':
      return status.cloudCopyKept === true
        ? { kind: 'failed', relPath, root, reason: status.reason, cloudCopyKept: true }
        : { kind: 'failed', relPath, root, reason: status.reason };
  }
}

function daemonView(
  daemon: CloudAssetStatusEntry | undefined,
): NotReadyAssetUploadView | undefined {
  if (daemon === undefined) return undefined;
  return daemon.kind === 'created'
    ? UPLOADING
    : daemonFileView(daemon.relPath, daemon.root, daemon.status);
}

function listedView(
  listingState: UploadListingState,
  daemonOwned: NotReadyAssetUploadView | undefined,
): NotReadyAssetUploadView {
  if (daemonOwned?.kind === 'unverified') return daemonOwned;
  if (listingState === 'uploading') return UPLOADING;
  return daemonOwned?.kind === 'failed' ? daemonOwned : UNFINISHED;
}

function queueHeldView(
  path: string,
  retryingPaths: ReadonlySet<string>,
  waitingPaths: ReadonlySet<string>,
): NotReadyAssetUploadView | undefined {
  if (retryingPaths.has(path)) return RETRYING;
  if (waitingPaths.has(path)) return WAITING_FOR_CONNECTION;
  return undefined;
}

function deriveAssetUploadView(
  job: CloudUploadJob | undefined,
  listingState: UploadListingState | undefined,
  daemon: CloudAssetStatusEntry | undefined,
  queueHeld?: NotReadyAssetUploadView,
  arrivingUnlisted = false,
): AssetUploadView {
  if (job?.phase.kind === 'done') return READY;
  if (job?.phase.kind === 'waiting') return WAITING_FOR_CONNECTION;
  const local = job === undefined ? undefined : localProgress(job);
  if (local !== undefined) return { kind: 'uploading', local };
  if (queueHeld !== undefined) return queueHeld;
  const daemonOwned = daemonView(daemon);
  if (listingState !== undefined) return listedView(listingState, daemonOwned);
  return daemonOwned ?? (arrivingUnlisted ? UPLOADING : READY);
}

export function listedOrDaemonUploadView(
  listingState: UploadListingState | undefined,
  daemon: CloudAssetStatusEntry | undefined,
): AssetUploadView {
  return deriveAssetUploadView(undefined, listingState, daemon);
}

export function useAssetReadKey(path: string | null): string {
  const pageList = useOptionalPageList();
  const listed = path !== null && pageList?.assetPaths.has(path) === true;
  return `${path ?? ''}:${listed ? 'listed' : 'unlisted'}`;
}

export type AssetVersion =
  | { readonly kind: 'awaiting-listing' }
  | { readonly kind: 'known'; readonly version: string | undefined };

export const ASSET_LISTING_HOLD_MS = 10_000;

const AWAITING_LISTING: AssetVersion = { kind: 'awaiting-listing' };
const UNVERSIONED: AssetVersion = { kind: 'known', version: undefined };

export function useAssetVersion(path: string | null): AssetVersion {
  const pageList = useOptionalPageList();
  const hold = pageList?.loading === true ? path : null;
  const [elapsedHold, setElapsedHold] = useState<string | null>(null);

  useEffect(() => {
    if (hold === null) {
      setElapsedHold(null);
      return;
    }
    const timer = setTimeout(() => setElapsedHold(hold), ASSET_LISTING_HOLD_MS);
    return () => clearTimeout(timer);
  }, [hold]);

  if (path === null || pageList === null) return UNVERSIONED;
  if (hold !== null && elapsedHold !== hold) return AWAITING_LISTING;
  return { kind: 'known', version: pageList.assetVersions.get(path) };
}

export function useSavedAssetHref(path: string | null, version: AssetVersion): string | undefined {
  const pageList = useOptionalPageList();
  if (path === null || version.kind === 'awaiting-listing') return undefined;
  const asAuthored = versionedAssetHref(assetHref(path), version.version);
  if (pageList === null) return asAuthored;
  const listed = resolveName(pageList.assetPaths, path);
  if (listed !== undefined)
    return versionedAssetHref(assetHref(listed), pageList.assetVersions.get(listed));
  return isAuthoritativeListing(pageList) ? undefined : asAuthored;
}

export function useAssetByteLength(path: string | null): number | undefined {
  const pageList = useOptionalPageList();
  return path === null ? undefined : pageList?.assetSizes.get(path);
}

export function useListedAssetClass(path: string | null): string | undefined {
  const pageList = useOptionalPageList();
  return path === null ? undefined : pageList?.assetClasses.get(path);
}

export function useListedStoredFileReason(path: string | null): ListedStoredFileReason | undefined {
  const pageList = useOptionalPageList();
  return path === null ? undefined : pageList?.storedFileReasons.get(path);
}

export function assetRequestHref(
  href: string,
  version: AssetVersion | undefined,
): string | undefined {
  if (version?.kind === 'awaiting-listing') return undefined;
  return versionedAssetHref(href, version?.version);
}

type FileMediaLookup = { readonly path: string } | { readonly reference: string };

function embedLookup(src: string, path: string): FileMediaLookup {
  return src.startsWith('/') ? { path } : { reference: src };
}

async function readFileMedia(
  principalId: string,
  input: Omit<Parameters<PublicApiClient['brains']['assets']['lookup']>[0], 'includeDownloadLink'>,
  signal: AbortSignal,
) {
  const { accountApiOf } = await import('@/cloud-web/shell-data');
  try {
    const asset = linkedAsset(
      await accountApiOf(principalId).brains.assets.lookup(
        { ...input, includeDownloadLink: true },
        { signal },
      ),
    );
    return { shared: true, link: asset.link } as const;
  } catch (error) {
    if (answeredNotShared(error)) return { shared: false } as const;
    throw error;
  }
}

interface FileMedia {
  readonly notShared: boolean;
  readonly href: string | undefined;
  readonly failed: boolean;
  readonly retry: () => Promise<{ readonly isError: boolean }>;
}

function answeredNotShared(error: unknown): boolean {
  const { source, status } = classifyPublicApiError(error);
  return source === 'api' && status === 404;
}

export function useFileMedia(src: string | undefined): FileMedia | null {
  const access = useFileAccess();
  const path =
    access === null || src === undefined
      ? null
      : resolveAssetBrainPath(src.trim(), access.documentPath, { literal: false });
  const target =
    access === null || src === undefined || path === null
      ? null
      : { access, lookup: embedLookup(src, path) };
  const media = useQuery(
    {
      queryKey:
        target === null
          ? ['file-media']
          : [
              accountQueryPrefix(target.access.principalId),
              'file-media',
              target.access.brainId,
              target.access.documentId,
              target.lookup,
            ],
      gcTime: 0,
      staleTime: 60_000,
      retry: false,
      queryFn:
        target === null
          ? skipToken
          : ({ signal }) =>
              readFileMedia(
                target.access.principalId,
                {
                  brainId: target.access.brainId,
                  documentId: target.access.documentId,
                  ...target.lookup,
                },
                signal,
              ),
    },
    queryClient,
  );
  if (target === null) return null;
  return {
    notShared: media.data?.shared === false,
    href: media.data?.shared === true ? media.data.link : undefined,
    failed: media.isError && media.data === undefined,
    retry: () => media.refetch(),
  };
}

const nothingToRetry = () => Promise.resolve({ isError: false });

export interface AssetRequest {
  readonly href: string | undefined;
  readonly failed: boolean;
  readonly retry: () => Promise<{ readonly isError: boolean }>;
  readonly link: MemberAssetLinkSource | null;
}

function linkedMemberPath(src: string | undefined, brain: CloudBrainRef | null): string | null {
  if (src === undefined || isLocalRenderSchemeUrl(src)) return null;
  const path = assetPathOfSrc(src);
  return (
    path ??
    (brain === null ? null : resolveCloudAssetBrainPath(src, brain.account.server, brain.brainId))
  );
}

export function useAssetRenderPath(src: string | undefined): string | null {
  const brain = useShownCloudBrainOnDesktop();
  const access = useFileAccess();
  return linkedMemberPath(src, access === null ? brain : null);
}

export function useAssetLinkFor(
  path: string | null,
  version: AssetVersion,
): MemberAssetLinkSource | null {
  const access = useFileAccess();
  const brain = useShownCloudBrainOnDesktop();
  const linked = access === null && brain !== null && path !== null;
  const source = useAssetLinkSource(
    linked && version.kind === 'known' ? { brain, path, listedVersion: version.version } : null,
  );
  return linked ? source : null;
}

export function useAssetRequest(src: string | undefined): AssetRequest {
  const fileMedia = useFileMedia(src);
  const linkedPath = useAssetRenderPath(src);
  const version = useAssetVersion(linkedPath);
  const link = useAssetLinkFor(linkedPath, version);
  if (link !== null) return { href: link.src, failed: link.failed, retry: link.retry, link };
  if (fileMedia !== null)
    return {
      href: fileMedia.href,
      failed: fileMedia.failed,
      retry: fileMedia.retry,
      link: null,
    };
  return {
    href:
      src === undefined || isLocalRenderSchemeUrl(src)
        ? undefined
        : assetRequestHref(toDesktopAssetHref(src), version),
    failed: false,
    retry: nothingToRetry,
    link: null,
  };
}

export function useAssetRequestHref(src: string | undefined): string | undefined {
  return useAssetRequest(src).href;
}

function assetRequestSrcset(
  srcset: string,
  assetVersions: ReadonlyMap<string, string> | undefined,
): string {
  return mapSrcsetUrls(srcset, (url) => {
    const path = assetPathOfSrc(url);
    const version = path === null ? undefined : assetVersions?.get(path);
    return versionedAssetHref(toDesktopAssetHref(url), version);
  });
}

function srcsetLinkTargets(
  candidates: readonly SrcsetCandidate[],
  brain: CloudBrainRef,
  assetVersions: ReadonlyMap<string, string> | undefined,
): AssetLinkTarget[] {
  const paths = new Set(candidates.flatMap(({ url }) => linkedMemberPath(url, brain) ?? []));
  return [...paths].map((path) => ({ brain, path, listedVersion: assetVersions?.get(path) }));
}

function linkedSrcset(
  candidates: readonly SrcsetCandidate[],
  links: AssetLinkSet,
  brain: CloudBrainRef,
): string | undefined {
  const kept = candidates.flatMap((candidate) => {
    const path = linkedMemberPath(candidate.url, brain);
    if (path === null) return [candidate];
    const link = links.linkOf(path);
    return link === undefined ? [] : [{ url: link, descriptors: candidate.descriptors }];
  });
  return kept.length === 0 ? undefined : formatSrcset(kept);
}

export interface SrcsetRequest {
  readonly srcSet: string | undefined;
  readonly settled: boolean;
  readonly attempt: number;
  readonly loadFailed: (src: string) => void;
  readonly retry: () => void;
}

export function useAssetRequestSrcset(
  srcset: string | undefined,
  version: AssetVersion,
): SrcsetRequest {
  const access = useFileAccess();
  const pageList = useOptionalPageList();
  const brain = useShownCloudBrainOnDesktop();
  const candidates = srcset === undefined || access !== null ? [] : parseSrcset(srcset);
  const refused = candidates.some(({ url }) => isLocalRenderSchemeUrl(url));
  const links = useAssetLinkSet(
    brain === null || refused || version.kind !== 'known'
      ? []
      : srcsetLinkTargets(candidates, brain, pageList?.assetVersions),
  );
  const request = (srcSet: string | undefined, settled: boolean): SrcsetRequest => ({
    srcSet,
    settled,
    attempt: links.attempt,
    loadFailed: links.loadFailed,
    retry: links.retry,
  });
  if (srcset === undefined || candidates.length === 0 || refused) return request(undefined, true);
  if (brain === null) return request(assetRequestSrcset(srcset, pageList?.assetVersions), true);
  if (version.kind !== 'known' || !links.settled) return request(undefined, false);
  return request(linkedSrcset(candidates, links, brain), true);
}

export function useAssetUploadViewForPath(path: string | null): AssetUploadView {
  const pageList = useOptionalPageList();
  const job = useCloudUploadJobForPath(path);
  const daemonStatus = useAssetUploadStatus(path);
  const daemon = keepsCloudCopy(daemonStatus) ? undefined : daemonStatus;
  const retryingPaths = useCloudUploadRetryingPaths();
  const waitingPaths = useCloudUploadWaitingPaths();
  const arriving = useArrivingAssetLink(path);
  const listingState = path === null ? undefined : pageList?.uploadStates.get(path);
  const listedSettled =
    path !== null &&
    pageList !== null &&
    listingState === undefined &&
    (pageList.assetPaths.has(path) || listedFileTargets(pageList)?.has(path) === true);
  const arrivingUnlisted =
    path !== null &&
    pageList !== null &&
    arriving &&
    !isResolvedAssetHref(path, '', pageList.assetPaths, listedFileTargets(pageList), {
      literal: true,
    });
  return deriveAssetUploadView(
    job,
    listingState,
    daemon,
    path === null || listedSettled ? undefined : queueHeldView(path, retryingPaths, waitingPaths),
    arrivingUnlisted,
  );
}

export function assetPathOfSrc(src: string | undefined): string | null {
  return src === undefined || src === ''
    ? null
    : resolveAssetBrainPath(src, '', { literal: false });
}

export function useAssetFileName(src: string | undefined): string {
  return assetFileName(useAssetRenderPath(src) ?? '');
}

export function useAssetUploadView(src: string | undefined): AssetUploadView {
  return useAssetUploadViewForPath(useAssetRenderPath(src));
}
