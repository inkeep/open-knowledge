import type { IncomingMessage, ServerResponse } from 'node:http';
import { currentDesktopProduct, DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  HOST_NOT_ADMITTED_REMEDIATION,
  isHostAdmitted,
  isPeerAdmitted,
} from '../ingress-policy.ts';
import type { PinoLogger } from '../logger.ts';
import { errorResponse } from './error-response.ts';
import { admitRequestSurface } from './http-app.ts';

type ServingMiddleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => void;

export const SHELL_BUNDLE_PREFIXES = ['/assets/', '/excalidraw-assets/'] as const;

export interface ContentDispatchOptions {
  contentAssetMiddleware?: ServingMiddleware;
  reactShellMiddleware?: ServingMiddleware;
  ephemeral?: boolean;
  log: PinoLogger;
}

function noWebUiHint(): string {
  const product = currentDesktopProduct();
  const step =
    product === DESKTOP_PRODUCTS.cloud
      ? `Open this brain in ${product.productName} instead.`
      : `Restart it with plain \`${product.cliCommandName} start\` to serve the editor.`;
  return `This server is running without the web UI. ${step} `;
}

export function createContentDispatch({
  contentAssetMiddleware,
  reactShellMiddleware,
  ephemeral,
  log,
}: ContentDispatchOptions): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const url = req.url?.split('?')[0];
    if (!admitRequestSurface(req, res, 'mcp-mount', log)) return;
    const runMiddleware = (
      middleware:
        | ((req: IncomingMessage, res: ServerResponse, next: () => void) => void)
        | undefined,
      label: string,
      onMiss: () => void,
    ): void => {
      if (middleware === undefined) {
        onMiss();
        return;
      }
      try {
        middleware(req, res, () => {
          if (res.writableEnded || res.headersSent) return;
          onMiss();
        });
      } catch (err) {
        log.error({ err }, `Unhandled ${label} middleware error`);
        if (!res.writableEnded && !res.headersSent) {
          errorResponse(res, 500, 'urn:openknowledge:error:internal', 'Internal server error.', {
            handler: 'mcp-mount',
            cause: err,
          });
        } else if (!res.writableEnded) {
          res.end();
        }
      }
    };
    const runContent = (onMiss: () => void): void => {
      if (ephemeral === true && contentAssetMiddleware !== undefined) {
        if (!isPeerAdmitted(req.socket.remoteAddress)) {
          errorResponse(
            res,
            403,
            'urn:openknowledge:error:loopback-required',
            'Loopback required.',
            {
              handler: 'content-asset-gate',
            },
          );
          return;
        }
        if (!isHostAdmitted(req.headers.host)) {
          errorResponse(
            res,
            403,
            'urn:openknowledge:error:host-not-allowed',
            'Host header not allowed.',
            {
              handler: 'content-asset-gate',
              detail: HOST_NOT_ADMITTED_REMEDIATION,
            },
          );
          return;
        }
      }
      runMiddleware(contentAssetMiddleware, 'content-asset', onMiss);
    };
    const runShell = (onMiss: () => void): void =>
      runMiddleware(reactShellMiddleware, 'react-shell', onMiss);
    const notFound = (): void => {
      if (res.writableEnded || res.headersSent) return;
      const uiHint = reactShellMiddleware === undefined ? noWebUiHint() : '';
      errorResponse(res, 404, 'urn:openknowledge:error:not-found', 'Not found.', {
        handler: 'mcp-mount',
        detail: `${uiHint}No handler for ${url ?? '/'}`,
      });
    };

    if (
      reactShellMiddleware !== undefined &&
      SHELL_BUNDLE_PREFIXES.some((prefix) => url?.startsWith(prefix))
    ) {
      runShell(() => runContent(notFound));
      return;
    }
    if (contentAssetMiddleware !== undefined || reactShellMiddleware !== undefined) {
      runContent(() => runShell(notFound));
      return;
    }
    errorResponse(res, 404, 'urn:openknowledge:error:not-found', 'Not found.', {
      handler: 'mcp-mount',
      detail: `${noWebUiHint()}No handler for ${url ?? '/'}`,
    });
  };
}
