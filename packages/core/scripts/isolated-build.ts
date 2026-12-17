import { createHash } from 'node:crypto';

function origin(value: string | undefined, name: string): string {
  const url = URL.parse(value ?? '');
  if (
    !value ||
    !/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(value) ||
    !url ||
    (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  ) {
    throw new Error(`${name} must be an HTTPS origin (HTTP only on loopback).`);
  }
  const host = url.hostname.replace(/\.+$/, '');
  if (!host || /^(?:(?:www|app|docs)\.)?openknowledge\.(?:com|ai)$/.test(host)) {
    throw new Error(`${name} must name a nonproduction host.`);
  }
  return url.origin;
}

export function isolatedBuild(env: NodeJS.ProcessEnv) {
  if (env.OK_ISOLATED_BUILD !== '1') throw new Error('Set OK_ISOLATED_BUILD=1 to opt in.');
  const cloudOrigin = origin(env.OK_CLOUD_ORIGIN, 'OK_CLOUD_ORIGIN');
  const siteOrigin = origin(env.OK_SITE_ORIGIN, 'OK_SITE_ORIGIN');
  const id = createHash('sha256')
    .update(JSON.stringify([cloudOrigin, siteOrigin]))
    .digest('hex')
    .slice(0, 16);
  return { cloudOrigin, siteOrigin, id };
}
