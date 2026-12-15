import { APP_BASES_REMOVED_AT_SIGN_OUT } from '@inkeep/openknowledge-core/cloud-constants';
import {
  type CloudBrainId,
  type CloudServer,
  parseCloudBrainId,
} from '@inkeep/openknowledge-core/names';
import { z } from 'zod';
import { localItem } from './browser-storage/web-storage';
import type { CloudBrainRef } from './data/clients/clients';
import { type OfflineBootstrapSnapshot, readOfflineBootstrapFor } from './offline-bootstrap';
import { pageAccountId } from './page-account';

const RouteBrainSchema = z.object({
  brainId: z.string(),
  workspaceId: z.string(),
  accountId: z.string(),
});

const StoredRoutesSchema = z.record(z.string(), z.unknown());

type OfflineRoutes = Record<string, z.output<typeof RouteBrainSchema>>;

export interface RouteBrainEntry {
  readonly brainPath: string;
  readonly accountId: string;
  readonly workspaceId: string;
  readonly brainId: CloudBrainId;
}

export interface OfflineRouteEntry {
  readonly brain: CloudBrainRef;
  readonly name: string;
  readonly bootstrap: OfflineBootstrapSnapshot;
}

function routesItem() {
  return localItem(APP_BASES_REMOVED_AT_SIGN_OUT.offlineRoutes, {
    per: 'app',
    because:
      'a Cloud web page that starts offline knows only its address, and finds here which brain and account that address last opened; it holds identifiers only and goes at every sign-out',
  });
}

function storedRoutes(): Record<string, unknown> {
  const raw = routesItem()?.read() ?? null;
  if (raw === null) return {};
  try {
    const stored = StoredRoutesSchema.safeParse(JSON.parse(raw));
    return stored.success ? stored.data : {};
  } catch {
    return {};
  }
}

function readRoutes(): OfflineRoutes {
  return Object.fromEntries(
    Object.entries(storedRoutes()).flatMap(([brainPath, route]) => {
      const readable = RouteBrainSchema.safeParse(route);
      return readable.success ? [[brainPath, readable.data] as const] : [];
    }),
  );
}

function writeRoutes(routes: Record<string, unknown>): boolean {
  return routesItem()?.write(JSON.stringify(routes)) !== false;
}

export function rememberRouteBrain(brainPath: string, brain: CloudBrainRef): void {
  const routes = {
    ...storedRoutes(),
    [brainPath]: {
      brainId: brain.brainId,
      workspaceId: brain.workspaceId,
      accountId: brain.account.accountId,
    },
  };
  if (!writeRoutes(routes))
    console.warn('[offline] could not remember which brain this address opened');
}

export function forgetRouteBrain(brainPath: string): void {
  const routes = storedRoutes();
  if (!Object.hasOwn(routes, brainPath)) return;
  const { [brainPath]: _forgotten, ...kept } = routes;
  if (!writeRoutes(kept))
    console.warn('[offline] could not forget which brain this address opened');
}

export function readRouteBrains(): readonly RouteBrainEntry[] {
  return Object.entries(readRoutes()).flatMap(([brainPath, route]) => {
    const brainId = parseCloudBrainId(route.brainId);
    return brainId === undefined
      ? []
      : [
          {
            brainPath,
            accountId: route.accountId,
            workspaceId: route.workspaceId,
            brainId,
          },
        ];
  });
}

export function readRouteBrain(brainPath: string, server: CloudServer): CloudBrainRef | null {
  const routes = readRoutes();
  const route = Object.hasOwn(routes, brainPath) ? routes[brainPath] : undefined;
  const brainId = route === undefined ? undefined : parseCloudBrainId(route.brainId);
  if (route === undefined || brainId === undefined) return null;
  const boundAccount = pageAccountId();
  if (boundAccount !== null && boundAccount !== route.accountId) return null;
  return {
    host: 'cloud',
    account: { server, accountId: route.accountId },
    workspaceId: route.workspaceId,
    brainId,
  };
}

export function offlineRouteEntry(
  brainPath: string,
  server: CloudServer,
): OfflineRouteEntry | null {
  const brain = readRouteBrain(brainPath, server);
  if (brain === null) return null;
  const snapshot = readOfflineBootstrapFor(brain);
  if (snapshot === null) return null;
  const { projectName: brainName } = snapshot.config;
  return { brain, name: typeof brainName === 'string' ? brainName : '', bootstrap: snapshot };
}
