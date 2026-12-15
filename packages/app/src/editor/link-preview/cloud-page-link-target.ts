import { isReservedWorkspaceAlias } from '@inkeep/openknowledge-core/public-api-alias';
import { routeOfBrainAddress } from '@/lib/app-route';
import { brainScopeFromPath } from '@/lib/brain-scope';
import {
  anchorFromHash,
  docPathFromHash,
  studioDocNameFromHash,
  threadIdFromHash,
} from '@/lib/doc-hash';
import { isSystemDoc } from '../is-system-doc';

function pathOfRoute(route: string): string | null {
  const path = docPathFromHash(route) ?? studioDocNameFromHash(route);
  return path === null || isSystemDoc(path) ? null : path;
}

export function cloudPageLinkTarget(href: string, server: string) {
  const url = URL.parse(href);
  if (!url || url.origin !== server || url.username || url.password) return null;
  const { brainPath } = brainScopeFromPath(url.pathname);
  if (brainPath === null) return null;
  const [, workspace, brain] = brainPath.split('/');
  if (!workspace || !brain || isReservedWorkspaceAlias(workspace)) return null;
  const route = routeOfBrainAddress(brainPath, url);
  const path = threadIdFromHash(route) === null ? pathOfRoute(route) : null;
  return path === null ? null : { workspace, brain, path, anchor: anchorFromHash(route) };
}
