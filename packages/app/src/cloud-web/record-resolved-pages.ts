import type { AnyRouter } from '@tanstack/react-router';
import { recordPageRoute } from '@/lib/local-diagnostics/recorder';

const RECORDED_ROUTE_SEGMENT = /\$brain(?![A-Za-z0-9_])/g;

export function recordedScreenRouteId(routeId: string | undefined): string | undefined {
  return routeId?.replace(RECORDED_ROUTE_SEGMENT, '$project');
}

export function recordResolvedPages(router: AnyRouter): () => void {
  return router.subscribe('onResolved', () =>
    recordPageRoute(
      router.state.location.pathname,
      recordedScreenRouteId(router.state.matches.at(-1)?.routeId),
    ),
  );
}
