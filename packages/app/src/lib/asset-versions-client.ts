import { isPublicApiAnswerObject } from '@inkeep/openknowledge-core/public-api';
import type { AssetVersion, AssetVersionRestore } from '@inkeep/openknowledge-core/uploads';
import { assertAssetReady } from '@/lib/asset-read';
import { callBrainApi, connectBrainApi } from '@/lib/brain-api-support';
import type { BrainRequestScope } from '@/lib/public-api-client';
import { publicApiCall, warnUnreadablePublicApiResponse } from '@/lib/public-api-failure';
import { unreadableAnswerGuidance } from '@/lib/public-api-guidance';

const LOOK_UP_ASSET = publicApiCall((api) => api.brains.assets.lookup);
const LIST_ASSET_VERSIONS = publicApiCall((api) => api.brains.assets.versions.list);
const GET_ASSET_VERSION = publicApiCall((api) => api.brains.assets.versions.get);
const RESTORE_ASSET_VERSION = publicApiCall((api) => api.brains.assets.versions.restore);

export interface AssetVersionList {
  readonly assetId: string;
  readonly items: readonly AssetVersion[];
  readonly nextCursor: string | null;
}

export type LinkedAssetVersion = AssetVersion & {
  readonly link: string;
  readonly expiresAt: string;
};

function unreadableAnswer(procedure: string, fields: string[]): Error {
  warnUnreadablePublicApiResponse('file-history', procedure, null, fields);
  return new Error(unreadableAnswerGuidance());
}

export async function lookUpAssetId(
  path: string,
  options: { readonly signal?: AbortSignal; readonly scope?: BrainRequestScope } = {},
): Promise<string> {
  const { scope } = options;
  const brain = await connectBrainApi('except-outputs', scope === undefined ? {} : { scope });
  const read = await callBrainApi(LOOK_UP_ASSET, brain, (lookup, brainId) =>
    lookup({ brainId, path }, { signal: options.signal }),
  );
  if (!isPublicApiAnswerObject(read) || typeof read.id !== 'string')
    throw unreadableAnswer(LOOK_UP_ASSET.procedure, ['id']);
  assertAssetReady(read);
  return read.id;
}

export async function listAssetVersions(
  assetId: string,
  options: {
    readonly limit: number;
    readonly cursor?: string;
    readonly signal?: AbortSignal;
    readonly scope?: BrainRequestScope;
  },
): Promise<AssetVersionList> {
  const { scope } = options;
  const brain = await connectBrainApi('except-outputs', scope === undefined ? {} : { scope });
  const page = await callBrainApi(LIST_ASSET_VERSIONS, brain, (list, brainId) =>
    list(
      {
        params: { brainId: brainId, assetId },
        query: {
          limit: options.limit,
          ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
        },
      },
      { signal: options.signal },
    ),
  );
  const items = isPublicApiAnswerObject(page) ? page.items : undefined;
  if (!Array.isArray(items)) throw unreadableAnswer(LIST_ASSET_VERSIONS.procedure, ['items']);
  return { assetId, items, nextCursor: page.nextCursor ?? null };
}

function readableAssetVersion(read: AssetVersion): AssetVersion {
  if (
    !isPublicApiAnswerObject(read) ||
    typeof read.name !== 'string' ||
    typeof read.assetClass !== 'string'
  )
    throw unreadableAnswer(GET_ASSET_VERSION.procedure, ['name', 'assetClass']);
  return read;
}

export function linkedAssetVersion(read: AssetVersion): LinkedAssetVersion {
  const readable = readableAssetVersion(read);
  const { link, expiresAt } = readable;
  if (typeof link !== 'string' || typeof expiresAt !== 'string')
    throw unreadableAnswer(GET_ASSET_VERSION.procedure, ['link', 'expiresAt']);
  return { ...readable, link, expiresAt };
}

export async function restoreAssetVersion(
  request: { readonly assetId: string; readonly version: string; readonly ifMatch: string },
  scope: BrainRequestScope,
): Promise<AssetVersionRestore> {
  const brain = await connectBrainApi('except-outputs', { scope });
  const restored = await callBrainApi(RESTORE_ASSET_VERSION, brain, (restore, brainId) =>
    restore({
      params: { brainId: brainId, assetId: request.assetId, version: request.version },
      body: { ifMatch: request.ifMatch },
    }),
  );
  if (
    !isPublicApiAnswerObject(restored) ||
    (restored.version !== null && typeof restored.version !== 'string') ||
    typeof restored.etag !== 'string'
  )
    throw unreadableAnswer(RESTORE_ASSET_VERSION.procedure, ['version', 'etag']);
  return restored;
}
