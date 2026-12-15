import { isTextualAssetClass, storedAssetMediaKind } from '@inkeep/openknowledge-core/asset-type';
import {
  type InlineAssetMediaKind,
  mediaKindForSidebarAssetExtension,
} from '@inkeep/openknowledge-core/constants/upload';
import { ASSET_TEXT_MAX_BYTES } from '@inkeep/openknowledge-core/schemas/api';
import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import { assetFileName } from './asset-file-name';

export interface AssetViewFacts {
  readonly mediaKind: InlineAssetMediaKind | null;
  readonly name: string;
  readonly assetClass: string | undefined;
  readonly byteLength: number | undefined;
  readonly notText?: boolean | undefined;
  readonly forceText?: boolean | undefined;
}

export type AssetView =
  | { readonly kind: 'pdf' }
  | { readonly kind: 'text' }
  | { readonly kind: 'mermaid' }
  | { readonly kind: 'image' }
  | { readonly kind: 'video' }
  | { readonly kind: 'audio' }
  | { readonly kind: 'card' }
  | { readonly kind: 'card-offering-text' };

export function assertNeverAssetView(view: never): never {
  throw new Error(`unhandled asset view: ${JSON.stringify(view)}`);
}

type ListedAssetFacts = Pick<AssetViewFacts, 'mediaKind' | 'name' | 'assetClass'>;

function listedAssetKind(facts: ListedAssetFacts): InlineAssetMediaKind | null {
  return facts.assetClass === undefined
    ? facts.mediaKind
    : storedAssetMediaKind({ assetClass: facts.assetClass, name: facts.name });
}

export function assetViewOf(facts: AssetViewFacts): AssetView {
  const readsAsText =
    facts.notText !== true &&
    (facts.assetClass === undefined || isTextualAssetClass(facts.assetClass)) &&
    (facts.byteLength === undefined || facts.byteLength <= ASSET_TEXT_MAX_BYTES);
  const listedKind = listedAssetKind(facts);
  const requestedKind = facts.forceText === true ? 'text' : listedKind;
  switch (requestedKind) {
    case 'text':
    case 'mermaid':
      return readsAsText ? { kind: requestedKind } : { kind: 'card' };
    case 'excalidraw':
      return readsAsText ? { kind: 'text' } : { kind: 'card' };
    case 'pdf':
    case 'image':
    case 'video':
    case 'audio':
      return { kind: requestedKind };
    case null:
      return readsAsText ? { kind: 'card-offering-text' } : { kind: 'card' };
  }
}

export function assetVersionViewOf(read: AssetVersion, forceText: boolean): AssetView {
  return assetViewOf({
    mediaKind: storedAssetMediaKind({ assetClass: read.assetClass, name: read.name }),
    name: read.name,
    assetClass: read.assetClass,
    byteLength: read.size,
    forceText,
  });
}

export function assetViewShowsBytes(view: AssetView): boolean {
  switch (view.kind) {
    case 'card':
      return false;
    case 'pdf':
    case 'text':
    case 'mermaid':
    case 'image':
    case 'video':
    case 'audio':
    case 'card-offering-text':
      return true;
    default:
      return assertNeverAssetView(view);
  }
}

export function viewerExtensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return dot === -1 ? '' : fileName.slice(dot + 1);
}

export function viewerExtensionOfPath(path: string): string {
  return viewerExtensionOf(assetFileName(path));
}

export function listedAssetView(asset: {
  readonly path: string;
  readonly extension?: string | undefined;
  readonly assetClass: string | undefined;
  readonly size: number | null;
}): AssetView {
  const leaf = asset.path.slice(asset.path.lastIndexOf('/') + 1);
  const extension =
    asset.extension ?? (leaf.lastIndexOf('.') > 0 ? leaf.slice(leaf.lastIndexOf('.') + 1) : '');
  return assetViewOf({
    mediaKind: mediaKindForSidebarAssetExtension(extension),
    name: asset.path,
    assetClass: asset.assetClass,
    byteLength: asset.size ?? undefined,
  });
}
