import type { IncomingMessage, ServerResponse } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import {
  answerUndispatchedPublicApi,
  brainPublicApiFamilyOf,
  brainShuttingDownResponse,
  brainStillOpeningResponse,
  composePublicApiHosts,
  createPublicApiNodeHandler,
  errorResponse,
  getLogger,
  localAssetRouteOf,
  publicApiRouteNotFound,
  recordRefusedPublicApiAccess,
  respondForbidden,
} from '@inkeep/openknowledge-server';
import { answerBrainMcpPreflight, BRAIN_MCP_PATH } from '@inkeep/openknowledge-server/brain-mcp';
import { answerAppOriginPreflight, fromAppOrigin } from './app-origin-grant.ts';
import { BRAIN_OPEN_HOLD_MS, BRAIN_OPEN_READ_HOLD_MS } from './brain-open-gate.ts';
import { isAppOriginGrantedPath, publicApiOriginRefusal } from './browser-api.ts';
import {
  admitsNativeIngress,
  createPublicApiDocsListener,
  nativeApiPathOf,
  opaqueMcpOriginRefusal,
  refuseNativeIngress,
} from './listener.ts';
import { localOriginRules } from './local-admission.ts';
import { sinceArrival } from './request-arrival.ts';
import { isBrainApiRead } from './shutdown.ts';

type Route = (request: IncomingMessage, response: ServerResponse) => void;

interface HeldInGap {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly kind: 'read' | 'write';
  readonly arrivedAt: number;
  readonly deadline: ReturnType<typeof setTimeout>;
}

export interface RestartGap {
  hold(request: IncomingMessage, response: ServerResponse): void;
  release(route: Route): void;
  refuse(): void;
}

export interface RestartGapRoutes {
  ownsLocal(path: string): boolean;
  readonly brainMcpPath: string | null;
  outsideApi(request: IncomingMessage, response: ServerResponse): void;
}

const { admitApiOrigin, isMcpOriginAllowed, mcpOriginRefusal } = localOriginRules();

const stillOpening = (effect: 'read' | 'write') =>
  getRequestListener((request) =>
    brainStillOpeningResponse(request, effect, { admitOrigin: admitApiOrigin }),
  );

const answerRead = stillOpening('read');
const answerWrite = stillOpening('write');
const shuttingDown = (effect: 'read' | 'write') =>
  getRequestListener((request) =>
    brainShuttingDownResponse(request, effect, { admitOrigin: admitApiOrigin }),
  );

const refuseRead = shuttingDown('read');
const refuseWrite = shuttingDown('write');

const brainAppPreflight = getRequestListener((request) => {
  const refused = opaqueMcpOriginRefusal(request, admitApiOrigin);
  if (refused !== undefined) return refused;
  if (brainPublicApiFamilyOf(new URL(request.url).pathname) === undefined)
    return brainStillOpeningResponse(request, 'read', { admitOrigin: admitApiOrigin });
  const origin = request.headers.get('origin');
  const admission =
    origin === null ? undefined : admitApiOrigin(origin, request.method, new URL(request.url).host);
  return answerUndispatchedPublicApi(request, (identified) =>
    admission === undefined || admission.admitted
      ? publicApiRouteNotFound()
      : publicApiOriginRefusal(identified, admission.detail),
  );
});

const routeNotFound = getRequestListener((request) =>
  answerUndispatchedPublicApi(request, () => publicApiRouteNotFound()),
);

function heldCounts(entries: readonly HeldInGap[]) {
  return {
    writes: entries.filter((entry) => entry.kind === 'write').length,
    reads: entries.filter((entry) => entry.kind === 'read').length,
  };
}

function isRead(request: IncomingMessage): boolean {
  const method = request.method ?? 'GET';
  return (
    method === 'GET' ||
    method === 'HEAD' ||
    isBrainApiRead(method, request.url?.split('?')[0] ?? '')
  );
}

export function createRestartGap(routes: RestartGapRoutes): RestartGap {
  const log = getLogger('node-brain-shell');
  const localPreflight = createPublicApiNodeHandler(composePublicApiHosts(), { log });
  const docs = createPublicApiDocsListener(admitApiOrigin);
  const brainMcpPreflight = getRequestListener(
    async (request) =>
      opaqueMcpOriginRefusal(request, admitApiOrigin) ??
      answerBrainMcpPreflight(request, {
        isOriginAllowed: isMcpOriginAllowed,
        ...(routes.brainMcpPath === BRAIN_MCP_PATH
          ? { originRefusalDetail: mcpOriginRefusal }
          : {}),
      }),
  );
  const answerPreflight = (request: IncomingMessage, response: ServerResponse) => {
    const path = request.url?.split('?')[0] ?? '';
    const native = nativeApiPathOf(path, (owned) => routes.ownsLocal(owned));
    if (native === undefined) {
      routes.outsideApi(request, response);
      return;
    }
    const asset = localAssetRouteOf(path);
    if (!admitsNativeIngress(request)) {
      refuseNativeIngress(
        request,
        response,
        log,
        asset?.handler ?? 'native-api-surface',
        'native-api-surface',
      );
      return;
    }
    if (native.docs) {
      void docs(request, response);
      return;
    }
    const origin = request.headers.origin;
    const assetAdmission =
      asset === undefined || origin === undefined
        ? undefined
        : admitApiOrigin(origin, request.method ?? 'GET', request.headers.host);
    if (asset !== undefined && assetAdmission !== undefined && !assetAdmission.admitted) {
      const started = Date.now();
      response.setHeader('connection', 'close');
      respondForbidden(request, response, 'origin-not-allowed', 'Origin not allowed.', {
        handler: asset.handler,
        detail: assetAdmission.detail,
      });
      recordRefusedPublicApiAccess(request, response, { started });
      return;
    }
    if (native.local) {
      response.setHeader('Vary', 'Origin');
      void localPreflight(request, response);
      return;
    }
    if (
      fromAppOrigin(request) &&
      !native.unknownPublicApi &&
      (asset !== undefined || isAppOriginGrantedPath(path))
    ) {
      answerAppOriginPreflight(response);
      return;
    }
    if (asset !== undefined) {
      errorResponse(
        response,
        405,
        'urn:openknowledge:error:method-not-allowed',
        'Method not allowed.',
        {
          handler: asset.handler,
          extraHeaders: { Allow: asset.allow },
        },
      );
      return;
    }
    void (
      native.unknownPublicApi
        ? routeNotFound
        : path === routes.brainMcpPath
          ? brainMcpPreflight
          : brainAppPreflight
    )(request, response);
  };
  const held = new Set<HeldInGap>();
  let refused = false;
  const take = (): HeldInGap[] => {
    const taken = [...held];
    held.clear();
    for (const entry of taken) clearTimeout(entry.deadline);
    return taken;
  };
  return {
    hold(request, response) {
      if (request.method === 'OPTIONS') {
        answerPreflight(request, response);
        return;
      }
      const kind = isRead(request) ? 'read' : 'write';
      if (refused) {
        void (kind === 'read' ? refuseRead : refuseWrite)(request, response);
        return;
      }
      const limitMs = kind === 'read' ? BRAIN_OPEN_READ_HOLD_MS : BRAIN_OPEN_HOLD_MS;
      const entry: HeldInGap = {
        request,
        response,
        kind,
        arrivedAt: performance.now(),
        deadline: setTimeout(() => {
          if (!held.delete(entry)) return;
          log.info(
            { kind, waitedMs: limitMs },
            'A request held while the brain was imported again waited too long and was refused',
          );
          void (kind === 'read' ? answerRead : answerWrite)(request, response);
        }, limitMs),
      };
      held.add(entry);
      response.once('close', () => {
        if (held.delete(entry)) clearTimeout(entry.deadline);
      });
    },
    release(route) {
      const released = take();
      if (released.length > 0)
        log.info(
          heldCounts(released),
          'Requests held while the brain was imported again went to the new copy',
        );
      for (const { request, response, arrivedAt } of released)
        sinceArrival(arrivedAt, () => route(request, response));
    },
    refuse() {
      refused = true;
      const taken = take();
      if (taken.length > 0)
        log.info(
          heldCounts(taken),
          'Requests held while the brain was imported again were refused because the server closed',
        );
      for (const { request, response, kind } of taken)
        void (kind === 'read' ? refuseRead : refuseWrite)(request, response);
    },
  };
}
