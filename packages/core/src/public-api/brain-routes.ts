import { ASSET_DOWNLOAD_ROUTES, assetDownloadRoute } from './asset-download-routes.ts';
import { brainPublicApiSuffix, brainRouteSuffixMatches } from './brain-api-mount.ts';
import { BRAIN_PUBLIC_API_ROUTE_TABLE } from './brain-routes.generated.ts';
import type { CredentialPolicy } from './credential-policy.ts';

export {
  type CredentialPolicy,
  credentialPolicyAdmits,
  type PresentedCredential,
} from './credential-policy.ts';

import type { PublicApiMeta } from './define.ts';
import { fileTransferOperation } from './file-transfer-routes.ts';
import { brainRelationAction, type PublicApiPermission } from './permission.ts';

export {
  ASSET_DOWNLOAD_ROUTES,
  type AssetDownloadForm,
  type AssetDownloadRoute,
  assetDownloadDisposition,
  assetDownloadPath,
  assetDownloadRequestPath,
  assetDownloadRoute,
  INVALID_ASSET_DISPOSITION,
} from './asset-download-routes.ts';
export {
  type BrainApiMount,
  brainApiMountOf,
  brainApiMountPath,
  brainPublicApiSuffix,
} from './brain-api-mount.ts';

import {
  BRAIN_PUBLIC_API_FAMILY_SEGMENTS,
  type BrainPublicApiFamily,
} from './brain-route-families.ts';

export { BRAIN_PUBLIC_API_FAMILY_SEGMENTS, type BrainPublicApiFamily };

export const BRAIN_PUBLIC_API_FAMILIES = Object.keys(
  BRAIN_PUBLIC_API_FAMILY_SEGMENTS,
) as readonly BrainPublicApiFamily[];

const FAMILIES_BY_SEGMENT_LENGTH = [...BRAIN_PUBLIC_API_FAMILIES].sort(
  (a, b) => BRAIN_PUBLIC_API_FAMILY_SEGMENTS[b].length - BRAIN_PUBLIC_API_FAMILY_SEGMENTS[a].length,
);

export interface BrainPublicApiRoute {
  readonly family: BrainPublicApiFamily;
  readonly method: string;
  readonly suffix: string;
  readonly operationId: string;
  readonly effect: PublicApiMeta['effect'];
  readonly credentials: CredentialPolicy;
}

export function brainPublicApiFamilyOfSuffix(suffix: string): BrainPublicApiFamily | undefined {
  return FAMILIES_BY_SEGMENT_LENGTH.find((family) => {
    const segment = BRAIN_PUBLIC_API_FAMILY_SEGMENTS[family];
    return suffix === segment || suffix.startsWith(`${segment}/`);
  });
}

export const BRAIN_PUBLIC_API_ROUTES: readonly BrainPublicApiRoute[] = BRAIN_PUBLIC_API_ROUTE_TABLE;

export function brainPublicApiRoute(
  method: string,
  pathname: string,
): BrainPublicApiRoute | undefined {
  const suffix = brainPublicApiSuffix(pathname);
  if (suffix === undefined || assetDownloadRoute(method, pathname) !== undefined) return undefined;
  const wanted = method === 'HEAD' ? 'GET' : method;
  const matching = BRAIN_PUBLIC_API_ROUTES.filter(
    (route) => route.method === wanted && brainRouteSuffixMatches(route.suffix, suffix),
  );
  return matching.reduce<BrainPublicApiRoute | undefined>(
    (best, route) =>
      best === undefined || parameterCount(route.suffix) < parameterCount(best.suffix)
        ? route
        : best,
    undefined,
  );
}

export function brainOperationCredentials(
  method: string,
  pathname: string,
): { readonly operationId: string; readonly credentials: CredentialPolicy } | undefined {
  const download = assetDownloadRoute(method, pathname);
  if (download !== undefined) return ASSET_DOWNLOAD_ROUTES[download.form];
  return fileTransferOperation(method, pathname) ?? brainPublicApiRoute(method, pathname);
}

function parameterCount(template: string): number {
  return template.split('/').filter((segment) => segment.startsWith('{')).length;
}

export const ASSET_DOWNLOAD_PERMISSION = {
  requires: brainRelationAction('can_view'),
  text: 'On Cloud, `can_view` on the brain. A local server takes no credential.',
} as const satisfies PublicApiPermission;
