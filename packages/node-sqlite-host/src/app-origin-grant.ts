import type { IncomingMessage, ServerResponse } from 'node:http';
import { ASSET_DELIVERY_HEADER } from '@inkeep/openknowledge-core';
import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import {
  API_CORS_ALLOW_HEADERS,
  APP_SHELL_ORIGIN,
  PUBLIC_API_CORS_ALLOW_METHODS,
  PUBLIC_API_CORS_EXPOSE_HEADERS,
} from '@inkeep/openknowledge-server';

export const APP_ORIGIN_GRANT: Readonly<Record<string, string>> = {
  'Access-Control-Allow-Origin': APP_SHELL_ORIGIN,
  'Access-Control-Expose-Headers': PUBLIC_API_CORS_EXPOSE_HEADERS,
};

export const APP_ORIGIN_PREFLIGHT: Readonly<Record<string, string>> = {
  'Access-Control-Allow-Origin': APP_SHELL_ORIGIN,
  'Access-Control-Allow-Methods': PUBLIC_API_CORS_ALLOW_METHODS,
  'Access-Control-Allow-Headers': `${API_CORS_ALLOW_HEADERS}, ${ASSET_DELIVERY_HEADER}, ${CLOUD_REQUEST_HEADER.assetSha256}`,
};

export function fromAppOrigin(request: IncomingMessage): boolean {
  return request.headers.origin === APP_SHELL_ORIGIN;
}

export function grantAppOrigin(response: ServerResponse): void {
  for (const [name, value] of Object.entries(APP_ORIGIN_GRANT)) response.setHeader(name, value);
  response.setHeader('Vary', 'Origin');
}

export function withdrawAppOriginGrant(response: ServerResponse): void {
  for (const name of [...Object.keys(APP_ORIGIN_GRANT), 'Vary']) response.removeHeader(name);
}

export function answerAppOriginPreflight(response: ServerResponse): void {
  response.writeHead(204, { ...APP_ORIGIN_PREFLIGHT, Vary: 'Origin' });
  response.end();
}
