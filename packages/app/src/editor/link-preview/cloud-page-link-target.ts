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

type PageLookup = { readonly path: string } | { readonly name: string };

function lookupOfRoute(route: string): PageLookup | null {
  const path = docPathFromHash(route);
  if (path !== null) return isSystemDoc(path) ? null : { path };
  const name = studioDocNameFromHash(route);
  return name === null || isSystemDoc(name) ? null : { name };
}

export function cloudPageLinkTarget(href: string, server: string) {
  const url = URL.parse(href);
  if (!url || url.origin !== server || url.username || url.password) return null;
  const { brainPath } = brainScopeFromPath(url.pathname);
  if (brainPath === null) return null;
  const [, workspace, brain] = brainPath.split('/');
  if (!workspace || !brain || isReservedWorkspaceAlias(workspace)) return null;
  const route = routeOfBrainAddress(brainPath, url);
  const lookup = threadIdFromHash(route) === null ? lookupOfRoute(route) : null;
  return lookup === null ? null : { workspace, brain, lookup, anchor: anchorFromHash(route) };
}
