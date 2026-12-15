import { APP_SHELL_ORIGIN, CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core';
import { isLoopbackHostname } from './loopback.ts';

export { APP_SHELL_ORIGIN };

export function isOpaqueOrigin(origin: string): boolean {
  return origin === 'null' || origin.toLowerCase().startsWith('file:');
}

const devPageOrigins = new Map<string, string>();

function exactUrl(origin: string): URL | undefined {
  const parsed = URL.parse(origin);
  return parsed !== null && parsed.origin === origin ? parsed : undefined;
}

function servedUrl(host: string | undefined): URL | undefined {
  if (host === undefined) return undefined;
  const served = URL.parse(`http://${host}`);
  return served !== null && isLoopbackHostname(served.hostname) ? served : undefined;
}

function isLoopbackPageOrigin(origin: string): boolean {
  const page = exactUrl(origin);
  return (
    page !== undefined &&
    (page.protocol === 'http:' || page.protocol === 'https:') &&
    isLoopbackHostname(page.hostname)
  );
}

function isOwnPageOrigin(origin: string, host: string | undefined): boolean {
  return servedUrl(host) !== undefined && origin === `http://${host}`;
}

function isDevPageOrigin(origin: string, host: string | undefined): boolean {
  const served = servedUrl(host);
  return served !== undefined && devPageOrigins.get(served.port) === origin;
}

export function admitDevPageOrigin(port: number, origin: string): () => void {
  if (!isLoopbackPageOrigin(origin))
    throw new Error(`A development page origin must be a loopback http(s) origin: ${origin}`);
  const key = new URL(`http://localhost:${port}`).port;
  devPageOrigins.set(key, origin);
  return () => {
    if (devPageOrigins.get(key) === origin) devPageOrigins.delete(key);
  };
}

export function isAllowedApiOrigin(origin: string, host: string | undefined): boolean {
  return (
    origin === APP_SHELL_ORIGIN || isOwnPageOrigin(origin, host) || isDevPageOrigin(origin, host)
  );
}

export function isAllowedAgentHostOrigin(origin: string): boolean {
  return origin === APP_SHELL_ORIGIN || isLoopbackPageOrigin(origin);
}

export function crossSiteWithoutOrigin(
  header: (name: string) => string | string[] | undefined,
): boolean {
  if (header('origin') !== undefined) return false;
  const site = header('sec-fetch-site');
  if (site !== 'cross-site' && site !== 'same-site') return false;
  return header(CONNECTION_TYPE_HEADER) === undefined;
}
