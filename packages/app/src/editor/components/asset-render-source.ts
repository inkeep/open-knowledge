import type { CloudLocalRenderFile } from '@inkeep/openknowledge-core/desktop-bridge';
import { toDesktopAssetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { useState } from 'react';
import type { MemberAssetLinkSource } from '@/lib/asset-link';
import { isLocalRenderSchemeUrl, useLocalRenderFile } from '@/lib/local-render';
import {
  type AssetUploadView,
  type AssetVersion,
  assetRequestHref,
  type NotReadyAssetUploadView,
  useAssetLinkFor,
  useAssetRenderPath,
  useAssetUploadView,
  useFileMedia,
} from './asset-upload-view';

export type AssetRenderSource =
  | { readonly kind: 'refused' }
  | { readonly kind: 'not-shared' }
  | { readonly kind: 'cloud'; readonly href: string }
  | { readonly kind: 'local'; readonly href: string; readonly local: string };

const REFUSED: AssetRenderSource = { kind: 'refused' };
const NOT_SHARED: AssetRenderSource = { kind: 'not-shared' };

function assetRenderSource(
  src: string,
  localFile: CloudLocalRenderFile | undefined,
  notShared: boolean,
): AssetRenderSource {
  if (isLocalRenderSchemeUrl(src)) return REFUSED;
  if (notShared) return NOT_SHARED;
  const href = toDesktopAssetHref(src);
  return localFile === undefined
    ? { kind: 'cloud', href }
    : { kind: 'local', href, local: localFile.url };
}

export function useAssetRenderSource(src: string | undefined): AssetRenderSource | undefined {
  const localFile = useLocalRenderFile(useAssetRenderPath(src));
  const notShared = useFileMedia(src)?.notShared === true;
  return src === undefined ? undefined : assetRenderSource(src, localFile, notShared);
}

function localCopyOf(source: AssetRenderSource | undefined): string | undefined {
  return source?.kind === 'local' ? source.local : undefined;
}

type PendingLocalFrame =
  | { readonly kind: 'refused' }
  | { readonly kind: 'not-shared' }
  | { readonly kind: 'bare' }
  | { readonly kind: 'placeholder'; readonly view: NotReadyAssetUploadView }
  | { readonly kind: 'framed'; readonly view: NotReadyAssetUploadView | null };

interface FramedAssetRender {
  readonly href: string | undefined;
  readonly local: string | undefined;
  readonly frame: PendingLocalFrame;
}

const REFUSED_FRAME: PendingLocalFrame = { kind: 'refused' };
const NOT_SHARED_FRAME: PendingLocalFrame = { kind: 'not-shared' };
const BARE_FRAME: PendingLocalFrame = { kind: 'bare' };
const SETTLED_FRAME: PendingLocalFrame = { kind: 'framed', view: null };

function useKeepsPendingFrame(pendingLocal: boolean): boolean {
  const [kept, setKept] = useState(pendingLocal);
  if (pendingLocal && !kept) setKept(true);
  return kept || pendingLocal;
}

function pendingLocalFrame(
  source: AssetRenderSource | undefined,
  view: AssetUploadView,
  local: string | undefined,
  kept: boolean,
): PendingLocalFrame {
  if (source?.kind === 'refused') return REFUSED_FRAME;
  if (source?.kind === 'not-shared') return NOT_SHARED_FRAME;
  if (view.kind === 'ready') return kept ? SETTLED_FRAME : BARE_FRAME;
  return local === undefined ? { kind: 'placeholder', view } : { kind: 'framed', view };
}

export function useFramedAssetRender(src: string | undefined): FramedAssetRender {
  const view = useAssetUploadView(src);
  const source = useAssetRenderSource(src);
  const local = localCopyOf(source);
  const kept = useKeepsPendingFrame(view.kind !== 'ready' && local !== undefined);
  return {
    href:
      source === undefined || source.kind === 'refused' || source.kind === 'not-shared'
        ? undefined
        : source.href,
    local,
    frame: pendingLocalFrame(source, view, local, kept),
  };
}

export interface LocalCopyAttempt {
  readonly local: string | undefined;
  readonly fail: (local: string) => void;
}

export function useLocalCopyAttempt(local: string | undefined): LocalCopyAttempt {
  const [failed, setFailed] = useState<string | undefined>(undefined);
  return { local: local !== undefined && local !== failed ? local : undefined, fail: setFailed };
}

export interface LocalCopy {
  readonly url: string;
  readonly fail: (url: string) => void;
}

export interface HeldAssetLink extends MemberAssetLinkSource {
  readonly local: LocalCopy | undefined;
}

const NOTHING_TO_READ_AGAIN = Promise.resolve({ isError: false });

function heldCopyAt(url: string | undefined, version: AssetVersion): string | undefined {
  return url === undefined ? undefined : (assetRequestHref(url, version) ?? url);
}

export function useHeldAssetLinkFor(
  path: string | null,
  version: AssetVersion,
): HeldAssetLink | null {
  const localCopy = useLocalCopyAttempt(heldCopyAt(useLocalRenderFile(path)?.url, version));
  const local = localCopy.local;
  const link = useAssetLinkFor(local === undefined ? path : null, version);
  if (local === undefined) return link === null ? null : { ...link, local: undefined };
  return {
    src: local,
    attempt: 0,
    failed: false,
    unreachable: false,
    expiresAt: undefined,
    loaded: () => {},
    loadFailed: () => localCopy.fail(local),
    retry: () => NOTHING_TO_READ_AGAIN,
    local: { url: local, fail: localCopy.fail },
  };
}
