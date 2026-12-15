import type { IncomingMessage, ServerResponse } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import { isOpaqueOrigin } from '../api-origin.ts';
import {
  admitRequestOrigin,
  brainMcpOriginRefusal,
  HOST_NOT_ADMITTED_REMEDIATION,
  isHostAdmitted,
  isPeerAdmitted,
} from '../ingress-policy.ts';
import type { PinoLogger } from '../logger.ts';
import { errorResponse } from './error-response.ts';

export type McpDispatch = (req: IncomingMessage, res: ServerResponse) => void;

export function createBrainMcpDispatch(
  handle: (request: Request) => Promise<Response>,
  log: PinoLogger,
): McpDispatch {
  const listener = getRequestListener(handle, { overrideGlobalObjects: false });
  return (req, res) => {
    if (!isPeerAdmitted(req.socket.remoteAddress)) {
      errorResponse(res, 403, 'urn:openknowledge:error:loopback-required', 'Loopback required.', {
        handler: 'brain-mcp',
      });
      return;
    }
    if (!isHostAdmitted(req.headers.host)) {
      errorResponse(
        res,
        403,
        'urn:openknowledge:error:host-not-allowed',
        'Host header not allowed.',
        {
          handler: 'brain-mcp',
          detail: HOST_NOT_ADMITTED_REMEDIATION,
        },
      );
      return;
    }
    const origin = req.headers.origin;
    const admission = admitRequestOrigin(origin, req.method, req.headers.host);
    if (!admission.admitted) {
      errorResponse(res, 403, 'urn:openknowledge:error:invalid-origin', 'Origin not allowed.', {
        handler: 'brain-mcp',
        detail:
          origin === undefined || isOpaqueOrigin(origin)
            ? admission.detail
            : brainMcpOriginRefusal(origin),
      });
      return;
    }
    listener(req, res).catch((err: unknown) => {
      log.error({ err }, 'Unhandled brain MCP error');
      if (!res.writableEnded && !res.headersSent) {
        errorResponse(res, 500, 'urn:openknowledge:error:internal', 'Internal server error.', {
          handler: 'brain-mcp',
          cause: err,
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  };
}
