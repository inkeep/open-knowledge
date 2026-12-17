import { LazyEditorApp } from '@/components/lazy-editor-app';
import { readLastOpenBrains, readLastWorkspace, rememberedBrainOrder } from '@/lib/last-open-brain';
import { type RouteBrainEntry, readRouteBrains } from '@/lib/offline-routes';
import { readShellQuery, readSignedInAccount, shellQueries } from './shell-data';

function rememberedRoute(forAccount?: string): RouteBrainEntry | null {
  for (const route of readRouteBrains()) {
    const { accountId, workspaceId, brainId } = route;
    if (forAccount !== undefined && accountId !== forAccount) continue;
    if (readLastWorkspace(accountId) !== workspaceId) continue;
    const [first] = rememberedBrainOrder(readLastOpenBrains({ accountId, workspaceId }));
    if (first === brainId) return route;
  }
  return null;
}

export function rememberedLandingBrain(): string | null {
  return rememberedRoute()?.brainPath ?? null;
}

export async function preloadCloudHome(): Promise<void> {
  const { id: accountId } = await readSignedInAccount();
  const queries = shellQueries(accountId);
  const route = rememberedRoute(accountId);
  if (route !== null) void LazyEditorApp.preload();
  await Promise.all([
    readShellQuery(queries.workspaces()),
    route === null ? undefined : readShellQuery(queries.brain(route.brainId)),
  ]);
}
