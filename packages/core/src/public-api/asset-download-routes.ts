import {
  type BrainApiMount,
  brainApiMountPath,
  brainPublicApiSuffix,
  brainRouteSuffixMatches,
  readBrainApiPathId,
} from './brain-api-mount.ts';
import type { SignedInCredentialPolicy } from './credential-policy.ts';

export const ASSET_DOWNLOAD_ROUTES = {
  path: {
    operationId: 'brains_assets_path_download',
    successStatuses: [200, 206],
    suffix: 'assets/download',
    credentials: 'api-client-or-browser-session',
  },
  id: {
    operationId: 'brains_assets_download',
    successStatuses: [200, 206],
    suffix: 'assets/{assetId}/download',
    credentials: 'api-client-or-browser-session',
  },
  version: {
    operationId: 'brains_assets_versions_download',
    successStatuses: [200, 206],
    suffix: 'assets/{assetId}/versions/{version}/download',
    credentials: 'api-client-or-browser-session',
  },
} as const satisfies Readonly<
  Record<
    string,
    {
      readonly operationId: string;
      readonly successStatuses: readonly number[];
      readonly suffix: string;
      readonly credentials: SignedInCredentialPolicy;
    }
  >
>;

export type AssetDownloadForm = keyof typeof ASSET_DOWNLOAD_ROUTES;

export type AssetDownloadRoute =
  | { readonly form: 'path' }
  | { readonly form: 'id'; readonly assetId: string }
  | { readonly form: 'version'; readonly assetId: string; readonly version: string };

export function assetDownloadPath(form: AssetDownloadForm): `/v1/brains/{brainId}/${string}` {
  return `/v1/brains/{brainId}/${ASSET_DOWNLOAD_ROUTES[form].suffix}`;
}

function assetDownloadSuffix(route: AssetDownloadRoute): string {
  switch (route.form) {
    case 'path':
      return ASSET_DOWNLOAD_ROUTES.path.suffix;
    case 'id':
      return ASSET_DOWNLOAD_ROUTES.id.suffix.replace('{assetId}', () =>
        encodeURIComponent(route.assetId),
      );
    case 'version':
      return ASSET_DOWNLOAD_ROUTES.version.suffix
        .replace('{assetId}', () => encodeURIComponent(route.assetId))
        .replace('{version}', () => encodeURIComponent(route.version));
  }
}

export function assetDownloadRequestPath(
  mount: BrainApiMount,
  route: AssetDownloadRoute,
): `/v1/${string}` {
  return `${brainApiMountPath(mount)}/${assetDownloadSuffix(route)}`;
}

export function assetDownloadRoute(
  method: string,
  pathname: string,
): AssetDownloadRoute | undefined {
  if (method !== 'GET' && method !== 'HEAD') return undefined;
  const suffix = brainPublicApiSuffix(pathname);
  if (suffix === undefined) return undefined;
  if (brainRouteSuffixMatches(ASSET_DOWNLOAD_ROUTES.path.suffix, suffix)) return { form: 'path' };
  const [, encodedAssetId = '', , encodedVersion = ''] = suffix.split('/');
  const assetId = readBrainApiPathId(encodedAssetId);
  if (assetId === undefined) return undefined;
  if (brainRouteSuffixMatches(ASSET_DOWNLOAD_ROUTES.id.suffix, suffix))
    return { form: 'id', assetId };
  if (brainRouteSuffixMatches(ASSET_DOWNLOAD_ROUTES.version.suffix, suffix)) {
    const version = readBrainApiPathId(encodedVersion);
    if (version !== undefined) return { form: 'version', assetId, version };
  }
  return undefined;
}
