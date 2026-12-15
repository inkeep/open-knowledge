import { canonicalCloudBrainPath, parseCloudBrainUrl } from '../cloud-brain-url.ts';
import { LOCAL_BRAIN_ALIAS } from '../public-api-values.ts';
import type { PublicApiClientOptions } from './contract-client.ts';

export interface PublicApiBrainAddress extends Pick<PublicApiClientOptions, 'origin' | 'basePath'> {
  readonly projectId: string;
}

export function cloudBrainApiAddress(brainUrl: string): PublicApiBrainAddress | null {
  const brain = parseCloudBrainUrl(brainUrl);
  return brain === null
    ? null
    : {
        origin: brain.origin,
        basePath: canonicalCloudBrainPath(brain.projectId),
        projectId: brain.projectId,
      };
}

export function publicApiBrainAddress(serverUrl: string): PublicApiBrainAddress {
  const cloud = cloudBrainApiAddress(serverUrl);
  if (cloud !== null) return cloud;
  const parsed = new URL(serverUrl);
  const basePath = parsed.pathname.replace(/\/+$/, '');
  return basePath === ''
    ? { origin: parsed.origin, projectId: LOCAL_BRAIN_ALIAS }
    : { origin: parsed.origin, basePath: basePath as `/${string}`, projectId: LOCAL_BRAIN_ALIAS };
}
