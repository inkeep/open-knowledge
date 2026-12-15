import type { IncomingMessage, ServerResponse } from 'node:http';
import { ALLOWED_GIT_TRANSPORTS } from '@inkeep/openknowledge-core/skills-catalog';
import { APP_SHELL_ORIGIN } from './api-origin.ts';
import { API_CORS_ALLOW_HEADERS, API_CORS_ALLOW_METHODS } from './http/api-cors.ts';
import { errorResponse } from './http/error-response.ts';
import { type AdmitPageOrigin, admitRequestOrigin, isPeerAdmitted } from './ingress-policy.ts';

const ALLOWED_URL_PATTERNS: readonly RegExp[] = ALLOWED_GIT_TRANSPORTS;

const BLOCKED_URL_PATTERNS: RegExp[] = [
  /^file:\/\//i,
  /^javascript:/i,
  /^ext::/i,
  /^data:/i,
  /^vbscript:/i,
];

export function isAllowedGitUrl(url: string): boolean {
  if (!url || typeof url !== 'string') return false;
  if (BLOCKED_URL_PATTERNS.some((p) => p.test(url))) return false;
  return ALLOWED_URL_PATTERNS.some((p) => p.test(url));
}

export function isLoopbackRequest(req: IncomingMessage): boolean {
  const addr = req.socket.remoteAddress;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

export function checkLocalOpSecurity(
  req: IncomingMessage,
  res: ServerResponse,
  options: { handler: string; admitPageOrigin?: AdmitPageOrigin },
): boolean {
  if (!isLoopbackRequest(req) && !isPeerAdmitted(req.socket.remoteAddress)) {
    errorResponse(
      res,
      403,
      'urn:openknowledge:error:loopback-required',
      'Local-op endpoints require a loopback connection.',
      { handler: options.handler },
    );
    return false;
  }
  const admission = (options.admitPageOrigin ?? admitRequestOrigin)(
    req.headers.origin,
    req.method,
    req.headers.host,
  );
  if (!admission.admitted) {
    errorResponse(res, 403, 'urn:openknowledge:error:invalid-origin', 'Origin not allowed.', {
      handler: options.handler,
      detail: admission.detail,
    });
    return false;
  }
  res.setHeader('Vary', 'Origin');
  if (req.headers.origin !== APP_SHELL_ORIGIN) return true;
  res.setHeader('Access-Control-Allow-Origin', APP_SHELL_ORIGIN);
  if (req.method !== 'OPTIONS') return true;
  res.writeHead(204, {
    'Access-Control-Allow-Methods': API_CORS_ALLOW_METHODS,
    'Access-Control-Allow-Headers': API_CORS_ALLOW_HEADERS,
  });
  res.end();
  return false;
}
