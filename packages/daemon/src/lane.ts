import {
  type FileRoute,
  fileRouteOfName,
  NAME_ONLY_SCOPE,
  type OutOfScopeReason,
  type RoutedFile,
  type RouteScope,
  routeAndAdmit,
} from '@inkeep/openknowledge-core/route-admit';
import type { Lane, RelPath, SyncMode } from './asset-model.ts';

export type RoutedPath =
  | {
      readonly lane: 'out-of-scope';
      readonly relPath: RelPath;
      readonly reason: OutOfScopeReason;
    }
  | {
      readonly lane: Exclude<Lane, 'out-of-scope'>;
      readonly relPath: RelPath;
      readonly reason?: never;
    };

export interface LaneRouter {
  route(relPath: string): RoutedPath;
}

export interface LaneRouterOptions {
  readonly scope: RouteScope;
  readonly fileAt?: (relPath: string) => RoutedFile;
  readonly mode?: SyncMode;
  readonly textDocuments?: boolean;
}

export const ROUTE_OUTCOMES = [
  'synced',
  'ignored',
  'symlink',
  'special',
  'name',
  'size',
  'floor',
] as const;

export type RouteOutcome = (typeof ROUTE_OUTCOMES)[number];

const OUTCOME_OF_REASON = {
  ignored: 'ignored',
  secret: 'floor',
  'reserved-path': 'floor',
  name: 'name',
  size: 'size',
} as const satisfies Record<OutOfScopeReason, RouteOutcome>;

export function routeOutcomeOf(routed: RoutedPath): RouteOutcome {
  if (routed.lane !== 'out-of-scope') return 'synced';
  return OUTCOME_OF_REASON[routed.reason];
}

const LANE_OF_ROUTE = {
  page: 'document',
  file: 'asset',
} as const satisfies Record<FileRoute, Lane>;

function textNamesAsFiles(scope: RouteScope): RouteScope {
  const { claimedRoute } = scope;
  return {
    ...scope,
    claimedRoute: (relPath) =>
      fileRouteOfName(relPath) === 'page' ? claimedRoute?.(relPath) : 'file',
  };
}

export function createLaneRouter({
  scope,
  fileAt = (relPath) => ({ relPath }),
  mode = 'two-way',
  textDocuments = true,
}: LaneRouterOptions): LaneRouter {
  const routeScope = textDocuments ? scope : textNamesAsFiles(scope);
  return {
    route: (relPath) => {
      const verdict = routeAndAdmit(fileAt(relPath), routeScope);
      if (verdict.route === 'out-of-scope') {
        return { lane: 'out-of-scope', relPath: relPath as RelPath, reason: verdict.reason };
      }
      if (mode === 'upload-only' && verdict.route === 'page') {
        return { lane: 'out-of-scope', relPath: relPath as RelPath, reason: 'ignored' };
      }
      return { lane: LANE_OF_ROUTE[verdict.route], relPath: relPath as RelPath };
    },
  };
}

export const nameRouter: LaneRouter = createLaneRouter({ scope: NAME_ONLY_SCOPE });
