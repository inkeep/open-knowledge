import {
  appVersionBelowFloor,
  CLOUD_APP_UPDATE_ADVICE,
  cloudClientOutdatedMessage,
  currentMinAppVersion,
} from '@inkeep/openknowledge-core/cloud-constants';
import { declaredCloudAppVersion } from '@inkeep/openknowledge-core/cloud-request-headers';
import type { ErrorName } from '@inkeep/openknowledge-core/public-api';
import {
  PUBLIC_API_DEFAULT_RETRY_AFTER_SECONDS,
  PUBLIC_API_ERROR_STATUS,
} from '../../../public-api/boundary.ts';
import { MAX_MCP_REQUEST_BYTES } from './request-body.ts';
import { mayHaveRunFailure } from './tool-result.ts';

export type JsonRpcId = string | number | null;

export interface TransportErrorOptions {
  readonly retryable?: boolean;
  readonly retryAfterSeconds?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly appliedNothing?: boolean;
  readonly id?: JsonRpcId;
}

function transportErrorMessage(
  status: number,
  code: ErrorName,
  message: string,
  options: TransportErrorOptions,
) {
  return {
    jsonrpc: '2.0',
    error: {
      code: code === 'parse-error' ? -32700 : status === 400 ? -32600 : -32000,
      message,
      data: {
        code,
        retryable: options.retryable ?? false,
        status,
        appliedNothing: options.appliedNothing ?? true,
      },
    },
    id: options.id ?? null,
  };
}

export function mcpTransportError(
  status: number,
  code: ErrorName,
  message: string,
  options: TransportErrorOptions = {},
): Response {
  const headers: Record<string, string> = { ...options.headers };
  if (options.retryAfterSeconds !== undefined)
    headers['retry-after'] = String(options.retryAfterSeconds);
  return Response.json(transportErrorMessage(status, code, message, options), { status, headers });
}

export type McpAccessStop =
  | {
      readonly outcome: 'unavailable';
      readonly status:
        | typeof PUBLIC_API_ERROR_STATUS.SERVICE_UNAVAILABLE
        | typeof PUBLIC_API_ERROR_STATUS.GATEWAY_TIMEOUT;
    }
  | { readonly outcome: 'lost'; readonly loss: 'access' | 'credential' };

const ACCESS_STOPPED_WHILE_ANSWERING = {
  unavailable: 'Access to the brain could not be rechecked while it answered',
  access: 'Access to the brain was withdrawn while it answered',
  credential: 'The credential stopped being accepted while the brain answered',
} as const;

function accessStopError(
  stop: McpAccessStop,
  id: JsonRpcId,
): [status: number, code: ErrorName, message: string, options: TransportErrorOptions] {
  const options = { id, appliedNothing: false };
  if (stop.outcome === 'unavailable')
    return [
      stop.status,
      'identity-unavailable',
      mayHaveRunFailure('tool', ACCESS_STOPPED_WHILE_ANSWERING.unavailable).message,
      options,
    ];
  return [
    403,
    stop.loss === 'access' ? 'brain-access-denied' : 'identity-refused',
    mayHaveRunFailure('tool', ACCESS_STOPPED_WHILE_ANSWERING[stop.loss]).message,
    options,
  ];
}

export function mcpAccessStopped(stop: McpAccessStop, id: JsonRpcId): Response {
  return mcpTransportError(...accessStopError(stop, id));
}

export function mcpAccessStoppedEvent(stop: McpAccessStop, id: JsonRpcId): string {
  return `event: message\ndata: ${JSON.stringify(transportErrorMessage(...accessStopError(stop, id)))}\n\n`;
}

export function jsonRpcIdOf(message: unknown): JsonRpcId {
  if (typeof message !== 'object' || message === null || !('id' in message)) return null;
  return typeof message.id === 'string' || typeof message.id === 'number' ? message.id : null;
}

export function mcpRequestTooLarge(): Response {
  return mcpTransportError(
    413,
    'request-too-large',
    `Request exceeds the MCP request limit of ${MAX_MCP_REQUEST_BYTES} bytes.`,
  );
}

export function mcpIdentityUnavailable(
  status:
    | typeof PUBLIC_API_ERROR_STATUS.SERVICE_UNAVAILABLE
    | typeof PUBLIC_API_ERROR_STATUS.GATEWAY_TIMEOUT,
): Response {
  return mcpTransportError(
    status,
    'identity-unavailable',
    'Access to the brain cannot be checked right now, so nothing ran. Retry shortly.',
    status === PUBLIC_API_ERROR_STATUS.SERVICE_UNAVAILABLE
      ? { retryable: true, retryAfterSeconds: Number(PUBLIC_API_DEFAULT_RETRY_AFTER_SECONDS) }
      : { retryable: true },
  );
}

export function mcpClientOutdated(
  request: Request,
  body: unknown,
  floor: string | null = currentMinAppVersion(),
): Response | undefined {
  const appVersion =
    declaredCloudAppVersion((name) => request.headers.get(name))?.trim() || undefined;
  if (appVersion === undefined || floor === null || !appVersionBelowFloor(appVersion, floor))
    return undefined;
  if (typeof body !== 'object' || body === null || !('method' in body)) return undefined;
  if (body.method !== 'tools/call') return undefined;
  return Response.json({
    jsonrpc: '2.0',
    id: jsonRpcIdOf(body),
    error: {
      code: -32000,
      message: cloudClientOutdatedMessage(
        appVersion,
        floor,
        new URL(request.url).origin,
        CLOUD_APP_UPDATE_ADVICE,
      ),
      data: {
        code: 'client-outdated',
        retryable: false,
        appliedNothing: true,
        minAppVersion: floor,
        appVersion,
      },
    },
  });
}
