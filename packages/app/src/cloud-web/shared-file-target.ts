import { parseDocRoute } from '@inkeep/openknowledge-core/doc-route';

import { brainAddressOfRoute, routeOfBrainAddress } from '@/lib/app-route';
import { shellBrainPath } from './shell-paths';
export interface SharedFileTarget {
  readonly workspace: string;
  readonly brain: string;
  readonly hash: string;
}

export function sharedFileTarget(path: string): SharedFileTarget | null {
  const address = new URL(path, 'https://cloud.invalid');
  const [workspace, brain] = address.pathname.split('/').filter(Boolean);
  if (workspace === undefined || brain === undefined) return null;
  const route = routeOfBrainAddress(`/${workspace}/${brain}`, address);
  if (parseDocRoute(route)?.kind !== 'doc') return null;
  return { workspace, brain, hash: route.slice(1) };
}

export function sharedFileHref(target: SharedFileTarget): string {
  return brainAddressOfRoute(shellBrainPath(target.workspace, target.brain), `#${target.hash}`);
}
