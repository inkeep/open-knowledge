import type { WriterCredit } from '@inkeep/openknowledge-core/public-api/schemas';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { AssetSchema } from '@inkeep/openknowledge-core/schemas/api';
import { AssetVersionRestoreSchema } from '@inkeep/openknowledge-core/uploads';
import { brainApiQuery, brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { assetItem } from '@/test-utils/file-items.test-helper';

const assetIds = new Map<string, string>();
const versionIds = new Map<string, string>();

export function assetIdOf(path: string): string {
  const held = assetIds.get(path);
  if (held !== undefined) return held;
  const minted = generateResourceId('asset');
  assetIds.set(path, minted);
  return minted;
}

export function pathOfAssetId(assetId: string): string | undefined {
  for (const [path, held] of assetIds) if (held === assetId) return path;
  return undefined;
}

export function versionIdOf(label: string): string {
  const held = versionIds.get(label);
  if (held !== undefined) return held;
  const minted = generateResourceId('assetVersion');
  versionIds.set(label, minted);
  return minted;
}

export type AssetVersionsRequest =
  | { readonly kind: 'lookup'; readonly path: string }
  | { readonly kind: 'list'; readonly assetId: string; readonly query: URLSearchParams }
  | { readonly kind: 'restore'; readonly assetId: string; readonly version: string };

const VERSIONS_ROUTE = /^assets\/([^/]+)\/versions(?:\/([^/]+)(\/restore)?)?$/;

export function assetVersionsRequest(input: RequestInfo | URL): AssetVersionsRequest | null {
  const route = brainApiRoute(input);
  const query = brainApiQuery(input);
  const path = query.get('path');
  if (route === 'assets/lookup' && path !== null && !query.has('version'))
    return { kind: 'lookup', path };
  const match = VERSIONS_ROUTE.exec(route ?? '');
  if (match === null) return null;
  const [, assetId = '', version, restore] = match;
  if (version === undefined) return { kind: 'list', assetId: decodeURIComponent(assetId), query };
  if (restore === undefined) return null;
  return {
    kind: 'restore',
    assetId: decodeURIComponent(assetId),
    version: decodeURIComponent(version),
  };
}

export function assetLookupAnswer(path: string, assetId = assetIdOf(path)): Response {
  return Response.json(AssetSchema.parse(assetItem(path, { id: assetId })));
}

export function assetRestoreAnswer(
  path: string,
  restored: { readonly version: string | null; readonly etag: string },
): Response {
  return Response.json(
    AssetVersionRestoreSchema.parse({
      asset: assetItem(path, { id: assetIdOf(path), etag: restored.etag }),
      ...restored,
    }),
  );
}

export function writtenBy(userId: string, name: string, actorName?: string): WriterCredit {
  return {
    createdBy: { id: userId, name, image: null, email: '' },
    actor: actorName === undefined ? null : { name: actorName },
  };
}
